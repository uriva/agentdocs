import { Hono } from "@hono/hono";
import {
  addEdit,
  createAccessGrant,
  createDocument,
  deleteAllDocuments,
  deleteDocument,
  getDocumentEdits,
  getDocumentForIdentity,
  getDocumentsForIdentity,
} from "../db.ts";
import {
  CreateDocumentRequest,
  CreateEditRequest,
  ShareDocumentRequest,
} from "../schema.ts";
import type { AppEnv } from "../types.ts";
import { fireWebhooks } from "./webhooks.ts";

export const documentsRouter = new Hono<AppEnv>();

/** Parse the request body (prefer rawBody stored by auth middleware) */
function parseBody(
  c: { get: (k: string) => unknown },
) {
  const raw = c.get("rawBody") as string | undefined ?? "";
  return JSON.parse(raw);
}

// ─── Standard CRUD ──────────────────────────────────────────────────────────

// List documents the identity has access to
documentsRouter.get("/", async (c) => {
  const identityId = c.get("identityId") as string;
  const documents = await getDocumentsForIdentity(identityId);
  return c.json({ documents });
});

// Get a single document (with the caller's access grant)
documentsRouter.get("/:id", async (c) => {
  const identityId = c.get("identityId") as string;
  const documentId = c.req.param("id");
  const document = await getDocumentForIdentity(documentId, identityId);
  if (!document) return c.json({ error: "not found" }, 404);
  return c.json({ document });
});

// Create a new document
documentsRouter.post("/", async (c) => {
  const identityId = c.get("identityId") as string;
  const raw = await parseBody(c);
  const parsed = CreateDocumentRequest.safeParse(raw);

  if (!parsed.success) {
    return c.json({
      error: parsed.error.issues.map((i: { message: string }) => i.message)
        .join("; "),
    }, 400);
  }

  const {
    algorithm,
    encryptedSnapshot,
    encryptedSnapshotIv,
    snapshotHash,
    accessGrant,
  } = parsed.data;

  const doc = await createDocument({
    algorithm,
    encryptedSnapshot,
    encryptedSnapshotIv,
    snapshotHash,
    creatorIdentityId: identityId,
    accessGrant,
  });

  return c.json({ document: doc }, 201);
});

// Delete all documents accessible by this identity
documentsRouter.delete("/", async (c) => {
  const identityId = c.get("identityId") as string;
  const result = await deleteAllDocuments(identityId);
  return c.json(result);
});

// Delete a single document by ID
documentsRouter.delete("/:id", async (c) => {
  const identityId = c.get("identityId") as string;
  const documentId = c.req.param("id");
  const result = await deleteDocument(documentId, identityId);
  if (!result) return c.json({ error: "not found or not authorized" }, 404);

  fireWebhooks("document", documentId, "document.deleted", identityId, {});

  return c.json(result);
});

// Add an edit to a document
documentsRouter.post("/:id/edits", async (c) => {
  const identityId = c.get("identityId") as string;
  const documentId = c.req.param("id");
  const authorizedDoc = await getDocumentForIdentity(documentId, identityId);
  if (!authorizedDoc) {
    return c.json({ error: "not found or not authorized" }, 404);
  }
  const raw = await parseBody(c);
  const parsed = CreateEditRequest.safeParse(raw);

  if (!parsed.success) {
    return c.json({
      error: parsed.error.issues.map((i: { message: string }) => i.message)
        .join("; "),
    }, 400);
  }

  const {
    encryptedPatch,
    encryptedPatchIv,
    signature,
    baseSequenceNumber,
    sequenceNumber,
    resultingSnapshotHash,
    encryptedResultingSnapshot,
    encryptedResultingSnapshotIv,
    algorithm,
  } = parsed.data;

  let edit;
  try {
    edit = await addEdit({
      documentId,
      encryptedPatch,
      encryptedPatchIv,
      signature,
      baseSequenceNumber,
      sequenceNumber,
      resultingSnapshotHash,
      encryptedResultingSnapshot,
      encryptedResultingSnapshotIv,
      algorithm,
      authorIdentityId: identityId,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to add edit";
    if (message.includes("Base sequence mismatch")) {
      return c.json({ error: message }, 409);
    }
    throw err;
  }

  // Re-read document to include current snapshot metadata in webhook payload.
  const updated = await getDocumentForIdentity(documentId, identityId);

  fireWebhooks("document", documentId, "document.edited", identityId, {
    sequenceNumber,
    snapshotSequenceNumber: updated?.snapshotSequenceNumber,
    snapshotHash: updated?.snapshotHash,
  });

  return c.json({ edit }, 201);
});

// Get edits for a document
documentsRouter.get("/:id/edits", async (c) => {
  const identityId = c.get("identityId") as string;
  const documentId = c.req.param("id");
  const authorizedDoc = await getDocumentForIdentity(documentId, identityId);
  if (!authorizedDoc) {
    return c.json({ error: "not found" }, 404);
  }
  const edits = await getDocumentEdits(documentId);
  return c.json({ edits });
});

// Share a document (create access grant for another identity)
documentsRouter.post("/:id/share", async (c) => {
  const grantorIdentityId = c.get("identityId") as string;
  const documentId = c.req.param("id");
  const authorizedDoc = await getDocumentForIdentity(
    documentId,
    grantorIdentityId,
  );
  if (!authorizedDoc) {
    return c.json({ error: "not found or not authorized" }, 404);
  }
  const raw = await parseBody(c);
  const parsed = ShareDocumentRequest.safeParse(raw);

  if (!parsed.success) {
    return c.json({
      error: parsed.error.issues.map((i: { message: string }) => i.message)
        .join("; "),
    }, 400);
  }

  const {
    granteeIdentityId,
    encryptedSymmetricKey,
    iv,
    salt,
    kemCiphertext,
    algorithm,
  } = parsed.data;

  const grant = await createAccessGrant({
    documentId,
    granteeIdentityId,
    grantorIdentityId,
    encryptedSymmetricKey,
    iv,
    salt,
    kemCiphertext,
    algorithm,
  });

  fireWebhooks("document", documentId, "document.shared", grantorIdentityId, {
    granteeIdentityId,
  });

  return c.json({ accessGrant: grant }, 201);
});
