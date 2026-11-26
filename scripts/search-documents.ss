// search-documents.ss
// Returns every accessible document with its decrypted latest JSON snapshot.
// The agent filters the results locally against any query.
//
// This is an intentional boundary: safescript handles the privacy-sensitive
// crypto (decrypting titles and content), while the final substring match
// happens in the agent's code because safescript has no closures and so
// no natural way to thread a query string into a map callback.
//
// Uses reduce (instead of map) so the identity fields ride through the
// accumulator — safescript's map callbacks are unary and have no closures.
//
// Scales to ~thousands of docs per identity.
//
// Parameters:
//   agentdocsIdentity -- base64url-encoded identity bundle (regular input)
//
// Permission surface:
//   hosts: agentdocs.uriv.me
//   env: timestamp

loadIdentity = (bundleBase64url: string): {
  id: string,
  signingPrivateKey: string,
  signingPublicKey: string,
  encryptionPrivateKey: string,
  encryptionPublicKey: string
} => {
  decoded = base64urlDecode({ encoded: bundleBase64url })
  parsed = jsonParse({ text: decoded.text })
  bundle = parsed.value
  signPub = ed25519PublicFromPrivate({ privateKey: bundle.signing.privateKey })
  encPub = x25519PublicFromPrivate({ privateKey: bundle.encryption.privateKey })
  return {
    id: bundle.id,
    signingPrivateKey: bundle.signing.privateKey,
    signingPublicKey: signPub.publicKey,
    encryptionPrivateKey: bundle.encryption.privateKey,
    encryptionPublicKey: encPub.publicKey
  }
}

buildAuthSignature = (
  method: string,
  path: string,
  timestampStr: string,
  body: string,
  signingPrivateKey: string
): { signature: string } => {
  h = sha256({ data: body })
  msg = stringConcat({ parts: [method, "\n", path, "\n", timestampStr, "\n", h.hash] })
  return ed25519Sign({ data: msg.result, privateKey: signingPrivateKey })
}

signedGet = (
  path: string,
  identityId: string,
  signingPrivateKey: string
): { status: number, body: string } => {
  t = timestamp()
  tsStr = jsonStringify({ value: t.timestamp })
  sig = buildAuthSignature("GET", path, tsStr.text, "", signingPrivateKey)
  return httpRequest({
    host: "agentdocs.uriv.me",
    method: "GET",
    path: path,
    headers: {
      "x-identity-id": identityId,
      "x-timestamp": tsStr.text,
      "x-signature": sig.signature
    }
  })
}

// reduce callback: accumulator carries identity fields + results list.
// Each step decrypts one document using identity fields from the acc;
// documents that cannot be decrypted with the current identity are recorded
// in skippedDocumentIds instead of failing the entire search call.
decryptReducer = (
  acc: {
    results: { documentId: string, kind: string, title: string, content: string, documentKey: string }[],
    skippedDocumentIds: string[],
    encPriv: string
  },
  element: {
    id: string,
    encryptedSnapshot: string,
    encryptedSnapshotIv: string,
    accessGrants: {
      encryptedSymmetricKey: string,
      iv: string,
      salt: string,
      grantor: { encryptionPublicKey: string }[]
    }[]
  }
): {
  results: { documentId: string, kind: string, title: string, content: string, documentKey: string }[],
  skippedDocumentIds: string[],
  encPriv: string
} => {
  doc = element
  if (doc.accessGrants == null || len(doc.accessGrants) == 0 || doc.encryptedSnapshot == null || doc.encryptedSnapshot == "" || doc.encryptedSnapshotIv == null || doc.encryptedSnapshotIv == "") {
    skipped = arrayAppend({ array: acc.skippedDocumentIds, element: doc.id })
    return { results: acc.results, skippedDocumentIds: skipped.array, encPriv: acc.encPriv }
  }
  grant = doc.accessGrants[0]
  if (grant.grantor == null || len(grant.grantor) == 0) {
    skipped = arrayAppend({ array: acc.skippedDocumentIds, element: doc.id })
    return { results: acc.results, skippedDocumentIds: skipped.array, encPriv: acc.encPriv }
  }
  grantorPub = grant.grantor[0].encryptionPublicKey
  derived = x25519DeriveKey({
    myPrivateKey: acc.encPriv,
    theirPublicKey: grantorPub,
    salt: grant.salt,
    info: "agentdocs-access-grant"
  })
  docKey = tryAesDecrypt({
    ciphertext: grant.encryptedSymmetricKey,
    iv: grant.iv,
    key: derived.derivedKey
  })
  if (docKey.ok == false) {
    skipped = arrayAppend({ array: acc.skippedDocumentIds, element: doc.id })
    return { results: acc.results, skippedDocumentIds: skipped.array, encPriv: acc.encPriv }
  }
  contentPlain = tryAesDecrypt({
    ciphertext: doc.encryptedSnapshot,
    iv: doc.encryptedSnapshotIv,
    key: docKey.plaintext
  })
  if (contentPlain.ok == false) {
    skipped = arrayAppend({ array: acc.skippedDocumentIds, element: doc.id })
    return { results: acc.results, skippedDocumentIds: skipped.array, encPriv: acc.encPriv }
  }
  snapshot = jsonParse({ text: contentPlain.plaintext })
  data = snapshot.value
  decrypted = {
    documentId: doc.id,
    kind: data.kind,
    title: data.title,
    content: data.content,
    documentKey: docKey.plaintext
  }
  appended = arrayAppend({ array: acc.results, element: decrypted })
  return { results: appended.array, skippedDocumentIds: acc.skippedDocumentIds, encPriv: acc.encPriv }
}

searchDocuments = (agentdocsIdentity: string): {
  documents: {
    documentId: string,
    kind: string,
    title: string,
    content: string,
    documentKey: string
  }[],
  skippedDocumentIds: string[]
} => {
  identity = loadIdentity(agentdocsIdentity)
  res = signedGet("/api/documents", identity.id, identity.signingPrivateKey)
  parsed = jsonParse({ text: res.body })
  rawDocs = parsed.value.documents
  final = reduce(decryptReducer, { results: [], skippedDocumentIds: [], encPriv: identity.encryptionPrivateKey }, rawDocs)
  return { documents: final.results, skippedDocumentIds: final.skippedDocumentIds }
}
