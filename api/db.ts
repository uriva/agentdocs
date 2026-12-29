// Database operations for the Deno API.
// Uses InstantDB Admin SDK to read/write data.

const getInstantAppId = () => Deno.env.get("INSTANT_APP_ID") || "";
const getInstantAdminToken = () => Deno.env.get("INSTANT_ADMIN_TOKEN") || "";
const getInstantApi = () =>
  Deno.env.get("INSTANT_API_URL") || "https://api.instantdb.uriv.me/admin";
const getInstantApiOrigin = () => getInstantApi().replace(/\/admin\/?$/, "");

export async function verifyInstantUserToken(
  refreshToken: string,
): Promise<{ id: string; email?: string | null } | null> {
  const appId = getInstantAppId().trim();
  const token = refreshToken.trim();
  if (!appId || !token) return null;

  try {
    const res = await fetch(
      `${getInstantApiOrigin()}/runtime/auth/verify_refresh_token?app_id=${
        encodeURIComponent(appId)
      }`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          "app-id": appId,
          "refresh-token": token,
        }),
      },
    );
    if (!res.ok) return null;
    const data = await res.json() as {
      user?: { id?: string; email?: string | null };
    };
    if (!data?.user?.id) return null;
    return { id: String(data.user.id), email: data.user.email ?? null };
  } catch {
    return null;
  }
}

interface InstantQuery {
  [namespace: string]: {
    $?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

interface TransactionStep {
  op: "update" | "link" | "unlink" | "delete";
  ns: string;
  id: string;
  data?: Record<string, unknown>;
  link?: Record<string, string>;
}

// ─── Query Helper ─────────────────────────────────────────────────────────────

async function query(q: InstantQuery): Promise<Record<string, unknown[]>> {
  const res = await fetch(`${getInstantApi()}/query`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getInstantAdminToken()}`,
      "app-id": getInstantAppId(),
    },
    body: JSON.stringify({ query: q }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`InstantDB query failed: ${res.status} ${text}`);
  }

  return res.json();
}

// ─── Transaction Helper ───────────────────────────────────────────────────────

async function transact(steps: unknown[]): Promise<unknown> {
  const res = await fetch(`${getInstantApi()}/transact`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getInstantAdminToken()}`,
      "app-id": getInstantAppId(),
    },
    body: JSON.stringify({ steps }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`InstantDB transact failed: ${res.status} ${text}`);
  }

  return res.json();
}

// ─── Identity Operations ──────────────────────────────────────────────────────

export async function getIdentityPublicKeys(
  identityId: string,
): Promise<
  {
    signingPublicKey: string;
    encryptionPublicKey: string;
    algorithmSuite?: string;
  } | null
> {
  const result = await query({
    identities: {
      $: { where: { id: identityId } },
    },
  });

  const identities = result.identities as Array<{
    id: string;
    signingPublicKey: string;
    encryptionPublicKey: string;
    algorithmSuite?: string;
  }>;

  if (!identities || identities.length === 0) return null;
  const identity = identities[0];
  return {
    signingPublicKey: identity.signingPublicKey,
    encryptionPublicKey: identity.encryptionPublicKey,
    algorithmSuite: identity.algorithmSuite,
  };
}

export async function createIdentity(params: {
  signingPublicKey: string;
  encryptionPublicKey: string;
  name: string;
  algorithmSuite: string;
  userId: string;
}): Promise<{ id: string }> {
  const id = crypto.randomUUID();

  await transact([
    ["update", "identities", id, {
      signingPublicKey: params.signingPublicKey,
      encryptionPublicKey: params.encryptionPublicKey,
      name: params.name,
      algorithmSuite: params.algorithmSuite,
      userId: params.userId,
      createdAt: Date.now(),
    }],
    ["link", "identities", id, { owner: params.userId }],
  ]);

  return { id };
}

// ─── Document Operations ──────────────────────────────────────────────────────

