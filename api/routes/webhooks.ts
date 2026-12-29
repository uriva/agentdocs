import { Hono } from "@hono/hono";
import {
  createWebhook,
  deleteWebhook,
  getDocumentForIdentity,
  getWebhooksForIdentity,
  getWebhooksForResource,
  recordWebhookFailure,
  recordWebhookSuccess,
} from "../db.ts";
import { CreateWebhookRequest } from "../schema.ts";
import type { AppEnv } from "../types.ts";

export const webhooksRouter = new Hono<AppEnv>();

/** Parse the request body (prefer rawBody stored by auth middleware) */
function parseBody(
  c: { get: (k: string) => unknown; req: { json: () => Promise<unknown> } },
) {
  const raw = c.get("rawBody") as string | undefined ?? "";
  return JSON.parse(raw);
}

const isPrivateIpv4 = (host: string): boolean => {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^(?:0|[1-9]\d{0,2})$/.test(p))) {
    return false;
  }
  const [a, b, c] = parts.map(Number);
  if (parts.some((p) => Number(p) > 255)) return true;
  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224;
};

export function isSafeWebhookUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(
    /\.+$/,
    "",
  );
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    host.endsWith(".local") ||
    host.endsWith(".home.arpa") ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host === "instance-data"
  ) {
    return false;
  }
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return false;
  if (isPrivateIpv4(host)) return false;
  if (host.includes(":")) {
    // Reject loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10),
    // multicast (ff00::/8), IPv4-mapped/compatible, NAT64, 6to4, or zone IDs.
    if (
      host === "::" ||
      host === "::1" ||
      host.includes("%") ||
      /^(?:fc|fd|fe[89ab]|ff|0*:0*:0*:0*:0*:ffff:|::ffff:|64:ff9b:|2002:|0*:[0-9a-f.]+$)/i
        .test(host)
    ) {
      return false;
    }
  }
  return true;
}

// ─── HMAC Signing ─────────────────────────────────────────────────────────────

/** Generate a random 32-byte hex secret */
export function generateWebhookSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Sign a payload with HMAC-SHA256 */
async function signPayload(secret: string, payload: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ─── Webhook Delivery ─────────────────────────────────────────────────────────

/**
 * Fire webhooks for a resource event. Non-blocking — errors are caught and
 * recorded but never propagated to the caller.
 */
const pendingWebhooks = new Set<Promise<void>>();

export const waitWebhooks = async () => {
  while (pendingWebhooks.size > 0) {
    await Promise.allSettled([...pendingWebhooks]);
  }
};

export function fireWebhooks(
  resourceType: "document",
  resourceId: string,
  event: string,
  actorIdentityId: string,
  data?: Record<string, unknown>,
): void {
  const task = (async () => {
    try {
      const hooks = await getWebhooksForResource(resourceType, resourceId);

      for (const hook of hooks) {
        if (!hook.events.includes(event)) continue;

        const payload = JSON.stringify({
          event,
          resourceType,
          resourceId,
          actorIdentityId,
          timestamp: new Date().toISOString(),
          ...(data ? { data } : {}),
        });

        try {
          if (!isSafeWebhookUrl(hook.url)) {
            console.error(`Webhook ${hook.id} blocked unsafe URL`);
            await recordWebhookFailure(hook.id);
            continue;
          }
          const signature = await signPayload(hook.secret, payload);
          const res = await fetch(hook.url, {
            method: "POST",
            redirect: "error",
            headers: {
              "Content-Type": "application/json",
              "X-Webhook-Signature": signature,
              "X-Webhook-Event": event,
            },
            body: payload,
            signal: AbortSignal.timeout(10_000), // 10s timeout
          });

          if (res.ok) {
            await recordWebhookSuccess(hook.id);
          } else {
            console.error(`Webhook ${hook.id} delivery failed: ${res.status}`);
            await recordWebhookFailure(hook.id);
          }
        } catch (err) {
          console.error(`Webhook ${hook.id} delivery error:`, err);
          await recordWebhookFailure(hook.id);
        }
      }
    } catch (err) {
      console.error("fireWebhooks error:", err);
    }
  })();
  pendingWebhooks.add(task);
  task.finally(() => pendingWebhooks.delete(task));
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// List webhook subscriptions
webhooksRouter.get("/", async (c) => {
  const identityId = c.get("identityId") as string;
  const hooks = await getWebhooksForIdentity(identityId);

  // Parse stored events JSON back to arrays, strip secret
  const webhooks = (hooks as Array<Record<string, unknown>>).map((h) => ({
    id: h.id,
    url: h.url,
    resourceType: h.resourceType,
    resourceId: h.resourceId,
    events: typeof h.events === "string" ? JSON.parse(h.events) : h.events,
    active: h.active,
    createdAt: h.createdAt
      ? new Date(h.createdAt as number).toISOString()
      : undefined,
  }));

  return c.json({ webhooks });
});

// Create a webhook subscription
webhooksRouter.post("/", async (c) => {
  const identityId = c.get("identityId") as string;
  const raw = await parseBody(c);
  const parsed = CreateWebhookRequest.safeParse(raw);

  if (!parsed.success) {
    return c.json(
      {
        error: parsed.error.issues.map((i: { message: string }) => i.message)
          .join("; "),
      },
      400,
    );
  }

  const { url, resourceType, resourceId, events } = parsed.data;

  // Verify caller has access to the target document
  const authorizedDoc = await getDocumentForIdentity(resourceId, identityId);
  if (!authorizedDoc) {
    return c.json({ error: "Document not found or not authorized" }, 404);
  }

  // Validate public HTTPS URL (blocks SSRF to localhost/internal/private hosts)
  if (!isSafeWebhookUrl(url)) {
    return c.json({ error: "Webhook URL must be a public HTTPS URL" }, 400);
  }

  const secret = generateWebhookSecret();

  const webhook = await createWebhook({
    url,
    resourceType,
    resourceId,
    events,
    secret,
    ownerIdentityId: identityId,
  });

  return c.json({ webhook: { id: webhook.id, secret } }, 201);
});

// Delete a webhook subscription
webhooksRouter.delete("/:id", async (c) => {
  const identityId = c.get("identityId") as string;
  const webhookId = c.req.param("id");

  const deleted = await deleteWebhook(webhookId, identityId);
  if (!deleted) {
    return c.json({ error: "Webhook not found" }, 404);
  }

  return c.json({ ok: true });
});
