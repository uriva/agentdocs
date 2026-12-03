import test from "node:test";
import assert from "node:assert/strict";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import {
  ALGORITHMS,
  LEGACY_V1_ALGORITHMS,
  base64urlDecode,
  base64urlEncode,
  createAccessGrant,
  decryptAccessGrant,
  exportIdentity,
  generateDocumentKey,
  generateIdentityKeyPair,
  importIdentity,
  parseAlgorithmSuite,
  sign,
  signRequest,
  symmetricDecrypt,
  symmetricEncrypt,
  verify,
  verifyRequest,
  type AccessGrant,
  type IdentityKeyPair,
} from "../dist/index.js";

/** Construct a genuine legacy v1 (Ed25519 + X25519) identity using Web Crypto directly */
async function generateLegacyV1Identity(): Promise<IdentityKeyPair> {
  const signingKeyPair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const encryptionKeyPair = (await crypto.subtle.generateKey("X25519", true, [
    "deriveKey",
    "deriveBits",
  ])) as CryptoKeyPair;

  const signingPub = new Uint8Array(
    await crypto.subtle.exportKey("raw", signingKeyPair.publicKey)
  );
  const signingPriv = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", signingKeyPair.privateKey)
  );
  const encPub = new Uint8Array(
    await crypto.subtle.exportKey("raw", encryptionKeyPair.publicKey)
  );
  const encPriv = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", encryptionKeyPair.privateKey)
  );

  return {
    signing: {
      publicKey: base64urlEncode(signingPub),
      privateKey: base64urlEncode(signingPriv),
    },
    encryption: {
      publicKey: base64urlEncode(encPub),
      privateKey: base64urlEncode(encPriv),
    },
    algorithm: LEGACY_V1_ALGORITHMS,
  };
}

/** Build a pre-migration legacy v1 access grant using raw Web Crypto X25519 + HKDF */
async function createPreMigrationLegacyGrant(
  docKeyBase64url: string,
  senderEncPrivBase64url: string,
  recipientEncPubBase64url: string,
  encodeDocKeyAsUtf8 = false
): Promise<AccessGrant> {
  const myPriv = await crypto.subtle.importKey(
    "pkcs8",
    base64urlDecode(senderEncPrivBase64url),
    "X25519",
    false,
    ["deriveBits"]
  );
  const theirPub = await crypto.subtle.importKey(
    "raw",
    base64urlDecode(recipientEncPubBase64url),
    "X25519",
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: "X25519", public: theirPub },
    myPriv,
    256
  );
  const hkdfKey = await crypto.subtle.importKey(
    "raw",
    sharedBits,
    "HKDF",
    false,
    ["deriveKey"]
  );
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const wrappingKey = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: new TextEncoder().encode("agentdocs-access-grant"),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"]
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encodeDocKeyAsUtf8
    ? new TextEncoder().encode(docKeyBase64url)
    : base64urlDecode(docKeyBase64url);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrappingKey, plaintext)
  );
  return {
    encryptedSymmetricKey: base64urlEncode(encrypted),
    iv: base64urlEncode(iv),
    salt: base64urlEncode(salt),
    algorithm: LEGACY_V1_ALGORITHMS,
  };
}

function flipBit(base64urlStr: string, byteOffset: number): string {
  const bytes = base64urlDecode(base64urlStr);
  bytes[byteOffset] ^= 0x01;
  return base64urlEncode(bytes);
}

test("v2 hybrid identity generation, key sizes, and export/import round-trip", async () => {
  const id = await generateIdentityKeyPair();

  assert.deepEqual(id.algorithm, {
    signing: "Ed25519+ML-DSA-65",
    keyExchange: "X25519+ML-KEM-768",
    symmetric: "AES-GCM-256",
  });

  // 32B Ed25519 + 1952B ML-DSA-65 = 1984B
  assert.equal(base64urlDecode(id.signing.publicKey).length, 1984);
  // 32B X25519 + 1184B ML-KEM-768 = 1216B
  assert.equal(base64urlDecode(id.encryption.publicKey).length, 1216);

  const exported = exportIdentity(id);
  // Compact seed-based export easily fits in a QR code (< 1000 chars)
  assert.ok(exported.length < 1000, `Expected compact export, got ${exported.length} chars`);

  const reimported = await importIdentity(exported);
  assert.deepEqual(reimported, id);
});