export async function createDocument(params: {
  algorithm: string;
  encryptedSnapshot: string;
  encryptedSnapshotIv: string;
  snapshotHash: string;
  creatorIdentityId: string;
  accessGrant: {
    encryptedSymmetricKey: string;
    iv: string;
    salt: string;
    kemCiphertext?: string;
    algorithm: string;
  };
}): Promise<{ id: string }> {
  const docId = crypto.randomUUID();
  const grantId = crypto.randomUUID();

  await transact([
    // Create the document
    ["update", "documents", docId, {
      type: "doc",
      encryptedTitle: "",
      encryptedTitleIv: "",
      algorithm: params.algorithm,
      encryptedSnapshot: params.encryptedSnapshot,
      encryptedSnapshotIv: params.encryptedSnapshotIv,
      snapshotHash: params.snapshotHash,
      snapshotSequenceNumber: 0,
      createdAt: Date.now(),
    }],
    // Link document to creator
    ["link", "documents", docId, { creator: params.creatorIdentityId }],
    // Create access grant for the creator
    ["update", "accessGrants", grantId, {
      encryptedSymmetricKey: params.accessGrant.encryptedSymmetricKey,
      iv: params.accessGrant.iv,
      salt: params.accessGrant.salt,
      ...(params.accessGrant.kemCiphertext !== undefined
        ? { kemCiphertext: params.accessGrant.kemCiphertext }
        : {}),
      algorithm: params.accessGrant.algorithm,
      createdAt: Date.now(),
    }],
    // Link access grant to document and identity
    ["link", "accessGrants", grantId, { document: docId }],
    ["link", "accessGrants", grantId, { grantee: params.creatorIdentityId }],
    ["link", "accessGrants", grantId, { grantor: params.creatorIdentityId }],
  ]);

  return { id: docId };
}

export async function addEdit(params: {
  documentId: string;
  encryptedPatch: string;
  encryptedPatchIv: string;
  signature: string;
  baseSequenceNumber: number;
  sequenceNumber: number;
  resultingSnapshotHash: string;
  encryptedResultingSnapshot: string;
  encryptedResultingSnapshotIv: string;
  algorithm: string;
  authorIdentityId: string;
}): Promise<{ id: string }> {
  const editId = crypto.randomUUID();

  const docCheck = await query({
    documents: {
      $: { where: { id: params.documentId } },
    },
  });
  const docs = (docCheck.documents as Array<Record<string, unknown>>) || [];
  if (docs.length === 0) {
    throw new Error("Document not found");
  }
  const currentSeq = (docs[0].snapshotSequenceNumber as number) || 0;
  if (currentSeq !== params.baseSequenceNumber) {
    throw new Error(
      `Base sequence mismatch: expected ${currentSeq}, got ${params.baseSequenceNumber}`,
    );
  }

  await transact([
    ["update", "edits", editId, {
      encryptedContent: "",
      encryptedContentIv: "",
      encryptedPatch: params.encryptedPatch,
      encryptedPatchIv: params.encryptedPatchIv,
      signature: params.signature,
      baseSequenceNumber: params.baseSequenceNumber,
      sequenceNumber: params.sequenceNumber,
      resultingSnapshotHash: params.resultingSnapshotHash,
      algorithm: params.algorithm,
      createdAt: Date.now(),
    }],
    ["update", "documents", params.documentId, {
      type: "doc",
      encryptedTitle: "",
      encryptedTitleIv: "",
      encryptedSnapshot: params.encryptedResultingSnapshot,
      encryptedSnapshotIv: params.encryptedResultingSnapshotIv,
      snapshotHash: params.resultingSnapshotHash,
      snapshotSequenceNumber: params.sequenceNumber,
    }],
    ["link", "edits", editId, { document: params.documentId }],
    ["link", "edits", editId, { author: params.authorIdentityId }],
  ]);

  return { id: editId };
}

export async function getDocumentEdits(
  documentId: string,
): Promise<unknown[]> {
  const result = await query({
    edits: {
      $: {
        where: { "document.id": documentId },
        order: { serverCreatedAt: "asc" },
      },
      author: {},
    },
  });

  return (result.edits as unknown[]) || [];
}

export async function createAccessGrant(params: {
  documentId: string;
  granteeIdentityId: string;
  grantorIdentityId: string;
  encryptedSymmetricKey: string;
  iv: string;
  salt: string;
  kemCiphertext?: string;
  algorithm: string;
}): Promise<{ id: string }> {
  const grantId = crypto.randomUUID();

  await transact([
    ["update", "accessGrants", grantId, {
      encryptedSymmetricKey: params.encryptedSymmetricKey,
      iv: params.iv,
      salt: params.salt,
      ...(params.kemCiphertext !== undefined
        ? { kemCiphertext: params.kemCiphertext }
        : {}),
      algorithm: params.algorithm,
      createdAt: Date.now(),
    }],
    ["link", "accessGrants", grantId, { document: params.documentId }],
    ["link", "accessGrants", grantId, { grantee: params.granteeIdentityId }],
    ["link", "accessGrants", grantId, { grantor: params.grantorIdentityId }],
  ]);

  return { id: grantId };
}

