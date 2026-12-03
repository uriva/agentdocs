// @agentdocs/crypto - Core cryptographic operations for agentdocs E2EE
//
// Key types (v2 hybrid post-quantum default):
// - Ed25519 + ML-DSA-65: hybrid signing/verification (both halves must verify)
// - X25519 + ML-KEM-768: hybrid key exchange (combined via HKDF-SHA-256)
// - AES-256-GCM: symmetric encryption (document content — already PQ-safe)
//
// Legacy v1 compatibility (retained for reading/verifying/decrypting existing
// identities, signatures, and access grants, plus sharing with v1 recipients):
// - Ed25519: signing/verification
// - X25519: key exchange
// - AES-256-GCM: symmetric encryption

import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

// ─── Wire Constants ───────────────────────────────────────────────────────────

const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const X25519_PUBLIC_KEY_BYTES = 32;

const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
const ML_DSA_65_SECRET_KEY_BYTES = 4032;
const ML_DSA_65_SEED_BYTES = 32;
const ML_DSA_65_SIGNATURE_BYTES = 3309;

const ML_KEM_768_PUBLIC_KEY_BYTES = 1184;
const ML_KEM_768_SECRET_KEY_BYTES = 2400;
const ML_KEM_768_SEED_BYTES = 64;
const ML_KEM_768_CIPHERTEXT_BYTES = 1088;

const HYBRID_SIGNING_PUBLIC_KEY_BYTES =
  ED25519_PUBLIC_KEY_BYTES + ML_DSA_65_PUBLIC_KEY_BYTES; // 1984
const HYBRID_SIGNING_SIGNATURE_BYTES =
  ED25519_SIGNATURE_BYTES + ML_DSA_65_SIGNATURE_BYTES; // 3373
const HYBRID_ENCRYPTION_PUBLIC_KEY_BYTES =
  X25519_PUBLIC_KEY_BYTES + ML_KEM_768_PUBLIC_KEY_BYTES; // 1216

// Hybrid v2 private key binary envelope:
//   [0]      = 0x02 (hybrid v2 version marker — distinct from ASN.1 DER PKCS#8 0x30)
//   [1]      = 0x01 (seed representation) | 0x02 (expanded secret key representation)
//   [2..3]   = uint16 big-endian classical PKCS#8 byte length L
//   [4..4+L] = classical PKCS#8 bytes (Ed25519 or X25519)
//   [4+L..]  = PQ secret bytes (seed or expanded secret key)
const HYBRID_PRIVATE_KEY_VERSION = 0x02;
const HYBRID_PQ_FORMAT_SEED = 0x01;
const HYBRID_PQ_FORMAT_EXPANDED = 0x02;

const LEGACY_HKDF_INFO = new TextEncoder().encode("agentdocs-access-grant");
const HYBRID_HKDF_INFO_PREFIX = new TextEncoder().encode(
  "agentdocs-access-grant-v2:"
);

// ─── Encoding Utilities ───────────────────────────────────────────────────────

/** Convert bytes to URL-safe base64 (no padding), safe for arbitrarily large buffers */
export function base64urlEncode(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    parts.push(String.fromCharCode.apply(null, Array.from(chunk)));
  }
  return btoa(parts.join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Decode URL-safe base64 to bytes */
export function base64urlDecode(str: string): Uint8Array {
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Safely extract an exact ArrayBuffer slice for Web Crypto API calls */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
}

/** Concatenate multiple byte arrays into a single Uint8Array */
function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const arr of arrays) total += arr.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

// ─── Algorithm Identifiers ────────────────────────────────────────────────────

/** Modern v2 hybrid post-quantum algorithm suite (default for all new keys/grants/signatures) */
export const ALGORITHMS = {
  signing: "Ed25519+ML-DSA-65",
  keyExchange: "X25519+ML-KEM-768",
  symmetric: "AES-GCM-256",
} as const;

/** Legacy v1 classical algorithm suite (retained for backward compatibility) */
export const LEGACY_V1_ALGORITHMS = {
  signing: "Ed25519",
  keyExchange: "X25519",
  symmetric: "AES-GCM-256",
} as const;

export type SigningAlgorithm =
  | typeof ALGORITHMS.signing
  | typeof LEGACY_V1_ALGORITHMS.signing;

export type KeyExchangeAlgorithm =
  | typeof ALGORITHMS.keyExchange
  | typeof LEGACY_V1_ALGORITHMS.keyExchange;