test("v2 hybrid signing & verification checks BOTH Ed25519 and ML-DSA-65 halves", async () => {
  const id = await generateIdentityKeyPair();
  const data = new TextEncoder().encode("agentdocs v2 hybrid signature test");

  const sig = await sign(data, id.signing.privateKey);
  // 64B Ed25519 + 3309B ML-DSA-65 = 3373B
  assert.equal(base64urlDecode(sig).length, 3373);

  assert.equal(await verify(data, sig, id.signing.publicKey), true);
  assert.equal(
    await verify(data, sig, id.signing.publicKey, ALGORITHMS.signing),
    true
  );

  // Tamper Ed25519 half (byte 0..63) -> must fail
  const tamperedEd = flipBit(sig, 10);
  assert.equal(await verify(data, tamperedEd, id.signing.publicKey), false);

  // Tamper ML-DSA-65 half (byte 64..3372) -> must fail
  const tamperedPq = flipBit(sig, 64 + 100);
  assert.equal(await verify(data, tamperedPq, id.signing.publicKey), false);

  // Wrong message -> must fail
  const wrongData = new TextEncoder().encode("tampered payload");
  assert.equal(await verify(wrongData, sig, id.signing.publicKey), false);

  // Downgrade attack: Ed25519-only 64-byte signature against v2 public key -> must fail
  const edOnlySig = base64urlEncode(base64urlDecode(sig).subarray(0, 64));
  assert.equal(await verify(data, edOnlySig, id.signing.publicKey), false);
  assert.equal(
    await verify(data, edOnlySig, id.signing.publicKey, LEGACY_V1_ALGORITHMS.signing),
    false
  );
});

test("v2 hybrid request signing & verification", async () => {
  const id = await generateIdentityKeyPair();
  const now = Date.now();
  const body = JSON.stringify({ hello: "post-quantum" });

  const sig = await signRequest(
    "POST",
    "/api/documents",
    now,
    body,
    id.signing.privateKey
  );

  assert.equal(
    await verifyRequest(
      "POST",
      "/api/documents",
      now,
      body,
      sig,
      id.signing.publicKey,
      ALGORITHMS.signing
    ),
    true
  );

  // Tampered body -> fail
  assert.equal(
    await verifyRequest(
      "POST",
      "/api/documents",
      now,
      '{"hello":"tampered"}',
      sig,
      id.signing.publicKey
    ),
    false
  );

  // Stale timestamp (> 5 min) -> fail
  const stale = now - 6 * 60 * 1000;
  const staleSig = await signRequest(
    "GET",
    "/api/documents",
    stale,
    undefined,
    id.signing.privateKey
  );
  assert.equal(
    await verifyRequest(
      "GET",
      "/api/documents",
      stale,
      undefined,
      staleSig,
      id.signing.publicKey
    ),
    false
  );
});

test("v2 hybrid access grants (X25519+ML-KEM-768) require BOTH halves", async () => {
  const alice = await generateIdentityKeyPair();
  const bob = await generateIdentityKeyPair();
  const charlie = await generateIdentityKeyPair();
  const docKey = await generateDocumentKey();

  // Alice -> Bob hybrid grant
  const grant = await createAccessGrant(
    docKey,
    alice.encryption.privateKey,
    bob.encryption.publicKey
  );

  assert.equal(grant.algorithm.keyExchange, "X25519+ML-KEM-768");
  assert.ok(grant.kemCiphertext, "v2 grant must include kemCiphertext");
  assert.equal(base64urlDecode(grant.kemCiphertext!).length, 1088);

  // Bob decrypts
  const recovered = await decryptAccessGrant(
    grant,
    bob.encryption.privateKey,
    alice.encryption.publicKey
  );
  assert.equal(recovered, docKey);

  // Self-grant (creator -> creator)
  const selfGrant = await createAccessGrant(
    docKey,
    alice.encryption.privateKey,
    alice.encryption.publicKey
  );
  assert.equal(
    await decryptAccessGrant(
      selfGrant,
      alice.encryption.privateKey,
      alice.encryption.publicKey
    ),
    docKey
  );

  // Tampering ML-KEM ciphertext -> must fail
  const tamperedKemGrant: AccessGrant = {
    ...grant,
    kemCiphertext: flipBit(grant.kemCiphertext!, 42),
  };
  await assert.rejects(() =>
    decryptAccessGrant(
      tamperedKemGrant,
      bob.encryption.privateKey,
      alice.encryption.publicKey
    )
  );

  // Tampering X25519 half (wrong sender X25519 public key while keeping valid ML-KEM ct) -> must fail
  const alicePubBytes = base64urlDecode(alice.encryption.publicKey);
  const charliePubBytes = base64urlDecode(charlie.encryption.publicKey);
  const forgedSenderPub = new Uint8Array(alicePubBytes.length);
  forgedSenderPub.set(charliePubBytes.subarray(0, 32), 0); // Charlie's X25519
  forgedSenderPub.set(alicePubBytes.subarray(32), 32); // Alice's ML-KEM
  await assert.rejects(() =>
    decryptAccessGrant(
      grant,
      bob.encryption.privateKey,
      base64urlEncode(forgedSenderPub)
    )
  );

  // Stripping kemCiphertext from a v2 grant -> must fail
  const strippedGrant: AccessGrant = {
    encryptedSymmetricKey: grant.encryptedSymmetricKey,
    iv: grant.iv,
    salt: grant.salt,
    algorithm: grant.algorithm,
  };
  await assert.rejects(
    () =>
      decryptAccessGrant(
        strippedGrant,
        bob.encryption.privateKey,
        alice.encryption.publicKey
      ),
    /missing kemCiphertext/
  );

  // Wrong recipient -> must fail
  await assert.rejects(() =>
    decryptAccessGrant(
      grant,
      charlie.encryption.privateKey,
      alice.encryption.publicKey
    )
  );

  // Full document E2EE round-trip
  const plaintext = JSON.stringify({ kind: "doc", title: "PQ Secret", content: "Hello quantum-safe world" });
  const encryptedDoc = await symmetricEncrypt(plaintext, docKey);
  const decryptedDoc = await symmetricDecrypt(encryptedDoc, recovered);
  assert.equal(decryptedDoc, plaintext);
});

