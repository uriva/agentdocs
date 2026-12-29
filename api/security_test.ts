import { assertEquals } from "@std/assert";
import { app } from "./main.ts";
import { deleteAllDocuments, deleteDocument } from "./db.ts";
import { ALGORITHMS } from "./crypto.ts";

Deno.test("POST /register-identity rejects missing/invalid Bearer tokens and userId spoofing", async () => {
  const prevFetch = globalThis.fetch;
  Deno.env.set("INSTANT_APP_ID", "test-app-id");
  Deno.env.set("INSTANT_ADMIN_TOKEN", "test-admin-token");
  Deno.env.set("INSTANT_API_URL", "https://instant.test/admin");

  const transactBodies: unknown[] = [];

  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;

    if (url.includes("/runtime/auth/verify_refresh_token")) {
      const body = JSON.parse(String(init?.body || "{}"));
      if (body["refresh-token"] === "valid-token") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ user: { id: "user-real", email: "a@b.com" } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response("unauthorized", { status: 401 }));
    }

    if (url.endsWith("/admin/transact")) {
      transactBodies.push(JSON.parse(String(init?.body || "{}")));
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    return Promise.resolve(new Response("unexpected", { status: 500 }));
  }) as typeof fetch;

  const validPayload = {
    signingPublicKey: "A".repeat(44),
    encryptionPublicKey: "B".repeat(44),
    name: "Test Device",
    algorithmSuite: JSON.stringify(ALGORITHMS),
  };

  try {
    // 1. Missing Authorization header -> 401
    const res1 = await app.request("/register-identity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validPayload, userId: "victim-user" }),
    });
    assertEquals(res1.status, 401);

    // 2. Invalid Bearer token -> 401
    const res2 = await app.request("/register-identity", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer bogus-token",
      },
      body: JSON.stringify({ ...validPayload, userId: "victim-user" }),
    });
    assertEquals(res2.status, 401);

    // 3. Valid token but spoofed userId -> 403
    const res3 = await app.request("/register-identity", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer valid-token",
      },
      body: JSON.stringify({ ...validPayload, userId: "victim-user" }),
    });
    assertEquals(res3.status, 403);

    // 4. Valid token with omitted/matching userId -> 200 and links owner to verified user
    const res4 = await app.request("/register-identity", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer valid-token",
      },
      body: JSON.stringify(validPayload),
    });
    assertEquals(res4.status, 200);
    assertEquals(transactBodies.length, 1);
    const steps = (transactBodies[0] as { steps: unknown[][] }).steps;
    assertEquals(steps.length, 2);
    assertEquals((steps[0][3] as { userId: string }).userId, "user-real");
    assertEquals(steps[1][0], "link");
    assertEquals(steps[1][1], "identities");
    assertEquals((steps[1][3] as { owner: string }).owner, "user-real");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

Deno.test("deleteDocument and deleteAllDocuments only delete documents owned by creator", async () => {
  const prevFetch = globalThis.fetch;
  Deno.env.set("INSTANT_APP_ID", "test-app-id");
  Deno.env.set("INSTANT_ADMIN_TOKEN", "test-admin-token");
  Deno.env.set("INSTANT_API_URL", "https://instant.test/admin");

  const transactedSteps: unknown[][] = [];

  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;

    if (url.endsWith("/admin/query")) {
      const { query } = JSON.parse(String(init?.body || "{}"));
      if (query.documents) {
        const where = query.documents.$?.where || {};
        // Only "owner-id" is creator of "doc-1"; "grantee-id" is NOT creator.
        if (
          where["creator.id"] === "owner-id" &&
          (!where.id || where.id === "doc-1")
        ) {
          return Promise.resolve(
            new Response(JSON.stringify({ documents: [{ id: "doc-1" }] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ documents: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (query.accessGrants) {
        return Promise.resolve(
          new Response(JSON.stringify({ accessGrants: [{ id: "grant-1" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (query.edits) {
        return Promise.resolve(
          new Response(JSON.stringify({ edits: [{ id: "edit-1" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
    }

    if (url.endsWith("/admin/transact")) {
      const { steps } = JSON.parse(String(init?.body || "{}"));
      transactedSteps.push(...steps);
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    return Promise.resolve(new Response("unexpected", { status: 500 }));
  }) as typeof fetch;

  try {
    // Share grantee cannot delete doc-1
    const granteeDel = await deleteDocument("doc-1", "grantee-id");
    assertEquals(granteeDel, null);
    assertEquals(transactedSteps.length, 0);

    // Share grantee calling deleteAllDocuments deletes 0 owned docs
    const granteeDelAll = await deleteAllDocuments("grantee-id");
    assertEquals(granteeDelAll, { deleted: 0 });
    assertEquals(transactedSteps.length, 0);

    // Creator can delete doc-1
    const ownerDel = await deleteDocument("doc-1", "owner-id");
    assertEquals(ownerDel, { success: true, deleted: 1 });
    assertEquals(transactedSteps.length, 3);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