export type SymmetricAlgorithm = typeof ALGORITHMS.symmetric;

export interface AlgorithmSuite {
  readonly signing: SigningAlgorithm;
  readonly keyExchange: KeyExchangeAlgorithm;
  readonly symmetric: SymmetricAlgorithm;
}

/** Parse a serialized algorithm suite (JSON or legacy string) into a typed AlgorithmSuite */
export function parseAlgorithmSuite(
  raw: string | Partial<AlgorithmSuite> | undefined | null
): AlgorithmSuite {
  if (raw && typeof raw === "object") {
    const signing: SigningAlgorithm =
      raw.signing === ALGORITHMS.signing
        ? ALGORITHMS.signing
        : LEGACY_V1_ALGORITHMS.signing;
    const keyExchange: KeyExchangeAlgorithm =
      raw.keyExchange === ALGORITHMS.keyExchange
        ? ALGORITHMS.keyExchange
        : LEGACY_V1_ALGORITHMS.keyExchange;
    return {
      signing,
      keyExchange,
      symmetric: ALGORITHMS.symmetric,
    };
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return parseAlgorithmSuite(parsed as Partial<AlgorithmSuite>);
      }
    } catch {
      // Non-JSON string suite identifier
      const isPqSign = raw.includes("ML-DSA-65");
      const isPqKem = raw.includes("ML-KEM-768");
      if (isPqSign || isPqKem) {
        return {
          signing: isPqSign ? ALGORITHMS.signing : LEGACY_V1_ALGORITHMS.signing,
          keyExchange: isPqKem
            ? ALGORITHMS.keyExchange
            : LEGACY_V1_ALGORITHMS.keyExchange,
          symmetric: ALGORITHMS.symmetric,
        };
      }
    }
  }
  return LEGACY_V1_ALGORITHMS;
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface IdentityKeyPair {
  /** Signing key pair (v2: Ed25519+ML-DSA-65; legacy v1: Ed25519) */
  signing: {
    publicKey: string; // base64url (v2: 32B Ed25519 || 1952B ML-DSA-65; v1: 32B Ed25519)
    privateKey: string; // base64url (v2: hybrid envelope; v1: PKCS8 DER)
  };
  /** Key exchange key pair (v2: X25519+ML-KEM-768; legacy v1: X25519) */
  encryption: {
    publicKey: string; // base64url (v2: 32B X25519 || 1184B ML-KEM-768; v1: 32B X25519)
    privateKey: string; // base64url (v2: hybrid envelope; v1: PKCS8 DER)
  };
  algorithm: AlgorithmSuite;
}

export interface ExportedIdentity {
  signing: { privateKey: string };
  encryption: { privateKey: string };
  algorithm: AlgorithmSuite;
}

export interface EncryptedPayload {
  ciphertext: string; // base64url-encoded
  iv: string; // base64url-encoded (12 bytes for AES-GCM)
  algorithm: string;
}

export interface AccessGrant {
  encryptedSymmetricKey: string; // base64url-encoded
  iv: string; // base64url-encoded
  salt: string; // base64url-encoded (for HKDF)
  /** Base64url-encoded ML-KEM-768 ciphertext (1088 bytes). Present for v2 X25519+ML-KEM-768 grants; omitted for legacy v1 X25519 grants. */
  kemCiphertext?: string;
  algorithm: AlgorithmSuite;
}

export interface SignedRequest {
  identityId: string;
  timestamp: number;
  signature: string; // base64url-encoded
  body?: string;
}

// ─── Hybrid Key Envelope Helpers ──────────────────────────────────────────────

function encodeHybridPrivateKey(
  classicalPkcs8: Uint8Array,
  pqBytes: Uint8Array,
  pqFormat: typeof HYBRID_PQ_FORMAT_SEED | typeof HYBRID_PQ_FORMAT_EXPANDED
): Uint8Array {
  if (classicalPkcs8.length > 0xffff) {
    throw new Error("Classical PKCS#8 private key too large");
  }
  const out = new Uint8Array(4 + classicalPkcs8.length + pqBytes.length);
  out[0] = HYBRID_PRIVATE_KEY_VERSION;
  out[1] = pqFormat;
  out[2] = (classicalPkcs8.length >> 8) & 0xff;
  out[3] = classicalPkcs8.length & 0xff;
  out.set(classicalPkcs8, 4);
  out.set(pqBytes, 4 + classicalPkcs8.length);
  return out;
}

