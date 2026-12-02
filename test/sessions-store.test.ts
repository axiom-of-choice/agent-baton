import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryStore, PreconditionFailed, readCredentials, s3Store } from "../src/sessions/store.js";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe("memoryStore", () => {
  it("round-trips and returns null for a missing key", async () => {
    const s = memoryStore();
    expect(await s.get("a")).toBeNull();
    const etag = await s.put("a", enc("x"), {});
    const got = await s.get("a");
    expect(dec(got!.data)).toBe("x");
    expect(got!.etag).toBe(etag);
  });

  it("ifNoneMatch * allows a new key and rejects an existing one", async () => {
    const s = memoryStore();
    await s.put("a", enc("1"), { ifNoneMatch: "*" });
    await expect(s.put("a", enc("2"), { ifNoneMatch: "*" })).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
  });

  it("ifMatch with the current etag succeeds, with an old one fails", async () => {
    const s = memoryStore();
    const e1 = await s.put("a", enc("1"), {});
    const e2 = await s.put("a", enc("2"), { ifMatch: e1 });
    expect(e2).not.toBe(e1);
    await expect(s.put("a", enc("3"), { ifMatch: e1 })).rejects.toBeInstanceOf(PreconditionFailed);
    expect(dec((await s.get("a"))!.data)).toBe("2");
  });

  it("ifMatch on a missing key fails", async () => {
    await expect(memoryStore().put("a", enc("1"), { ifMatch: '"x"' })).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
  });

  it("lists by prefix, sorted", async () => {
    const s = memoryStore();
    await s.put("o/b", enc("1"), {});
    await s.put("o/a", enc("2"), {});
    await s.put("x/c", enc("3"), {});
    expect((await s.list("o/")).map((o) => o.name)).toEqual(["o/a", "o/b"]);
  });

  it("does not alias stored bytes", async () => {
    const s = memoryStore();
    const d = enc("abc");
    await s.put("a", d, {});
    d[0] = 0;
    expect(dec((await s.get("a"))!.data)).toBe("abc");
  });
});

type Call = { url: string; method: string; headers: Headers; body: string };

function fake(responses: Response[]) {
  const calls: Call[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    calls.push({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: await req.text(),
    });
    const r = responses.shift();
    if (!r) throw new Error("no canned response left");
    return r;
  }) as typeof fetch;
  return { f, calls };
}

const mk = (f: typeof fetch) =>
  s3Store({
    endpoint: "http://127.0.0.1:9000/",
    bucket: "bkt",
    region: "us-east-1",
    accessKeyId: "AKID",
    secretAccessKey: "SECRET",
    fetch: f,
  });

describe("s3Store", () => {
  it("get returns data and etag, with a signed path-style request", async () => {
    const { f, calls } = fake([new Response("hello", { status: 200, headers: { ETag: '"e1"' } })]);
    const got = await mk(f).get("o/abc");
    expect(dec(got!.data)).toBe("hello");
    expect(got!.etag).toBe('"e1"');
    expect(calls[0]!.url).toBe("http://127.0.0.1:9000/bkt/o/abc");
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\//);
  });

  it("get returns null on 404 and throws on other errors", async () => {
    expect(await mk(fake([new Response("", { status: 404 })]).f).get("k")).toBeNull();
    await expect(mk(fake([new Response("boom", { status: 500 })]).f).get("k")).rejects.toThrow(
      /500/,
    );
  });

  it("put sends If-None-Match and returns the new etag", async () => {
    const { f, calls } = fake([new Response("", { status: 200, headers: { ETag: '"n1"' } })]);
    const etag = await mk(f).put("k", enc("body"), { ifNoneMatch: "*" });
    expect(etag).toBe('"n1"');
    const c = calls[0]!;
    expect(c.method).toBe("PUT");
    expect(c.body).toBe("body");
    expect(c.headers.get("if-none-match")).toBe("*");
    expect(c.headers.get("if-match")).toBeNull();
    expect(c.headers.get("authorization")).toContain("Signature=");
  });

  it("put sends If-Match", async () => {
    const { f, calls } = fake([new Response("", { status: 200, headers: { ETag: '"n2"' } })]);
    await mk(f).put("k", enc("b"), { ifMatch: '"old"' });
    expect(calls[0]!.headers.get("if-match")).toBe('"old"');
    expect(calls[0]!.headers.get("if-none-match")).toBeNull();
  });

  it("put maps 412 to PreconditionFailed", async () => {
    const s = mk(fake([new Response("<Error/>", { status: 412 })]).f);
    await expect(s.put("k", enc("b"), { ifNoneMatch: "*" })).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
  });

  it("put with ifMatch maps 404 to PreconditionFailed; without it 404 is a plain error", async () => {
    const a = mk(fake([new Response("", { status: 404 })]).f);
    await expect(a.put("k", enc("b"), { ifMatch: '"e"' })).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
    const b = mk(fake([new Response("", { status: 404 })]).f);
    const err = await b.put("k", enc("b"), {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PreconditionFailed);
  });

  it("list follows continuation tokens and decodes XML", async () => {
    const page1 = `<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated>
      <Contents><Key>o/a&amp;b</Key><ETag>&quot;e1&quot;</ETag><Size>1</Size></Contents>
      <NextContinuationToken>tok/1=</NextContinuationToken></ListBucketResult>`;
    const page2 = `<ListBucketResult><IsTruncated>false</IsTruncated>
      <Contents><Key>o/c</Key><ETag>"e2"</ETag></Contents></ListBucketResult>`;
    const { f, calls } = fake([
      new Response(page1, { status: 200 }),
      new Response(page2, { status: 200 }),
    ]);
    const objs = await mk(f).list("o/");
    expect(objs).toEqual([
      { name: "o/a&b", etag: '"e1"' },
      { name: "o/c", etag: '"e2"' },
    ]);
    const u1 = new URL(calls[0]!.url);
    expect(u1.pathname).toBe("/bkt");
    expect(u1.searchParams.get("list-type")).toBe("2");
    expect(u1.searchParams.get("prefix")).toBe("o/");
    expect(u1.searchParams.has("continuation-token")).toBe(false);
    expect(new URL(calls[1]!.url).searchParams.get("continuation-token")).toBe("tok/1=");
  });

  it("list returns [] for an empty bucket", async () => {
    const xml = "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>";
    expect(await mk(fake([new Response(xml, { status: 200 })]).f).list("")).toEqual([]);
  });
});

describe("readCredentials", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "laneswap-cred-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (mode: number, text: string) => {
    const f = path.join(dir, "creds");
    writeFileSync(f, text);
    chmodSync(f, mode);
    return f;
  };

  it("reads both keys with mode 600", () => {
    const f = write(0o600, "R2_ACCESS_KEY_ID=abc\nR2_SECRET_ACCESS_KEY=def=\n");
    expect(readCredentials(f)).toEqual({ accessKeyId: "abc", secretAccessKey: "def=" });
  });

  it("rejects mode 644", () => {
    const f = write(0o644, "R2_ACCESS_KEY_ID=abc\nR2_SECRET_ACCESS_KEY=def\n");
    expect(() => readCredentials(f)).toThrow(/600/);
  });

  it("rejects a file missing a key", () => {
    const f = write(0o600, "R2_ACCESS_KEY_ID=abc\n");
    expect(() => readCredentials(f)).toThrow(/R2_SECRET_ACCESS_KEY/);
  });
});
