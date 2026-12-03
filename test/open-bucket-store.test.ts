import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { memoryStore, openBucketStore } from "../src/sessions/store.js";

const bucket = { endpoint: "https://r2.example.test", name: "b", region: "auto", credentialsFile: "~/creds", keyFile: "~/key" };

describe("openBucketStore", () => {
  it("builds the store from the credentials file", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-obs-"));
    fs.writeFileSync(path.join(home, "creds"), "R2_ACCESS_KEY_ID=id\nR2_SECRET_ACCESS_KEY=sec\n", { mode: 0o600 });
    const seen: unknown[] = [];
    const store = memoryStore();
    const r = openBucketStore({
      bucket,
      ctx: { home, source: home },
      makeStore: (o) => {
        seen.push(o);
        return store;
      },
    });
    expect(r).toEqual({ ok: true, store });
    expect(seen).toEqual([{ endpoint: bucket.endpoint, bucket: "b", region: "auto", accessKeyId: "id", secretAccessKey: "sec" }]);
  });

  it("reports an unreadable credentials file", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-obs-"));
    const r = openBucketStore({ bucket, ctx: { home, source: home } });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/^cannot read credentials file: /);
  });
});