interface ParsedHybridPrivateKey {
  classicalPkcs8: Uint8Array;
  pqFormat: typeof HYBRID_PQ_FORMAT_SEED | typeof HYBRID_PQ_FORMAT_EXPANDED;
  pqBytes: Uint8Array;
}

function isHybridPrivateKeyBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === HYBRID_PRIVATE_KEY_VERSION;
}

function parseHybridPrivateKey(bytes: Uint8Array): ParsedHybridPrivateKey {
  if (bytes.length < 4 || bytes[0] !== HYBRID_PRIVATE_KEY_VERSION) {
    throw new Error("Invalid hybrid v2 private key envelope");
  }
  const pqFormat = bytes[1];
  if (
    pqFormat !== HYBRID_PQ_FORMAT_SEED &&
    pqFormat !== HYBRID_PQ_FORMAT_EXPANDED
  ) {
    throw new Error(`Unsupported hybrid PQ key format: ${pqFormat}`);
  }
  const classicalLen = (bytes[2] << 8) | bytes[3];
  if (classicalLen === 0 || 4 + classicalLen >= bytes.length) {
    throw new Error("Malformed hybrid v2 private key lengths");
  }
  return {
    classicalPkcs8: bytes.slice(4, 4 + classicalLen),
    pqFormat,
    pqBytes: bytes.slice(4 + classicalLen),
  };
}

// Small bounded cache to avoid re-expanding ML-DSA/ML-KEM seeds on repeated calls
const MAX_EXPANDED_CACHE_SIZE = 16;
const expandedDsaKeyCache = new Map<
  string,
  { secretKey: Uint8Array; publicKey: Uint8Array }
>();
const expandedKemKeyCache = new Map<
  string,
  { secretKey: Uint8Array; publicKey: Uint8Array }
>();

function cacheSet<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= MAX_EXPANDED_CACHE_SIZE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function resolveMlDsaKeyPair(
  cacheKey: string,
  parsed: ParsedHybridPrivateKey
): { secretKey: Uint8Array; publicKey: Uint8Array } {
  const cached = expandedDsaKeyCache.get(cacheKey);
  if (cached) return cached;

  let result: { secretKey: Uint8Array; publicKey: Uint8Array };
  if (parsed.pqFormat === HYBRID_PQ_FORMAT_SEED) {
    if (parsed.pqBytes.length !== ML_DSA_65_SEED_BYTES) {
      throw new Error("Invalid ML-DSA-65 seed length");
    }
    result = ml_dsa65.keygen(parsed.pqBytes);
  } else {
    if (parsed.pqBytes.length !== ML_DSA_65_SECRET_KEY_BYTES) {
      throw new Error("Invalid ML-DSA-65 secret key length");
    }
    result = {
      secretKey: parsed.pqBytes,
      publicKey: ml_dsa65.getPublicKey(parsed.pqBytes),
    };
  }
  cacheSet(expandedDsaKeyCache, cacheKey, result);
  return result;
}

function resolveMlKemKeyPair(
  cacheKey: string,
  parsed: ParsedHybridPrivateKey
): { secretKey: Uint8Array; publicKey: Uint8Array } {
  const cached = expandedKemKeyCache.get(cacheKey);
  if (cached) return cached;

  let result: { secretKey: Uint8Array; publicKey: Uint8Array };
  if (parsed.pqFormat === HYBRID_PQ_FORMAT_SEED) {
    if (parsed.pqBytes.length !== ML_KEM_768_SEED_BYTES) {
      throw new Error("Invalid ML-KEM-768 seed length");
    }
    result = ml_kem768.keygen(parsed.pqBytes);
  } else {
    if (parsed.pqBytes.length !== ML_KEM_768_SECRET_KEY_BYTES) {
      throw new Error("Invalid ML-KEM-768 secret key length");
    }
    result = {
      secretKey: parsed.pqBytes,
      publicKey: ml_kem768.getPublicKey(parsed.pqBytes),
    };
  }
  cacheSet(expandedKemKeyCache, cacheKey, result);
  return result;
}