test("legacy v1 (Ed25519 + X25519) identities, signatures, exports, and grants remain compatible", async () => {
  const v1Alice = await generateLegacyV1Identity();
  const v1Bob = await generateLegacyV1Identity();

  // Export/import round-trip for legacy v1 identity
  const exported = exportIdentity(v1Alice);
  const reimported = await importIdentity(exported);
  assert.deepEqual(reimported, v1Alice);
  assert.deepEqual(reimported.algorithm, LEGACY_V1_ALGORITHMS);

  // Legacy v1 signing & verification
  const data = new TextEncoder().encode("legacy v1 message");
  const sig = await sign(data, v1Alice.signing.privateKey);
  assert.equal(base64urlDecode(sig).length, 64);
  assert.equal(await verify(data, sig, v1Alice.signing.publicKey), true);
  assert.equal(
    await verify(data, sig, v1Alice.signing.publicKey, LEGACY_V1_ALGORITHMS.signing),
    true
  );
  assert.equal(await verify(data, flipBit(sig, 5), v1Alice.signing.publicKey), false);

  // Legacy v1 request auth
  const ts = Date.now();
  const reqSig = await signRequest(
    "GET",
    "/api/documents",
    ts,
    undefined,
    v1Alice.signing.privateKey
  );
  assert.equal(
    await verifyRequest(
      "GET",
      "/api/documents",
      ts,
      undefined,
      reqSig,
      v1Alice.signing.publicKey,
      LEGACY_V1_ALGORITHMS.signing
    ),
    true
  );

  // Legacy v1 -> v1 access grant via createAccessGrant
  const docKey = await generateDocumentKey();
  const grant = await createAccessGrant(
    docKey,
    v1Alice.encryption.privateKey,
    v1Bob.encryption.publicKey
  );
  assert.equal(grant.algorithm.keyExchange, "X25519");
  assert.equal(grant.kemCiphertext, undefined);
  assert.equal(
    await decryptAccessGrant(
      grant,
      v1Bob.encryption.privateKey,
      v1Alice.encryption.publicKey
    ),
    docKey
  );

  // Pre-migration grant (raw Web Crypto bytes) decrypts identically
  const preMigGrant = await createPreMigrationLegacyGrant(
    docKey,
    v1Alice.encryption.privateKey,
    v1Bob.encryption.publicKey,
    false
  );
  assert.equal(
    await decryptAccessGrant(
      preMigGrant,
      v1Bob.encryption.privateKey,
      v1Alice.encryption.publicKey
    ),
    docKey
  );

  // Safescript-style UTF-8 wrapped docKey legacy grant also decrypts
  const safescriptGrant = await createPreMigrationLegacyGrant(
    docKey,
    v1Alice.encryption.privateKey,
    v1Bob.encryption.publicKey,
    true
  );
  assert.equal(
    await decryptAccessGrant(
      safescriptGrant,
      v1Bob.encryption.privateKey,
      v1Alice.encryption.publicKey
    ),
    docKey
  );
});

