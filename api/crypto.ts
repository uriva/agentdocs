// Re-export crypto functions for the Deno API.
// Mirrors @agentdocs/crypto signing/verification with v2 hybrid post-quantum
// (Ed25519+ML-DSA-65) as the default and legacy v1 (Ed25519) backward compatibility.

import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export const ALGORITHMS = {
  signing: "Ed25519+ML-DSA-65",
  keyExchange: "X25519+ML-KEM-768",
  symmetric: "AES-GCM-256",
} as const;

export const LEGACY_V1_ALGORITHMS = {
  signing: "Ed25519",
  keyExchange: "X25519",
  symmetric: "AES-GCM-256",
} as const;

export type SigningAlgorithm =
  | typeof ALGORITHMS.signing
  | typeof LEGACY_V1_ALGORITHMS.signing;

const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
const ML_DSA_65_SECRET_KEY_BYTES = 4032;
const ML_DSA_65_SEED_BYTES = 32;
const ML_DSA_65_SIGNATURE_BYTES = 3309;

const HYBRID_SIGNING_PUBLIC_KEY_BYTES =
  ED25519_PUBLIC_KEY_BYTES + ML_DSA_65_PUBLIC_KEY_BYTES; // 1984
const HYBRID_SIGNING_SIGNATURE_BYTES =
  ED25519_SIGNATURE_BYTES + ML_DSA_65_SIGNATURE_BYTES; // 3373

const HYBRID_PRIVATE_KEY_VERSION = 0x02;
const HYBRID_PQ_FORMAT_SEED = 0x01;
const HYBRID_PQ_FORMAT_EXPANDED = 0x02;

export function base64urlEncode(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    parts.push(String.fromCharCode.apply(null, Array.from(chunk)));
  }
  return btoa(parts.join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
}

export function base64urlDecode(str: string): Uint8Array {
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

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

/**
 * Determine the expected signing algorithm from an identity's stored
 * algorithmSuite string (if present), falling back to key length detection.
 */
export function parseSigningAlgorithm(
  algorithmSuite?: string | null,
): SigningAlgorithm | undefined {
  if (!algorithmSuite) return undefined;
  try {
    const parsed = JSON.parse(algorithmSuite);
    if (parsed && typeof parsed === "object") {
      if (parsed.signing === ALGORITHMS.signing) return ALGORITHMS.signing;
      if (parsed.signing === LEGACY_V1_ALGORITHMS.signing) {
        return LEGACY_V1_ALGORITHMS.signing;
      }
    }
  } catch {
    if (algorithmSuite.includes("ML-DSA-65")) return ALGORITHMS.signing;
    if (algorithmSuite.includes("Ed25519")) return LEGACY_V1_ALGORITHMS.signing;
  }
  return undefined;
}

export async function sign(
  data: Uint8Array,
  privateKeyBase64url: string,
): Promise<string> {
  const raw = base64urlDecode(privateKeyBase64url);

  if (raw.length >= 4 && raw[0] === HYBRID_PRIVATE_KEY_VERSION) {
    const pqFormat = raw[1];
    const classicalLen = (raw[2] << 8) | raw[3];
    if (classicalLen === 0 || 4 + classicalLen >= raw.length) {
      throw new Error("Malformed hybrid v2 signing private key");
    }
    const classicalPkcs8 = raw.subarray(4, 4 + classicalLen);
    const pqBytes = raw.subarray(4 + classicalLen);

    let mlDsaSk: Uint8Array;
    if (pqFormat === HYBRID_PQ_FORMAT_SEED) {
      if (pqBytes.length !== ML_DSA_65_SEED_BYTES) {
        throw new Error("Invalid ML-DSA-65 seed length");
      }
      mlDsaSk = ml_dsa65.keygen(pqBytes).secretKey;
    } else if (pqFormat === HYBRID_PQ_FORMAT_EXPANDED) {
      if (pqBytes.length !== ML_DSA_65_SECRET_KEY_BYTES) {
        throw new Error("Invalid ML-DSA-65 secret key length");
      }
      mlDsaSk = pqBytes;
    } else {
      throw new Error(`Unsupported hybrid PQ key format: ${pqFormat}`);
    }

    const edPrivateKey = await crypto.subtle.importKey(
      "pkcs8",
      toArrayBuffer(classicalPkcs8),
      "Ed25519",
      false,
      ["sign"],
    );
    const edSig = new Uint8Array(
      await crypto.subtle.sign("Ed25519", edPrivateKey, toArrayBuffer(data)),
    );
    const mlDsaSig = ml_dsa65.sign(data, mlDsaSk);
    return base64urlEncode(concatBytes(edSig, mlDsaSig));
  }

  // Legacy v1 Ed25519-only signing
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(raw),
    "Ed25519",
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("Ed25519", privateKey, toArrayBuffer(data)),
  );
  return base64urlEncode(signature);
}

/**
 * Verify a signature (v2 hybrid Ed25519+ML-DSA-65 or legacy v1 Ed25519).
 * For v2 hybrid identities, BOTH Ed25519 and ML-DSA-65 halves must verify.
 */
export async function verify(
  data: Uint8Array,
  signatureBase64url: string,
  publicKeyBase64url: string,
  algorithm?: SigningAlgorithm,
): Promise<boolean> {
  try {
    const pubBytes = base64urlDecode(publicKeyBase64url);
    const sigBytes = base64urlDecode(signatureBase64url);

    const expectHybrid = algorithm === ALGORITHMS.signing ||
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
        ["verify"],
      );
      const edValid = await crypto.subtle.verify(
        "Ed25519",
        edPubKey,
        toArrayBuffer(edSigBytes),
        toArrayBuffer(data),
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

    const publicKey = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(pubBytes),
      "Ed25519",
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "Ed25519",
      publicKey,
      toArrayBuffer(sigBytes),
      toArrayBuffer(data),
    );
  } catch {
    return false;
  }
}

export async function verifyRequest(
  method: string,
  path: string,
  timestamp: number,
  body: string | undefined,
  signature: string,
  signingPublicKey: string,
  algorithm?: SigningAlgorithm,
): Promise<boolean> {
  const now = Date.now();
  if (Math.abs(now - timestamp) > 5 * 60 * 1000) return false;

  const bodyBytes = body ? new TextEncoder().encode(body) : new Uint8Array(0);
  const bodyHash = base64urlEncode(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", toArrayBuffer(bodyBytes)),
    ),
  );

  const message = `${method}\n${path}\n${timestamp}\n${bodyHash}`;
  return verify(
    new TextEncoder().encode(message),
    signature,
    signingPublicKey,
    algorithm,
  );
}