function extractClassicalPrivateKeyBytes(privateKeyBase64url: string): {
  classicalPkcs8: Uint8Array;
  isHybrid: boolean;
  parsedHybrid?: ParsedHybridPrivateKey;
} {
  const raw = base64urlDecode(privateKeyBase64url);
  if (isHybridPrivateKeyBytes(raw)) {
    const parsedHybrid = parseHybridPrivateKey(raw);
    return {
      classicalPkcs8: parsedHybrid.classicalPkcs8,
      isHybrid: true,
      parsedHybrid,
    };
  }
  return { classicalPkcs8: raw, isHybrid: false };
}

function parseEncryptionPublicKey(publicKeyBase64url: string): {
  x25519PublicKey: Uint8Array;
  mlKemPublicKey?: Uint8Array;
} {
  const raw = base64urlDecode(publicKeyBase64url);
  if (raw.length === HYBRID_ENCRYPTION_PUBLIC_KEY_BYTES) {
    return {
      x25519PublicKey: raw.slice(0, X25519_PUBLIC_KEY_BYTES),
      mlKemPublicKey: raw.slice(X25519_PUBLIC_KEY_BYTES),
    };
  }
  if (raw.length === X25519_PUBLIC_KEY_BYTES) {
    return { x25519PublicKey: raw };
  }
  throw new Error(`Invalid encryption public key length: ${raw.length}`);
}

// ─── Key Generation ───────────────────────────────────────────────────────────

/**
 * Generate a new v2 hybrid post-quantum identity key pair:
 * - Signing: Ed25519 + ML-DSA-65
 * - Encryption: X25519 + ML-KEM-768
 */
export async function generateIdentityKeyPair(): Promise<IdentityKeyPair> {
  const signingKeyPair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;

  const encryptionKeyPair = (await crypto.subtle.generateKey("X25519", true, [
    "deriveKey",
    "deriveBits",
  ])) as CryptoKeyPair;

  const [
    edPublicRaw,
    edPrivatePkcs8,
    xPublicRaw,
    xPrivatePkcs8,
  ] = await Promise.all([
    crypto.subtle
      .exportKey("raw", signingKeyPair.publicKey)
      .then((b) => new Uint8Array(b)),
    crypto.subtle
      .exportKey("pkcs8", signingKeyPair.privateKey)
      .then((b) => new Uint8Array(b)),
    crypto.subtle
      .exportKey("raw", encryptionKeyPair.publicKey)
      .then((b) => new Uint8Array(b)),
    crypto.subtle
      .exportKey("pkcs8", encryptionKeyPair.privateKey)
      .then((b) => new Uint8Array(b)),
  ]);

  const mlDsaSeed = crypto.getRandomValues(new Uint8Array(ML_DSA_65_SEED_BYTES));
  const mlDsaKeys = ml_dsa65.keygen(mlDsaSeed);

  const mlKemSeed = crypto.getRandomValues(
    new Uint8Array(ML_KEM_768_SEED_BYTES)
  );
  const mlKemKeys = ml_kem768.keygen(mlKemSeed);

  const hybridSigningPublic = concatBytes(edPublicRaw, mlDsaKeys.publicKey);
  const hybridSigningPrivate = encodeHybridPrivateKey(
    edPrivatePkcs8,
    mlDsaSeed,
    HYBRID_PQ_FORMAT_SEED
  );

  const hybridEncryptionPublic = concatBytes(xPublicRaw, mlKemKeys.publicKey);
  const hybridEncryptionPrivate = encodeHybridPrivateKey(
    xPrivatePkcs8,
    mlKemSeed,
    HYBRID_PQ_FORMAT_SEED
  );

  const signingPrivateKeyStr = base64urlEncode(hybridSigningPrivate);
  const encryptionPrivateKeyStr = base64urlEncode(hybridEncryptionPrivate);

  cacheSet(expandedDsaKeyCache, signingPrivateKeyStr, mlDsaKeys);
  cacheSet(expandedKemKeyCache, encryptionPrivateKeyStr, mlKemKeys);

  return {
    signing: {
      publicKey: base64urlEncode(hybridSigningPublic),
      privateKey: signingPrivateKeyStr,
    },
    encryption: {
      publicKey: base64urlEncode(hybridEncryptionPublic),
      privateKey: encryptionPrivateKeyStr,
    },
    algorithm: ALGORITHMS,
  };
}

/** Generate a random AES-256-GCM symmetric key for document encryption */
export async function generateDocumentKey(): Promise<string> {
  const key = (await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"]
  )) as CryptoKey;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  return base64urlEncode(raw);
}

