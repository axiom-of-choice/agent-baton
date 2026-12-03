import { describe, expect, it } from "vitest";
import { decrypt, encrypt, generateKey, objectName } from "../src/sessions/crypto.js";

describe("age encryption", () => {
  it("generates an age identity", async () => {
    expect(await generateKey()).toMatch(/^AGE-SECRET-KEY-1/);
  });
  it("round-trips, including empty data", async () => {
    const key = await generateKey();
    const data = new TextEncoder().encode('{"a":1}\n{"b":2}\n');
    const enc = await encrypt(key, data);
    expect(Buffer.from(enc).includes(Buffer.from('"a":1'))).toBe(false);
    expect(Buffer.from(await decrypt(key, enc))).toEqual(Buffer.from(data));
    expect((await decrypt(key, await encrypt(key, new Uint8Array()))).length).toBe(0);
  });
  it("fails to decrypt with another key", async () => {
    const enc = await encrypt(await generateKey(), new Uint8Array([1, 2, 3]));
    await expect(decrypt(await generateKey(), enc)).rejects.toThrow();
  });
});

describe("objectName", () => {
  it("is stable, o/ + 64 hex, and hides the path", async () => {
    const key = await generateKey();
    const n = objectName(key, ".claude/-Users-x/secret-session.jsonl");
    expect(n).toBe(objectName(key, ".claude/-Users-x/secret-session.jsonl"));
    expect(n).toMatch(/^o\/[0-9a-f]{64}$/);
    expect(n).not.toContain("secret");
  });
  it("differs per path and per key", async () => {
    const k1 = await generateKey();
    const k2 = await generateKey();
    expect(objectName(k1, ".claude/a")).not.toBe(objectName(k1, ".claude/b"));
    expect(objectName(k1, ".claude/a")).not.toBe(objectName(k2, ".claude/a"));
  });
});
