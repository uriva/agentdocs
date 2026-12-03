import { assertEquals } from "@std/assert";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  ALGORITHMS,
  base64urlDecode,
  base64urlEncode,
  LEGACY_V1_ALGORITHMS,
  parseSigningAlgorithm,
  sign,
  verify,
  verifyRequest,
} from "./crypto.ts";
import {
  CreateDocumentRequest,
  RegisterIdentityRequest,
  ShareDocumentRequest,
} from "./schema.ts";

async function generateHybridSigningKeyPair() {
  const ed = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const edPub = new Uint8Array(
    await crypto.subtle.exportKey("raw", ed.publicKey),
  );
  const edPriv = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", ed.privateKey),
  );

  const seed = crypto.getRandomValues(new Uint8Array(32));
  const pq = ml_dsa65.keygen(seed);

  const pub = new Uint8Array(edPub.length + pq.publicKey.length);
  pub.set(edPub, 0);
  pub.set(pq.publicKey, edPub.length);

  const priv = new Uint8Array(4 + edPriv.length + seed.length);
  priv[0] = 0x02;
  priv[1] = 0x01;
  priv[2] = (edPriv.length >> 8) & 0xff;
  priv[3] = edPriv.length & 0xff;
  priv.set(edPriv, 4);
  priv.set(seed, 4 + edPriv.length);

  return {
    publicKey: base64urlEncode(pub),
    privateKey: base64urlEncode(priv),
  };
}

async function generateLegacySigningKeyPair() {
  const ed = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const edPub = new Uint8Array(
    await crypto.subtle.exportKey("raw", ed.publicKey),
  );
  const edPriv = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", ed.privateKey),
  );
  return {
    publicKey: base64urlEncode(edPub),
    privateKey: base64urlEncode(edPriv),
  };
}

async function signApiRequest(
  method: string,
  path: string,
  timestamp: number,
  body: string | undefined,
  privateKey: string,
): Promise<string> {
  const bodyBytes = body ? new TextEncoder().encode(body) : new Uint8Array(0);
  const bodyHash = base64urlEncode(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bodyBytes)),
  );
  const message = `${method}\n${path}\n${timestamp}\n${bodyHash}`;
  return sign(new TextEncoder().encode(message), privateKey);
}

function flipBit(b64: string, index: number): string {
  const bytes = base64urlDecode(b64);
  bytes[index] ^= 0x01;
  return base64urlEncode(bytes);
}

Deno.test("api/crypto verifies v2 hybrid Ed25519+ML-DSA-65 request signatures and rejects tampering", async () => {
  const kp = await generateHybridSigningKeyPair();
  const ts = Date.now();
  const body = JSON.stringify({ test: true });

  const sig = await signApiRequest(
    "POST",
    "/api/documents",
    ts,
    body,
    kp.privateKey,
  );
  assertEquals(base64urlDecode(sig).length, 3373);

  assertEquals(
    await verifyRequest(
      "POST",
      "/api/documents",
      ts,
      body,
      sig,
      kp.publicKey,
      ALGORITHMS.signing,
    ),
    true,
  );

  // Tamper Ed25519 half
  assertEquals(
    await verifyRequest(
      "POST",
      "/api/documents",
      ts,
      body,
      flipBit(sig, 5),
      kp.publicKey,
      ALGORITHMS.signing,
    ),
    false,
  );

  // Tamper ML-DSA-65 half
  assertEquals(
    await verifyRequest(
      "POST",
      "/api/documents",
      ts,
      body,
      flipBit(sig, 64 + 200),
      kp.publicKey,
      ALGORITHMS.signing,
    ),
    false,
  );

  // Downgrade attack: 64-byte Ed25519-only signature against v2 public key
  const edOnlySig = base64urlEncode(base64urlDecode(sig).subarray(0, 64));
  assertEquals(
    await verifyRequest(
      "POST",
      "/api/documents",
      ts,
      body,
      edOnlySig,
      kp.publicKey,
      ALGORITHMS.signing,
    ),
    false,
  );
});