// ─── Symmetric Encryption (AES-256-GCM) ──────────────────────────────────────

/** Encrypt plaintext with an AES-256-GCM key */
export async function symmetricEncrypt(
  plaintext: string,
  keyBase64url: string
): Promise<EncryptedPayload> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(base64urlDecode(keyBase64url)),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"]
  );

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      toArrayBuffer(encoded)
    )
  );

  return {
    ciphertext: base64urlEncode(ciphertext),
    iv: base64urlEncode(iv),
    algorithm: ALGORITHMS.symmetric,
  };
}

/** Decrypt ciphertext with an AES-256-GCM key */
export async function symmetricDecrypt(
  payload: EncryptedPayload,
  keyBase64url: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(base64urlDecode(keyBase64url)),
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"]
  );

  const iv = base64urlDecode(payload.iv);
  const ciphertext = base64urlDecode(payload.ciphertext);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(ciphertext)
  );

  return new TextDecoder().decode(plaintext);
}

// ─── Key Exchange (v2 Hybrid X25519+ML-KEM-768 & Legacy v1 X25519) ───────────

async function deriveX25519SharedBits(
  myX25519Pkcs8: Uint8Array,
  theirX25519RawPub: Uint8Array
): Promise<Uint8Array> {
  const myPrivateKey = await crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(myX25519Pkcs8),
    "X25519",
    false,
    ["deriveBits"]
  );

  const theirPublicKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(theirX25519RawPub),
    "X25519",
    false,
    []
  );

  const sharedBits = await crypto.subtle.deriveBits(
    { name: "X25519", public: theirPublicKey },
    myPrivateKey,
    256
  );

  return new Uint8Array(sharedBits);
}

async function hkdfDeriveAesKey(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array
): Promise<CryptoKey> {
  const hkdfKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(ikm),
    "HKDF",
    false,
    ["deriveKey"]
  );

  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(salt),
      info: toArrayBuffer(info),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/**
 * Derive a v2 hybrid AES-256-GCM wrapping key by combining X25519 ECDH shared
 * secret + ML-KEM-768 shared secret via HKDF-SHA-256, binding SHA-256(kemCiphertext)
 * in the HKDF info parameter.
 */
async function deriveHybridWrappingKey(
  x25519Shared: Uint8Array,
  mlKemShared: Uint8Array,
  kemCiphertext: Uint8Array,
  salt: Uint8Array
): Promise<CryptoKey> {
  const ikm = concatBytes(x25519Shared, mlKemShared);
  const ctHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", toArrayBuffer(kemCiphertext))
  );
  const info = concatBytes(HYBRID_HKDF_INFO_PREFIX, ctHash);
  return hkdfDeriveAesKey(ikm, salt, info);
}

/**
 * Create an access grant: encrypt a document's symmetric key so that
 * only the recipient can decrypt it.
 *
 * - For v2 recipients (X25519+ML-KEM-768 public key, 1216 bytes): uses hybrid
 *   X25519 ECDH + ML-KEM-768 KEM combined via HKDF-SHA-256. Works for both v2
 *   and legacy v1 senders.
 * - For legacy v1 recipients (X25519-only public key, 32 bytes): falls back to
 *   legacy v1 X25519 ECDH for backward compatibility.
 */
export async function createAccessGrant(
  docKeyBase64url: string,
  senderEncryptionPrivateKey: string,
  recipientEncryptionPublicKey: string
): Promise<AccessGrant> {
  const senderKey = extractClassicalPrivateKeyBytes(senderEncryptionPrivateKey);
  const recipientPub = parseEncryptionPublicKey(recipientEncryptionPublicKey);

  const salt = crypto.getRandomValues(new Uint8Array(32));
  const x25519Shared = await deriveX25519SharedBits(
    senderKey.classicalPkcs8,
    recipientPub.x25519PublicKey
  );

  let wrappingKey: CryptoKey;
  let kemCiphertext: string | undefined;
  let grantAlgorithm: AlgorithmSuite;

  if (recipientPub.mlKemPublicKey) {
    // v2 hybrid post-quantum grant (X25519 + ML-KEM-768)
    const { cipherText, sharedSecret: mlKemShared } = ml_kem768.encapsulate(
      recipientPub.mlKemPublicKey
    );
    wrappingKey = await deriveHybridWrappingKey(
      x25519Shared,
      mlKemShared,
      cipherText,
      salt
    );
    kemCiphertext = base64urlEncode(cipherText);
    grantAlgorithm = senderKey.isHybrid
      ? ALGORITHMS
      : {
          signing: LEGACY_V1_ALGORITHMS.signing,
          keyExchange: ALGORITHMS.keyExchange,
          symmetric: ALGORITHMS.symmetric,
        };
  } else {
    // Legacy v1 fallback for X25519-only recipients
    wrappingKey = await hkdfDeriveAesKey(x25519Shared, salt, LEGACY_HKDF_INFO);
    grantAlgorithm = LEGACY_V1_ALGORITHMS;
  }

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const docKeyBytes = base64urlDecode(docKeyBase64url);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      wrappingKey,
      toArrayBuffer(docKeyBytes)
    )
  );

  return {
    encryptedSymmetricKey: base64urlEncode(encrypted),
    iv: base64urlEncode(iv),
    salt: base64urlEncode(salt),
    ...(kemCiphertext !== undefined ? { kemCiphertext } : {}),
    algorithm: grantAlgorithm,
  };
}

