import { Hono } from "@hono/hono";
import { cors } from "@hono/hono/cors";
import { parseSigningAlgorithm, verifyRequest } from "./crypto.ts";
import {
  createIdentity,
  getIdentityPublicKeys,
  verifyInstantUserToken,
} from "./db.ts";
import { documentsRouter } from "./routes/documents.ts";
import { identitiesRouter } from "./routes/identities.ts";
import { webhooksRouter } from "./routes/webhooks.ts";
import { RegisterIdentityRequest } from "./schema.ts";
import type { AppEnv } from "./types.ts";

export const app = new Hono<AppEnv>();

// CORS for web app
app.use(
  "/*",
  cors({
    origin: (origin) => {
      const allowed = [
        "http://localhost:3000",
        "https://agentdocs.uriv.me",
        "https://agentdocs.dev",
        "https://web-uri1.vercel.app",
      ];
      if (allowed.includes(origin)) return origin;
      // Allow all Vercel preview deployments
      if (origin.endsWith(".vercel.app")) return origin;
      return null;
    },
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowHeaders: [
      "Authorization",
      "Content-Type",
      "X-Identity-Id",
      "X-Timestamp",
      "X-Signature",
    ],
  }),
);

app.onError((err, c) => {
  console.error("[error]", err.message);
  return c.json({ error: err.message }, 500);
});

// Health check
app.get("/health", (c) => c.json({ ok: true }));

// ─── Documentation Routes (public, no auth) ─────────────────────────────────

app.get("/llms.txt", async (c) => {
  const { generateLlmsTxt } = await import("./generate-docs.ts");
  c.header("Content-Type", "text/plain; charset=utf-8");
  return c.text(generateLlmsTxt());
});

app.get("/docs", async (c) => {
  const { generateDocsHtml } = await import("./generate-docs.ts");
  c.header("Content-Type", "text/html; charset=utf-8");
  return c.html(generateDocsHtml());
});

// ─── Auth Middleware ──────────────────────────────────────────────────────────
// Signature-based auth: every request must include:
//   X-Identity-Id: <identity-id>
//   X-Timestamp: <unix-ms>
//   X-Signature: <base64url-encoded Ed25519+ML-DSA-65 hybrid signature (or legacy v1 Ed25519)>
//
// The signature covers: METHOD\nPATH\nTIMESTAMP\nSHA256(BODY)

app.use("/api/*", async (c, next) => {
  const identityId = c.req.header("X-Identity-Id");
  const timestampStr = c.req.header("X-Timestamp");
  const signature = c.req.header("X-Signature");

  if (!identityId || !timestampStr || !signature) {
    return c.json({ error: "Missing auth headers" }, 401);
  }

  const timestamp = parseInt(timestampStr, 10);
  if (isNaN(timestamp)) {
    return c.json({ error: "Invalid timestamp" }, 401);
  }

  // Look up the identity's signing public key
  const keys = await getIdentityPublicKeys(identityId);
  if (!keys) {
    return c.json({ error: "Identity not found" }, 401);
  }

  // Get request body (if any)
  const body = c.req.method === "GET" || c.req.method === "HEAD"
    ? undefined
    : await c.req.text();

  const expectedAlgorithm = parseSigningAlgorithm(keys.algorithmSuite);
  const valid = await verifyRequest(
    c.req.method,
    new URL(c.req.url).pathname,
    timestamp,
    body,
    signature,
    keys.signingPublicKey,
    expectedAlgorithm,
  );

  if (!valid) {
    return c.json({ error: "Invalid signature" }, 401);
  }

  // Store identity info and parsed body on context for handlers
  c.set("identityId", identityId);
  c.set("identityKeys", keys);
  if (body !== undefined) c.set("rawBody", body);

  await next();
});

// ─── Routes ──────────────────────────────────────────────────────────────────

app.route("/api/documents", documentsRouter);
app.route("/api/identities", identitiesRouter);
app.route("/api/webhooks", webhooksRouter);

// ─── Identity Registration (requires verified InstantDB Bearer token) ────────

app.post("/register-identity", async (c) => {
  const authHeader = c.req.header("Authorization") ?? "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const refreshToken = match?.[1]?.trim();
  if (!refreshToken) {
    return c.json(
      { error: "Unauthorized: InstantDB Bearer token required" },
      401,
    );
  }

  const verifiedUser = await verifyInstantUserToken(refreshToken);
  if (!verifiedUser) {
    return c.json({ error: "Unauthorized: invalid or expired token" }, 401);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = RegisterIdentityRequest.safeParse(body);

  if (!parsed.success) {
    return c.json({
      error: parsed.error.issues.map((i: { message: string }) => i.message)
        .join("; "),
    }, 400);
  }

  if (parsed.data.userId && parsed.data.userId !== verifiedUser.id) {
    return c.json(
      { error: "Forbidden: userId does not match authenticated user" },
      403,
    );
  }

  try {
    const identity = await createIdentity({
      signingPublicKey: parsed.data.signingPublicKey,
      encryptionPublicKey: parsed.data.encryptionPublicKey,
      name: parsed.data.name || "Unnamed Identity",
      algorithmSuite: parsed.data.algorithmSuite,
      userId: verifiedUser.id,
    });

    return c.json({ identity });
  } catch (err) {
    console.error("register-identity error:", err);
    return c.json({
      error: err instanceof Error ? err.message : "Failed to create identity",
    }, 500);
  }
});

if (import.meta.main) {
  const port = parseInt(Deno.env.get("PORT") || "8787");
  console.log(`agentdocs API listening on :${port}`);
  Deno.serve({ port }, app.fetch);
}