test("mixed v2 <-> v1 interoperability", async () => {
  const v2User = await generateIdentityKeyPair();
  const v1User = await generateLegacyV1Identity();
  const docKey = await generateDocumentKey();

  // v2 sender -> v1 recipient falls back to legacy v1 X25519 grant
  const v2ToV1Grant = await createAccessGrant(
    docKey,
    v2User.encryption.privateKey,
    v1User.encryption.publicKey
  );
  assert.equal(v2ToV1Grant.algorithm.keyExchange, "X25519");
  assert.equal(v2ToV1Grant.kemCiphertext, undefined);
  assert.equal(
    await decryptAccessGrant(
      v2ToV1Grant,
      v1User.encryption.privateKey,
      v2User.encryption.publicKey
    ),
    docKey
  );

  // v1 sender -> v2 recipient creates a full hybrid X25519+ML-KEM-768 grant!
  const v1ToV2Grant = await createAccessGrant(
    docKey,
    v1User.encryption.privateKey,
    v2User.encryption.publicKey
  );
  assert.equal(v1ToV2Grant.algorithm.keyExchange, "X25519+ML-KEM-768");
  assert.ok(v1ToV2Grant.kemCiphertext);
  assert.equal(
    await decryptAccessGrant(
      v1ToV2Grant,
      v2User.encryption.privateKey,
      v1User.encryption.publicKey
    ),
    docKey
  );

  // v1 recipient cannot decrypt a v2 hybrid grant
  await assert.rejects(
    () =>
      decryptAccessGrant(
        v1ToV2Grant,
        v1User.encryption.privateKey,
        v2User.encryption.publicKey
      ),
    /legacy v1 X25519 private key/
  );
});

test("expanded (format 0x02) v2 hybrid private keys work for signing, grants, and import", async () => {
  const ed = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const x = (await crypto.subtle.generateKey("X25519", true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const edPkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", ed.privateKey)
  );
  const xPkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", x.privateKey)
  );
  const edPub = new Uint8Array(
    await crypto.subtle.exportKey("raw", ed.publicKey)
  );
  const xPub = new Uint8Array(await crypto.subtle.exportKey("raw", x.publicKey));

  const dsa = ml_dsa65.keygen();
  const kem = ml_kem768.keygen();

  const encodeExpanded = (pkcs8: Uint8Array, sk: Uint8Array) => {
    const buf = new Uint8Array(4 + pkcs8.length + sk.length);
    buf[0] = 0x02;
    buf[1] = 0x02; // expanded secretKey format
    buf[2] = (pkcs8.length >> 8) & 0xff;
    buf[3] = pkcs8.length & 0xff;
    buf.set(pkcs8, 4);
    buf.set(sk, 4 + pkcs8.length);
    return base64urlEncode(buf);
  };

  const expandedId: IdentityKeyPair = {
    signing: {
      publicKey: base64urlEncode(new Uint8Array([...edPub, ...dsa.publicKey])),
      privateKey: encodeExpanded(edPkcs8, dsa.secretKey),
    },
    encryption: {
      publicKey: base64urlEncode(new Uint8Array([...xPub, ...kem.publicKey])),
      privateKey: encodeExpanded(xPkcs8, kem.secretKey),
    },
    algorithm: ALGORITHMS,
  };

  const reimported = await importIdentity(exportIdentity(expandedId));
  assert.deepEqual(reimported, expandedId);

  const msg = new TextEncoder().encode("expanded key test");
  const sig = await sign(msg, expandedId.signing.privateKey);
  assert.equal(await verify(msg, sig, expandedId.signing.publicKey), true);

  const docKey = await generateDocumentKey();
  const grant = await createAccessGrant(
    docKey,
    expandedId.encryption.privateKey,
    expandedId.encryption.publicKey
  );
  assert.equal(
    await decryptAccessGrant(
      grant,
      expandedId.encryption.privateKey,
      expandedId.encryption.publicKey
    ),
    docKey
  );
});

test("parseAlgorithmSuite handles v2, v1, legacy strings, and invalid values", () => {
  assert.deepEqual(parseAlgorithmSuite(JSON.stringify(ALGORITHMS)), ALGORITHMS);
  assert.deepEqual(
    parseAlgorithmSuite(JSON.stringify(LEGACY_V1_ALGORITHMS)),
    LEGACY_V1_ALGORITHMS
  );
  assert.deepEqual(
    parseAlgorithmSuite("Ed25519-X25519-AES256GCM"),
    LEGACY_V1_ALGORITHMS
  );
  assert.deepEqual(
    parseAlgorithmSuite("Ed25519+ML-DSA-65/X25519+ML-KEM-768/AES-GCM-256"),
    ALGORITHMS
  );
  assert.deepEqual(parseAlgorithmSuite(undefined), LEGACY_V1_ALGORITHMS);
});