/** Fetch one document with its access grants for a specific identity */
export async function getDocumentForIdentity(
  documentId: string,
  identityId: string,
): Promise<Record<string, unknown> | null> {
  const result = await query({
    accessGrants: {
      $: {
        where: {
          "grantee.id": identityId,
          "document.id": documentId,
        },
      },
      document: {},
      grantor: {},
    },
  });
  const grants = (result.accessGrants as Array<{
    id: string;
    encryptedSymmetricKey: string;
    iv: string;
    salt: string;
    kemCiphertext?: string;
    algorithm: string;
    document: Array<Record<string, unknown>>;
    grantor: Array<Record<string, unknown>>;
  }>) || [];
  if (grants.length === 0) return null;
  const doc = grants[0].document?.[0];
  if (!doc || !doc.id) return null;
  return {
    ...doc,
    accessGrants: grants.map((g) => ({
      id: g.id,
      encryptedSymmetricKey: g.encryptedSymmetricKey,
      iv: g.iv,
      salt: g.salt,
      ...(g.kemCiphertext !== undefined
        ? { kemCiphertext: g.kemCiphertext }
        : {}),
      algorithm: g.algorithm,
      grantor: g.grantor,
    })),
  };
}

export async function getDocumentsForIdentity(
  identityId: string,
): Promise<unknown[]> {
  // Query access grants for this identity, following links to documents and grantors
  const result = await query({
    accessGrants: {
      $: { where: { "grantee.id": identityId } },
      document: {},
      grantor: {},
    },
  });

  const grants = (result.accessGrants as Array<{
    id: string;
    encryptedSymmetricKey: string;
    iv: string;
    salt: string;
    kemCiphertext?: string;
    algorithm: string;
    document: Array<Record<string, unknown>>;
    grantor: Array<Record<string, unknown>>;
  }>) || [];

  // Group by document, attaching access grant info
  const docMap = new Map<string, Record<string, unknown>>();
  for (const grant of grants) {
    const doc = grant.document?.[0];
    if (!doc || !doc.id) continue;
    const docId = doc.id as string;

    if (!docMap.has(docId)) {
      docMap.set(docId, {
        ...doc,
        accessGrants: [],
      });
    }

    const existing = docMap.get(docId)!;
    (existing.accessGrants as unknown[]).push({
      id: grant.id,
      encryptedSymmetricKey: grant.encryptedSymmetricKey,
      iv: grant.iv,
      salt: grant.salt,
      ...(grant.kemCiphertext !== undefined
        ? { kemCiphertext: grant.kemCiphertext }
        : {}),
      algorithm: grant.algorithm,
      grantor: grant.grantor,
    });
  }

  return Array.from(docMap.values());
}

export async function deleteAllDocuments(
  identityId: string,
): Promise<{ deleted: number }> {
  // Only delete documents created/owned by this identity, never shared documents.
  const docQuery = await query({
    documents: {
      $: { where: { "creator.id": identityId } },
    },
  });
  const docs = (docQuery.documents || []) as Array<{ id?: string }>;
  const docIds = docs.map((d) => d.id).filter((id): id is string =>
    Boolean(id)
  );
  if (docIds.length === 0) return { deleted: 0 };

  const steps: unknown[] = [];

  // Delete all access grants and edits for each owned document
  const [grantQueries, editQueries] = await Promise.all([
    Promise.all(docIds.map((id) =>
      query({
        accessGrants: { $: { where: { "document.id": id } } },
      })
    )),
    Promise.all(docIds.map((id) =>
      query({
        edits: { $: { where: { "document.id": id } } },
      })
    )),
  ]);
  for (const result of grantQueries) {
    const grants = (result.accessGrants || []) as Array<{ id?: string }>;
    for (const g of grants) {
      if (g.id) steps.push(["delete", "accessGrants", g.id, {}]);
    }
  }
  for (const result of editQueries) {
    const edits = (result.edits || []) as Array<{ id?: string }>;
    for (const e of edits) {
      if (e.id) steps.push(["delete", "edits", e.id, {}]);
    }
  }

  // Delete documents
  for (const docId of docIds) {
    steps.push(["delete", "documents", docId, {}]);
  }

  if (steps.length > 0) await transact(steps);
  return { deleted: docIds.length };
}

