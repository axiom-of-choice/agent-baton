import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { AwsClient } from "aws4fetch";
import type { Config } from "../manifest/schema.js";
import { resolvePath } from "../paths.js";

export type Obj = { name: string; etag: string };

export class PreconditionFailed extends Error {
  constructor(message = "precondition failed") {
    super(message);
    this.name = "PreconditionFailed";
  }
}

export interface Store {
  get(name: string): Promise<{ data: Uint8Array; etag: string } | null>;
  /** Returns the new ETag; throws PreconditionFailed when a condition does not hold. */
  put(
    name: string,
    data: Uint8Array,
    cond: { ifMatch?: string; ifNoneMatch?: "*" },
  ): Promise<string>;
  list(prefix: string): Promise<Obj[]>;
}

const unquote = (etag: string): string => etag.replace(/^W\//, "").replace(/^"|"$/g, "");

function decodeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function tag(xml: string, name: string): string | undefined {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? decodeXml(m[1] ?? "") : undefined;
}

export function parseListPage(xml: string): { objs: Obj[]; next?: string } {
  const objs: Obj[] = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const body = m[1] ?? "";
    const name = tag(body, "Key");
    if (name === undefined) continue;
    objs.push({ name, etag: tag(body, "ETag") ?? "" });
  }
  const truncated = tag(xml, "IsTruncated") === "true";
  const next = truncated ? tag(xml, "NextContinuationToken") : undefined;
  return next ? { objs, next } : { objs };
}

export function s3Store(o: {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  fetch?: typeof fetch;
}): Store {
  const client = new AwsClient({
    accessKeyId: o.accessKeyId,
    secretAccessKey: o.secretAccessKey,
    service: "s3",
    region: o.region,
  });
  const doFetch = o.fetch ?? fetch;
  const base = `${o.endpoint.replace(/\/+$/, "")}/${encodeURIComponent(o.bucket)}`;
  const objectUrl = (name: string) =>
    `${base}/${name.split("/").map(encodeURIComponent).join("/")}`;
  const send = async (url: string, init: RequestInit): Promise<Response> =>
    doFetch(await client.sign(url, init));
  const fail = async (what: string, res: Response): Promise<never> => {
    const text = await res.text().catch(() => "");
    throw new Error(`${what} failed: ${res.status} ${text.slice(0, 200)}`);
  };

  return {
    async get(name) {
      const res = await send(objectUrl(name), { method: "GET" });
      if (res.status === 404) return null;
      if (!res.ok) return fail(`GET ${name}`, res);
      return {
        data: new Uint8Array(await res.arrayBuffer()),
        etag: res.headers.get("etag") ?? "",
      };
    },

    async put(name, data, cond) {
      const headers: Record<string, string> = {};
      if (cond.ifMatch !== undefined) headers["If-Match"] = cond.ifMatch;
      if (cond.ifNoneMatch !== undefined) headers["If-None-Match"] = cond.ifNoneMatch;
      const res = await send(objectUrl(name), { method: "PUT", headers, body: data });
      if (res.status === 412) throw new PreconditionFailed(`PUT ${name}: condition not met`);
      // If-Match on a missing key answers 404 on R2-compatible servers.
      if (res.status === 404 && cond.ifMatch !== undefined) {
        throw new PreconditionFailed(`PUT ${name}: key does not exist`);
      }
      if (!res.ok) return fail(`PUT ${name}`, res);
      return res.headers.get("etag") ?? "";
    },

    async list(prefix) {
      const out: Obj[] = [];
      let token: string | undefined;
      do {
        const q = new URLSearchParams({ "list-type": "2", prefix });
        if (token) q.set("continuation-token", token);
        const res = await send(`${base}?${q.toString()}`, { method: "GET" });
        if (!res.ok) return fail("LIST", res);
        const page = parseListPage(await res.text());
        out.push(...page.objs);
        token = page.next;
      } while (token);
      return out;
    },
  };
}

export function memoryStore(): Store {
  const objects = new Map<string, { data: Uint8Array; etag: string }>();
  return {
    async get(name) {
      const o = objects.get(name);
      return o ? { data: o.data.slice(), etag: o.etag } : null;
    },
    async put(name, data, cond) {
      const cur = objects.get(name);
      if (cond.ifNoneMatch === "*" && cur) throw new PreconditionFailed(`${name} exists`);
      if (cond.ifMatch !== undefined) {
        if (!cur) throw new PreconditionFailed(`${name} does not exist`);
        if (unquote(cur.etag) !== unquote(cond.ifMatch)) {
          throw new PreconditionFailed(`${name} etag differs`);
        }
      }
      const etag = `"${createHash("md5").update(data).digest("hex")}"`;
      objects.set(name, { data: data.slice(), etag });
      return etag;
    },
    async list(prefix) {
      return [...objects.entries()]
        .filter(([n]) => n.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, o]) => ({ name, etag: o.etag }));
    },
  };
}

export function readCredentials(file: string): { accessKeyId: string; secretAccessKey: string } {
  const mode = statSync(file).mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(`${file} must have permissions 600, found ${mode.toString(8)}`);
  }
  const vals: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) vals[m[1] as string] = m[2] as string;
  }
  const accessKeyId = vals["R2_ACCESS_KEY_ID"];
  const secretAccessKey = vals["R2_SECRET_ACCESS_KEY"];
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(`${file} must define R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY`);
  }
  return { accessKeyId, secretAccessKey };
}

type StoreArgs = Omit<Parameters<typeof s3Store>[0], "fetch">;

export type OpenedStore = { ok: true; store: Store } | { ok: false; error: string };

// Reads the credentials file named by the bucket config and builds the store; the key is not read here.
export function openBucketStore(o: {
  bucket: NonNullable<NonNullable<Config["sessions"]>["bucket"]>;
  ctx: { home: string; source: string };
  makeStore?: (o: StoreArgs) => Store;
}): OpenedStore {
  let creds: { accessKeyId: string; secretAccessKey: string };
  try {
    creds = readCredentials(resolvePath(o.bucket.credentialsFile, o.ctx));
  } catch (err) {
    return { ok: false, error: `cannot read credentials file: ${err instanceof Error ? err.message : String(err)}` };
  }
  const makeStore = o.makeStore ?? ((a: StoreArgs) => s3Store(a));
  return {
    ok: true,
    store: makeStore({ endpoint: o.bucket.endpoint, bucket: o.bucket.name, region: o.bucket.region, ...creds }),
  };
}