/**
 * Decrypt an access grant to recover the document's symmetric key.
 *
 * Automatically handles both v2 hybrid (X25519+ML-KEM-768) and legacy v1 (X25519) grants.
 */
export async function decryptAccessGrant(
  grant: AccessGrant,
  recipientEncryptionPrivateKey: string,
  senderEncryptionPublicKey: string
): Promise<string> {
  const recipientKey = extractClassicalPrivateKeyBytes(
    recipientEncryptionPrivateKey
  );
  const senderPub = parseEncryptionPublicKey(senderEncryptionPublicKey);
  const salt = base64urlDecode(grant.salt);

  const x25519Shared = await deriveX25519SharedBits(
    recipientKey.classicalPkcs8,
    senderPub.x25519PublicKey
  );

  const isHybridGrant =
    grant.algorithm?.keyExchange === ALGORITHMS.keyExchange ||
    grant.kemCiphertext !== undefined;

  let wrappingKey: CryptoKey;

  if (isHybridGrant) {
    if (!grant.kemCiphertext) {
      throw new Error(
        "Hybrid X25519+ML-KEM-768 access grant is missing kemCiphertext"
      );
    }
    if (!recipientKey.isHybrid || !recipientKey.parsedHybrid) {
      throw new Error(
        "Cannot decrypt hybrid X25519+ML-KEM-768 access grant with a legacy v1 X25519 private key"
      );
    }
    const kemCtBytes = base64urlDecode(grant.kemCiphertext);
    if (kemCtBytes.length !== ML_KEM_768_CIPHERTEXT_BYTES) {
      throw new Error(
        `Invalid ML-KEM-768 ciphertext length: ${kemCtBytes.length}`
      );
    }
    const { secretKey: mlKemSk } = resolveMlKemKeyPair(
      recipientEncryptionPrivateKey,
      recipientKey.parsedHybrid
    );
    const mlKemShared = ml_kem768.decapsulate(kemCtBytes, mlKemSk);
    wrappingKey = await deriveHybridWrappingKey(
      x25519Shared,
      mlKemShared,
      kemCtBytes,
      salt
    );
  } else {
    // Legacy v1 X25519-only grant
    wrappingKey = await hkdfDeriveAesKey(x25519Shared, salt, LEGACY_HKDF_INFO);
  }

  const iv = base64urlDecode(grant.iv);
  const encrypted = base64urlDecode(grant.encryptedSymmetricKey);
  const docKeyBytes = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      wrappingKey,
      toArrayBuffer(encrypted)
    )
  );

  if (docKeyBytes.length === 32) return base64urlEncode(docKeyBytes);
  return new TextDecoder().decode(docKeyBytes);
}

// ─── Signing (v2 Hybrid Ed25519+ML-DSA-65 & Legacy v1 Ed25519) ───────────────

/**
 * Sign data with a signing private key.
 * - v2 hybrid key: returns base64url(ed25519Sig[64B] || mlDsa65Sig[3309B])
 * - legacy v1 key: returns base64url(ed25519Sig[64B])
 */
