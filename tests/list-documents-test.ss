import { listDocuments } from "../scripts/list-documents.ss"
import { searchDocuments } from "../scripts/search-documents.ss"

makeEncryptedDoc = (
  docId: string,
  title: string,
  content: string,
  encPriv: string,
  encPub: string
): {
  id: string,
  encryptedSnapshot: string,
  encryptedSnapshotIv: string,
  accessGrants: {
    encryptedSymmetricKey: string,
    iv: string,
    salt: string,
    grantor: { encryptionPublicKey: string }[]
  }[]
} => {
  docKey = aesGenerateKey()
  payload = jsonStringify({ value: { kind: "doc", title: title, content: content } })
  encSnap = aesEncrypt({ plaintext: payload.text, key: docKey.key })
  salt = randomBytes({ length: 16 })
  derived = x25519DeriveKey({
    myPrivateKey: encPriv,
    theirPublicKey: encPub,
    salt: salt.bytes,
    info: "agentdocs-access-grant"
  })
  encGrantKey = aesEncrypt({ plaintext: docKey.key, key: derived.derivedKey })
  return {
    id: docId,
    encryptedSnapshot: encSnap.ciphertext,
    encryptedSnapshotIv: encSnap.iv,
    accessGrants: [{
      encryptedSymmetricKey: encGrantKey.ciphertext,
      iv: encGrantKey.iv,
      salt: salt.bytes,
      grantor: [{ encryptionPublicKey: encPub }]
    }]
  }
}

mockListHttpRequest = (host: string, method: string, path: string, headers: { x_timestamp: string }): { status: number, body: string } => {
  enc1Priv = "MC4CAQAwBQYDK2VuBCIEIILBvlL3SFi4MERb5xpjGeTKJESeEmOj_T4J6xi_khbi"
  enc1Pub = "FXklyqHOTLIA4SiPPjibiravLSQ0zhVlR8Ay8Xz2h3Y"
  enc2Priv = "MC4CAQAwBQYDK2VuBCIEILrWHC8yKx7QVWz6L45MTS0icjmowicyXae4GTZNVwGs"
  enc2Pub = "Rb-o-sI9sZjAYcLHDpt3qRmVXThI2m_XCuMNxdxvpVs"
  goodDoc = makeEncryptedDoc("doc-good", "Working Doc", "Hello world", enc1Priv, enc1Pub)
  badKeyDoc = makeEncryptedDoc("doc-bad-key", "Old Doc", "Stale key", enc2Priv, enc2Pub)
  emptySnapDoc = {
    id: "doc-empty-snap",
    encryptedSnapshot: "",
    encryptedSnapshotIv: "",
    accessGrants: goodDoc.accessGrants
  }
  responseBody = jsonStringify({ value: { documents: [badKeyDoc, goodDoc, emptySnapDoc] } }).text
  return { status: 200, body: responseBody }
}

testListAndSearchSkipUndecryptableDocuments = (): { ok: boolean } => {
  raw = {
    id: "test-identity",
    signing: { privateKey: "MC4CAQAwBQYDK2VwBCIEIJyPEYbxDQxbgcxOWx7h9DjESC0xk6NdJgiJgBqtYoLF" },
    encryption: { privateKey: "MC4CAQAwBQYDK2VuBCIEIILBvlL3SFi4MERb5xpjGeTKJESeEmOj_T4J6xi_khbi" }
  }
  bundle = base64urlEncode({ text: jsonStringify({ value: raw }).text }).encoded

  listed = override(listDocuments, { httpRequest: mockListHttpRequest })({ agentdocsIdentity: bundle })
  assert({ condition: len(listed.documents) == 1, message: "Expected 1 decryptable document from listDocuments" })
  assert({ condition: listed.documents[0].documentId == "doc-good", message: "Expected doc-good" })
  assert({ condition: listed.documents[0].title == "Working Doc", message: "Expected Working Doc title" })
  assert({ condition: len(listed.skippedDocumentIds) == 2, message: "Expected 2 skipped undecryptable documents" })

  searched = override(searchDocuments, { httpRequest: mockListHttpRequest })({ agentdocsIdentity: bundle })
  assert({ condition: len(searched.documents) == 1, message: "Expected 1 decryptable document from searchDocuments" })
  assert({ condition: len(searched.skippedDocumentIds) == 2, message: "Expected 2 skipped undecryptable documents from searchDocuments" })
  return { ok: true }
}
