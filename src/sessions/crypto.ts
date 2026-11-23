import { createHash, createHmac } from "node:crypto";
import { Decrypter, Encrypter, generateIdentity, identityToRecipient } from "age-encryption";

export async function generateKey(): Promise<string> {
  return generateIdentity();
}

export async function encrypt(key: string, data: Uint8Array): Promise<Uint8Array> {
  const e = new Encrypter();
  e.addRecipient(await identityToRecipient(key));
  return e.encrypt(data);
}

export async function decrypt(key: string, data: Uint8Array): Promise<Uint8Array> {
  const d = new Decrypter();
  d.addIdentity(key);
  return d.decrypt(data);
}

/** "o/" + hex(HMAC-SHA256(sha256(key), relPath)). */
export function objectName(key: string, relPath: string): string {
  const k = createHash("sha256").update(key).digest();
  return "o/" + createHmac("sha256", k).update(relPath).digest("hex");
}
