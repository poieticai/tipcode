import { createHash, createPublicKey, verify } from "node:crypto";

/**
 * Checks a minisign signature as `tauri signer sign` writes it, so the CLI and the desktop app trust the same
 * release key. Both the public key and the signature are given the way Tauri stores them: base64 of the whole
 * minisign file (an "untrusted comment" line, then the payload).
 *
 *   public key payload: "Ed" | key id (8 bytes) | Ed25519 public key (32 bytes)
 *   signature file:     untrusted comment / "ED"|"Ed" | key id | signature (64) / trusted comment / global signature (64)
 *
 * "ED" signs the BLAKE2b-512 hash of the file (what Tauri uses), "Ed" signs the file itself. The global signature
 * covers the signature and the trusted comment, so the comment (which carries the release version) is authentic.
 */

export class SignatureError extends Error {}

export interface PublicKey {
  keyId: Buffer;
  key: ReturnType<typeof createPublicKey>;
}

/** Decodes base64 of a minisign file and returns its non-comment lines' text. */
function minisignLines(b64: string, what: string): string[] {
  const text = Buffer.from(b64.trim(), "base64").toString("utf8");
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (!lines[0]?.startsWith("untrusted comment:")) throw new SignatureError(`the ${what} is not in minisign format`);
  return lines;
}

export function parsePublicKey(b64: string): PublicKey {
  const lines = minisignLines(b64, "public key");
  const raw = Buffer.from(lines[1] ?? "", "base64");
  if (raw.length !== 42 || raw.subarray(0, 2).toString("latin1") !== "Ed") throw new SignatureError("the public key is not an Ed25519 minisign key");
  const x = raw.subarray(10, 42).toString("base64url");
  return { keyId: raw.subarray(2, 10), key: createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" }) };
}

/** Verifies `data` against the signature and returns the signature's trusted comment. Throws SignatureError. */
export function verifySignature(data: Buffer, signatureB64: string, publicKeyB64: string): string {
  const pub = parsePublicKey(publicKeyB64);
  const lines = minisignLines(signatureB64, "signature");
  const sig = Buffer.from(lines[1] ?? "", "base64");
  const trustedLine = lines[2] ?? "";
  const globalSig = Buffer.from(lines[3] ?? "", "base64");
  if (sig.length !== 74) throw new SignatureError("the signature is malformed");
  if (!trustedLine.startsWith("trusted comment: ")) throw new SignatureError("the signature has no trusted comment");
  if (globalSig.length !== 64) throw new SignatureError("the signature's global signature is malformed");
  const alg = sig.subarray(0, 2).toString("latin1");
  if (alg !== "ED" && alg !== "Ed") throw new SignatureError("unknown signature algorithm");
  if (!sig.subarray(2, 10).equals(pub.keyId)) throw new SignatureError("the file was signed with a different key");
  const signature = sig.subarray(10);
  const message = alg === "ED" ? createHash("blake2b512").update(data).digest() : data;
  if (!verify(null, message, pub.key, signature)) throw new SignatureError("the signature does not match the file");
  const trusted = trustedLine.slice("trusted comment: ".length);
  if (!verify(null, Buffer.concat([signature, Buffer.from(trusted, "utf8")]), pub.key, globalSig)) throw new SignatureError("the trusted comment was changed");
  return trusted;
}

/** The `version:` field Tauri writes into the trusted comment (`timestamp:...\tfile:...\tversion:1.2.3`). */
export function signedVersion(trustedComment: string): string | undefined {
  for (const field of trustedComment.split("\t")) if (field.startsWith("version:")) return field.slice("version:".length);
  return undefined;
}