export async function sign(
  data: Uint8Array,
  privateKeyBase64url: string
): Promise<string> {
  const { classicalPkcs8, isHybrid, parsedHybrid } =
    extractClassicalPrivateKeyBytes(privateKeyBase64url);

  const edPrivateKey = await crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(classicalPkcs8),
    "Ed25519",
    false,
    ["sign"]
  );

  const edSig = new Uint8Array(
    await crypto.subtle.sign("Ed25519", edPrivateKey, toArrayBuffer(data))
  );

  if (isHybrid && parsedHybrid) {
    const { secretKey: mlDsaSk } = resolveMlDsaKeyPair(
      privateKeyBase64url,
      parsedHybrid
    );
    const mlDsaSig = ml_dsa65.sign(data, mlDsaSk);
    return base64urlEncode(concatBytes(edSig, mlDsaSig));
  }

  // Legacy v1 Ed25519-only signature
  return base64urlEncode(edSig);
}

/**
 * Verify a signature against a public key.
 * - v2 hybrid (`Ed25519+ML-DSA-65`, 1984B pubkey, 3373B sig): BOTH Ed25519 and ML-DSA-65 must verify.
 * - legacy v1 (`Ed25519`, 32B pubkey, 64B sig): Ed25519 must verify.
 *
 * Passing `algorithm` pins the expected suite and prevents algorithm confusion.
 */
export async function verify(
  data: Uint8Array,
  signatureBase64url: string,
  publicKeyBase64url: string,
  algorithm?: SigningAlgorithm
): Promise<boolean> {
  try {
    const pubBytes = base64urlDecode(publicKeyBase64url);
    const sigBytes = base64urlDecode(signatureBase64url);

    const expectHybrid =
      algorithm === ALGORITHMS.signing ||
      (algorithm === undefined &&
        pubBytes.length === HYBRID_SIGNING_PUBLIC_KEY_BYTES);

    if (expectHybrid) {
      if (
        pubBytes.length !== HYBRID_SIGNING_PUBLIC_KEY_BYTES ||
        sigBytes.length !== HYBRID_SIGNING_SIGNATURE_BYTES
      ) {
        return false;
      }

      const edPubBytes = pubBytes.subarray(0, ED25519_PUBLIC_KEY_BYTES);
      const mlDsaPubBytes = pubBytes.subarray(ED25519_PUBLIC_KEY_BYTES);
      const edSigBytes = sigBytes.subarray(0, ED25519_SIGNATURE_BYTES);
      const mlDsaSigBytes = sigBytes.subarray(ED25519_SIGNATURE_BYTES);

      const edPubKey = await crypto.subtle.importKey(
        "raw",
        toArrayBuffer(edPubBytes),
        "Ed25519",
        false,
        ["verify"]
      );

      const edValid = await crypto.subtle.verify(
        "Ed25519",
        edPubKey,
        toArrayBuffer(edSigBytes),
        toArrayBuffer(data)
      );
      if (!edValid) return false;

      return ml_dsa65.verify(mlDsaSigBytes, data, mlDsaPubBytes);
    }

    // Legacy v1 Ed25519-only verification
    if (
      pubBytes.length !== ED25519_PUBLIC_KEY_BYTES ||
      sigBytes.length !== ED25519_SIGNATURE_BYTES
    ) {
      return false;
    }

    const edPubKey = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(pubBytes),
      "Ed25519",
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      "Ed25519",
      edPubKey,
      toArrayBuffer(sigBytes),
      toArrayBuffer(data)
    );
  } catch {
    return false;
  }
}

// ─── Request Signing (for API auth) ──────────────────────────────────────────

/**
 * Sign an API request. Creates a signature over:
 * `${method}\n${path}\n${timestamp}\n${bodyHash}`
 *
 * The body hash is SHA-256 of the body (or empty string if no body).
 */
export async function signRequest(
  method: string,
  path: string,
  timestamp: number,
  body: string | undefined,
  signingPrivateKey: string
): Promise<string> {
  const bodyBytes = body ? new TextEncoder().encode(body) : new Uint8Array(0);
  const bodyHash = base64urlEncode(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", toArrayBuffer(bodyBytes))
    )
  );

  const message = `${method}\n${path}\n${timestamp}\n${bodyHash}`;
  return sign(new TextEncoder().encode(message), signingPrivateKey);
}

/**
 * Verify an API request signature.
 */
