import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSessions, type SessionsRequest } from "../src/commands/sessions.js";
import { checkFormat } from "../src/sessions/format.js";
import { memoryStore, type Store } from "../src/sessions/store.js";

let home: string, cfg: string;

const put = (p: string, s: string) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, s);
};

beforeEach(async () => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "laneswap-format-")));
  cfg = path.join(home, "config.yaml");
  const state = path.join(home, "state");
  put(
    cfg,
    `source: ${home}\nlanesDir: lanes\nstateDir: ${state}\nsessions:\n  mode: bucket\n  bucket:\n    endpoint: https://x.example.com\n    name: b\n    credentialsFile: ${home}/creds\n    keyFile: ${home}/sessions.key\n`,
  );
  put(path.join(state, "lanes.json"), "[]");
  put(path.join(home, "creds"), "R2_ACCESS_KEY_ID=a\nR2_SECRET_ACCESS_KEY=s\n");
  chmodSync(path.join(home, "creds"), 0o600);
  await runSessions({ sub: "init", home, env: { LANESWAP_DEVICE: "mac-a" }, configPath: cfg });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function countingStore(): { store: Store; puts: string[] } {
  const inner = memoryStore();
  const puts: string[] = [];
  return {
    puts,
    store: {
      get: (n) => inner.get(n),
      list: (p) => inner.list(p),
      put: (n, d, c) => (puts.push(n), inner.put(n, d, c)),
    },
  };
}

async function withFormat(body: string): Promise<{ store: Store; puts: string[] }> {
  const c = countingStore();
  await c.store.put("_format", new TextEncoder().encode(body), {});
  c.puts.length = 0;
  return c;
}

const run = (sub: SessionsRequest["sub"], store: Store, extra: Partial<SessionsRequest> = {}) =>
  runSessions({
    sub,
    home,
    env: { LANESWAP_DEVICE: "mac-a" },
    configPath: cfg,
    makeStore: () => store,
    now: () => new Date("2026-11-23T15:41:56.123Z"),
    ...extra,
  });

const NEWER = "the bucket uses session format 2; this laneswap supports format 1. Upgrade laneswap on this Mac";
const UNREADABLE = "the bucket's _format object is unreadable; upgrade laneswap or check the bucket";

describe("checkFormat", () => {
  it("is ok when _format is missing", async () => {
    expect(await checkFormat(memoryStore())).toEqual({ ok: true });
  });

  it("is ok for format 1", async () => {
    const { store } = await withFormat('{"format":1}');
    expect(await checkFormat(store)).toEqual({ ok: true });
  });

  it("rejects a newer format", async () => {
    const { store } = await withFormat('{"format":2}');
    expect(await checkFormat(store)).toEqual({ ok: false, format: 2 });
  });

  it("rejects broken JSON and a non-integer format with NaN", async () => {
    for (const body of ["{nope", '{"format":"1"}', '{"format":1.5}', "{}", "null"]) {
      const { store } = await withFormat(body);
      const r = await checkFormat(store);
      expect(r.ok).toBe(false);
      expect(r.ok === false && Number.isNaN(r.format)).toBe(true);
    }
  });
});

describe("format guard in sessions commands", () => {
  it("syncs when _format is missing", async () => {
    expect((await run("sync", memoryStore())).exitCode).toBe(0);
  });

  it("syncs when _format is 1", async () => {
    const { store } = await withFormat('{"format":1}');
    expect((await run("sync", store)).exitCode).toBe(0);
  });

  it("stops sync, sync --dry-run, forget and backfill-devices on format 2 without writing", async () => {
    const { store, puts } = await withFormat('{"format":2}');
    const id = "11111111-1111-1111-1111-111111111111";
    const results = [
      await run("sync", store),
      await run("sync", store, { dryRun: true }),
      await run("forget", store, { sessionId: id, yes: true }),
      await run("backfill-devices", store, { others: "mac-b" }),
    ];
    for (const r of results) expect(r).toEqual({ lines: [NEWER], exitCode: 1 });
    expect(puts).toEqual([]);
  });

  it("stops on broken JSON with the unreadable message", async () => {
    const { store, puts } = await withFormat("{nope");
    expect(await run("sync", store)).toEqual({ lines: [UNREADABLE], exitCode: 1 });
    expect(puts).toEqual([]);
  });

  it("prints the message with --quiet", async () => {
    const { store } = await withFormat('{"format":2}');
    expect(await run("sync", store, { quiet: true })).toEqual({ lines: [NEWER], exitCode: 1 });
  });
});