Deno.test("api/crypto maintains backward compatibility with legacy v1 Ed25519 request signatures", async () => {
  const kp = await generateLegacySigningKeyPair();
  const ts = Date.now();

  const sig = await signApiRequest(
    "GET",
    "/api/documents",
    ts,
    undefined,
    kp.privateKey,
  );
  assertEquals(base64urlDecode(sig).length, 64);

  assertEquals(
    await verifyRequest(
      "GET",
      "/api/documents",
      ts,
      undefined,
      sig,
      kp.publicKey,
      LEGACY_V1_ALGORITHMS.signing,
    ),
    true,
  );

  // Auto-detection when algorithm omitted
  assertEquals(
    await verifyRequest(
      "GET",
      "/api/documents",
      ts,
      undefined,
      sig,
      kp.publicKey,
    ),
    true,
  );

  // Tampered v1 signature fails
  assertEquals(
    await verify(
      new TextEncoder().encode("tampered"),
      sig,
      kp.publicKey,
      LEGACY_V1_ALGORITHMS.signing,
    ),
    false,
  );
});

Deno.test("parseSigningAlgorithm handles v2, v1, legacy strings, and undefined", () => {
  assertEquals(
    parseSigningAlgorithm(JSON.stringify(ALGORITHMS)),
    "Ed25519+ML-DSA-65",
  );
  assertEquals(
    parseSigningAlgorithm(JSON.stringify(LEGACY_V1_ALGORITHMS)),
    "Ed25519",
  );
  assertEquals(parseSigningAlgorithm("Ed25519-X25519-AES256GCM"), "Ed25519");
  assertEquals(parseSigningAlgorithm(undefined), undefined);
});

Deno.test("api/schema accepts both v2 hybrid (with kemCiphertext) and legacy v1 (without kemCiphertext) grants", () => {
  const v2Create = CreateDocumentRequest.safeParse({
    algorithm: "AES-GCM-256",
    encryptedSnapshot: "abc",
    encryptedSnapshotIv: "def",
    snapshotHash: "ghi",
    accessGrant: {
      encryptedSymmetricKey: "jkl",
      iv: "mno",
      salt: "pqr",
      kemCiphertext: "stu",
      algorithm: JSON.stringify(ALGORITHMS),
    },
  });
  assertEquals(v2Create.success, true);

  const v1Create = CreateDocumentRequest.safeParse({
    algorithm: "AES-GCM-256",
    encryptedSnapshot: "abc",
    encryptedSnapshotIv: "def",
    snapshotHash: "ghi",
    accessGrant: {
      encryptedSymmetricKey: "jkl",
      iv: "mno",
      salt: "pqr",
      algorithm: JSON.stringify(LEGACY_V1_ALGORITHMS),
    },
  });
  assertEquals(v1Create.success, true);

  const v2Share = ShareDocumentRequest.safeParse({
    granteeIdentityId: "id-1",
    encryptedSymmetricKey: "jkl",
    iv: "mno",
    salt: "pqr",
    kemCiphertext: "stu",
    algorithm: JSON.stringify(ALGORITHMS),
  });
  assertEquals(v2Share.success, true);

  const v1Share = ShareDocumentRequest.safeParse({
    granteeIdentityId: "id-1",
    encryptedSymmetricKey: "jkl",
    iv: "mno",
    salt: "pqr",
    algorithm: "AES-GCM-256",
  });
  assertEquals(v1Share.success, true);

  const v2Register = RegisterIdentityRequest.safeParse({
    signingPublicKey: "A".repeat(2646),
    encryptionPublicKey: "B".repeat(1622),
    name: "PQ Agent",
    algorithmSuite: JSON.stringify(ALGORITHMS),
    userId: "user-123",
  });
  assertEquals(v2Register.success, true);
});