export async function verifyRequest(
  method: string,
  path: string,
  timestamp: number,
  body: string | undefined,
  signature: string,
  signingPublicKey: string,
  algorithm?: SigningAlgorithm
): Promise<boolean> {
  // Reject requests older than 5 minutes
  const now = Date.now();
  if (Math.abs(now - timestamp) > 5 * 60 * 1000) return false;

  const bodyBytes = body ? new TextEncoder().encode(body) : new Uint8Array(0);
  const bodyHash = base64urlEncode(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", toArrayBuffer(bodyBytes))
    )
  );

  const message = `${method}\n${path}\n${timestamp}\n${bodyHash}`;
  return verify(
    new TextEncoder().encode(message),
    signature,
    signingPublicKey,
    algorithm
  );
}

// ─── Key Export/Import ───────────────────────────────────────────────────────

async function deriveClassicalPublicKeyFromPkcs8(
  pkcs8Bytes: Uint8Array,
  algorithm: "Ed25519" | "X25519"
): Promise<Uint8Array> {
  const keyUsages: KeyUsage[] =
    algorithm === "Ed25519" ? ["sign"] : ["deriveBits"];
  const publicUsages: KeyUsage[] = algorithm === "Ed25519" ? ["verify"] : [];

  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(pkcs8Bytes),
    algorithm,
    true,
    keyUsages
  );
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const publicJwk = { ...jwk, d: undefined, key_ops: publicUsages };
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    publicJwk,
    algorithm,
    true,
    publicUsages
  );
  return new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
}

/**
 * Export an identity's private keys for backup/transfer.
 * Returns a compact base64url string suitable for QR codes or URL fragments.
 */
export function exportIdentity(keyPair: IdentityKeyPair): string {
  const exported: ExportedIdentity = {
    signing: { privateKey: keyPair.signing.privateKey },
    encryption: { privateKey: keyPair.encryption.privateKey },
    algorithm: keyPair.algorithm,
  };
  return base64urlEncode(new TextEncoder().encode(JSON.stringify(exported)));
}

/**
 * Import an identity from an exported string (supports both v2 hybrid and legacy v1).
 * Re-derives the public keys from the private keys.
 */
export async function importIdentity(
  exportedBase64url: string
): Promise<IdentityKeyPair> {
  const json = new TextDecoder().decode(base64urlDecode(exportedBase64url));
  const exported: ExportedIdentity = JSON.parse(json);

  const signingKey = extractClassicalPrivateKeyBytes(
    exported.signing.privateKey
  );
  const encryptionKey = extractClassicalPrivateKeyBytes(
    exported.encryption.privateKey
  );

  const [edPublicRaw, xPublicRaw] = await Promise.all([
    deriveClassicalPublicKeyFromPkcs8(signingKey.classicalPkcs8, "Ed25519"),
    deriveClassicalPublicKeyFromPkcs8(encryptionKey.classicalPkcs8, "X25519"),
  ]);

  let signingPublicBytes: Uint8Array;
  let signingAlg: SigningAlgorithm;
  if (signingKey.isHybrid && signingKey.parsedHybrid) {
    const { publicKey: mlDsaPub } = resolveMlDsaKeyPair(
      exported.signing.privateKey,
      signingKey.parsedHybrid
    );
    signingPublicBytes = concatBytes(edPublicRaw, mlDsaPub);
    signingAlg = ALGORITHMS.signing;
  } else {
    signingPublicBytes = edPublicRaw;
    signingAlg = LEGACY_V1_ALGORITHMS.signing;
  }

  let encryptionPublicBytes: Uint8Array;
  let keyExchangeAlg: KeyExchangeAlgorithm;
  if (encryptionKey.isHybrid && encryptionKey.parsedHybrid) {
    const { publicKey: mlKemPub } = resolveMlKemKeyPair(
      exported.encryption.privateKey,
      encryptionKey.parsedHybrid
    );
    encryptionPublicBytes = concatBytes(xPublicRaw, mlKemPub);
    keyExchangeAlg = ALGORITHMS.keyExchange;
  } else {
    encryptionPublicBytes = xPublicRaw;
    keyExchangeAlg = LEGACY_V1_ALGORITHMS.keyExchange;
  }

  return {
    signing: {
      publicKey: base64urlEncode(signingPublicBytes),
      privateKey: exported.signing.privateKey,
    },
    encryption: {
      publicKey: base64urlEncode(encryptionPublicBytes),
      privateKey: exported.encryption.privateKey,
    },
    algorithm: {
      signing: signingAlg,
      keyExchange: keyExchangeAlg,
      symmetric: ALGORITHMS.symmetric,
    },
  };
}