export async function deleteDocument(
  documentId: string,
  identityId: string,
): Promise<{ success: boolean; deleted: number } | null> {
  // Only the document creator/owner may delete the document.
  const docQuery = await query({
    documents: {
      $: { where: { id: documentId, "creator.id": identityId } },
    },
  });
  const docs = (docQuery.documents || []) as Array<{ id?: string }>;
  if (docs.length === 0) return null;

  const steps: unknown[] = [];

  // Query all access grants for this document
  const grantQuery = await query({
    accessGrants: {
      $: { where: { "document.id": documentId } },
    },
  });
  const grants = (grantQuery.accessGrants || []) as Array<{ id?: string }>;
  for (const g of grants) {
    if (g.id) steps.push(["delete", "accessGrants", g.id, {}]);
  }

  // Query all edits for this document
  const editQuery = await query({
    edits: { $: { where: { "document.id": documentId } } },
  });
  const edits = (editQuery.edits || []) as Array<{ id?: string }>;
  for (const e of edits) {
    if (e.id) steps.push(["delete", "edits", e.id, {}]);
  }

  // Delete the document itself
  steps.push(["delete", "documents", documentId, {}]);

  if (steps.length > 0) await transact(steps);
  return { success: true, deleted: 1 };
}

export async function getIdentity(
  identityId: string,
): Promise<Record<string, unknown> | null> {
  const result = await query({
    identities: {
      $: { where: { id: identityId } },
    },
  });

  const identities = result.identities as unknown[];
  if (!identities || identities.length === 0) return null;
  return identities[0] as Record<string, unknown>;
}

// ─── Webhook Operations ───────────────────────────────────────────────────────

export async function createWebhook(params: {
  url: string;
  resourceType: string;
  resourceId: string;
  events: string[];
  secret: string;
  ownerIdentityId: string;
}): Promise<{ id: string }> {
  const id = crypto.randomUUID();

  await transact([
    ["update", "webhooks", id, {
      url: params.url,
      resourceType: params.resourceType,
      resourceId: params.resourceId,
      events: JSON.stringify(params.events),
      secret: params.secret,
      active: true,
      failureCount: 0,
      createdAt: Date.now(),
    }],
    ["link", "webhooks", id, { owner: params.ownerIdentityId }],
  ]);

  return { id };
}

export async function getWebhooksForIdentity(
  identityId: string,
): Promise<unknown[]> {
  const result = await query({
    webhooks: {
      $: { where: { "owner.id": identityId } },
    },
  });

  return (result.webhooks as unknown[]) || [];
}

export async function deleteWebhook(
  webhookId: string,
  ownerIdentityId: string,
): Promise<boolean> {
  // Verify ownership first
  const result = await query({
    webhooks: {
      $: { where: { id: webhookId, "owner.id": ownerIdentityId } },
    },
  });

  const hooks = (result.webhooks as unknown[]) || [];
  if (hooks.length === 0) return false;

  await transact([
    ["delete", "webhooks", webhookId, {}],
  ]);

  return true;
}

/** Find all active webhooks for a resource + event type */
export async function getWebhooksForResource(
  resourceType: string,
  resourceId: string,
): Promise<
  Array<{ id: string; url: string; secret: string; events: string[] }>
> {
  const result = await query({
    webhooks: {
      $: { where: { resourceType, resourceId, active: true } },
    },
  });

  const hooks = (result.webhooks as Array<Record<string, unknown>>) || [];
  return hooks.map((h) => ({
    id: h.id as string,
    url: h.url as string,
    secret: h.secret as string,
    events: JSON.parse(h.events as string) as string[],
  }));
}

/** Increment failure count; deactivate after 10 consecutive failures */
export async function recordWebhookFailure(webhookId: string): Promise<void> {
  // Read current failure count
  const result = await query({
    webhooks: {
      $: { where: { id: webhookId } },
    },
  });

  const hooks = (result.webhooks as Array<Record<string, unknown>>) || [];
  if (hooks.length === 0) return;

  const current = (hooks[0].failureCount as number) || 0;
  const newCount = current + 1;

  const data: Record<string, unknown> = { failureCount: newCount };
  if (newCount >= 10) {
    data.active = false;
  }

  await transact([
    ["update", "webhooks", webhookId, data],
  ]);
}

/** Reset failure count on successful delivery */
export async function recordWebhookSuccess(webhookId: string): Promise<void> {
  await transact([
    ["update", "webhooks", webhookId, { failureCount: 0 }],
  ]);
}
