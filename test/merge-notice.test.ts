import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Prompts, resume } from "../src/commands/resume.js";
import { runSessions } from "../src/commands/sessions.js";
import { type HookIo, handoffRead } from "../src/handoff/hooks.js";
import { renderMerged } from "../src/handoff/render.js";
import { decrypt, generateKey, objectName } from "../src/sessions/crypto.js";
import { type Action, type Merged, readDeviceCache, syncRoots } from "../src/sessions/engine.js";
import type { Listed } from "../src/sessions/list.js";
import { memoryStore, type Store } from "../src/sessions/store.js";
import { fakeRunner } from "../src/shim/runner.js";

let tmp: string;
let key: string;
beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "laneswap-merge-notice-")));
  key = await generateKey();
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const PROJ = "-Users-x-proj";
const SID = "11111111-aaaa-4aaa-8aaa-111111111111";
const REL = `.claude/${PROJ}/${SID}.jsonl`;
const MERGE_AT = "2026-11-23T15:41:56.123Z";

const put = (p: string, s: string) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, s);
};

type Mac = { name: string; dir: string; state: string };
function mac(name: string): Mac {
  const dir = path.join(tmp, name, ".claude", "projects");
  mkdirSync(path.join(dir, PROJ), { recursive: true });
  return { name, dir, state: path.join(tmp, name, "state", "sessions-state.json") };
}
const jsonl = (m: Mac) => path.join(m.dir, PROJ, `${SID}.jsonl`);
const sync = (m: Mac, store: Store, nowIso = MERGE_AT, dryRun = false): Promise<Action[]> =>
  syncRoots({ roots: [{ profile: ".claude", dir: m.dir }], store, key, device: m.name, stateFile: m.state, dryRun, nowIso });
const cacheOf = (m: Mac) => readDeviceCache(path.dirname(m.state));

async function manifestEntry(store: Store): Promise<{ merged?: Merged }> {
  const got = await store.get(objectName(key, "_manifest"));
  return JSON.parse(new TextDecoder().decode(await decrypt(key, got!.data)))[REL];
}

const fx = (n: string): string => readFileSync(new URL(`./fixtures/transcripts/${n}`, import.meta.url), "utf8");

/** A has uploaded one version of a session; B holds another that diverges from it, so B's sync merges. */
async function diverge(store: Store): Promise<{ A: Mac; B: Mac }> {
  const A = mac("A");
  const B = mac("B");
  put(jsonl(A), fx("diverged-a.jsonl"));
  put(jsonl(B), fx("diverged-b.jsonl"));
  await sync(A, store);
  return { A, B };
}

describe("merged entry in the manifest", () => {
  it("records the time, branch count and merging Mac when reconcile uploads the merge", async () => {
    const store = memoryStore();
    const { B } = await diverge(store);
    expect((await sync(B, store)).some((x) => x.kind === "merged")).toBe(true);
    expect((await manifestEntry(store)).merged).toEqual({ at: MERGE_AT, branches: 2, device: "B" });
    expect(cacheOf(B).get(REL)?.merged).toEqual({ at: MERGE_AT, branches: 2, device: "B" });
  });

  it("is not recorded by a dry run", async () => {
    const store = memoryStore();
    const { B } = await diverge(store);
    await sync(B, store, MERGE_AT, true);
    expect((await manifestEntry(store)).merged).toBeUndefined();
  });

  it("is kept when the other Mac re-reads the merge, and by a later upload and download", async () => {
    const store = memoryStore();
    const { A, B } = await diverge(store);
    await sync(B, store);
    await sync(A, store, "2026-11-23T16:00:00.000Z");
    expect((await manifestEntry(store)).merged).toEqual({ at: MERGE_AT, branches: 2, device: "B" });
    put(jsonl(A), `${readFileSync(jsonl(A), "utf8")}later\n`);
    expect((await sync(A, store, "2026-11-24T10:00:00.000Z")).map((x) => x.kind)).toEqual(["upload"]);
    expect((await manifestEntry(store)).merged).toEqual({ at: MERGE_AT, branches: 2, device: "B" });
    await sync(B, store, "2026-11-24T11:00:00.000Z");
    expect(cacheOf(B).get(REL)?.merged).toEqual({ at: MERGE_AT, branches: 2, device: "B" });
  });

  it("reaches the cache of a Mac that only downloads the merged file", async () => {
    const store = memoryStore();
    const { B } = await diverge(store);
    await sync(B, store);
    const C = mac("C");
    expect(cacheOf(C).get(REL)).toBeUndefined();
    expect((await sync(C, store)).map((x) => x.kind)).toEqual(["download"]);
    expect(cacheOf(C).get(REL)?.merged).toEqual({ at: MERGE_AT, branches: 2, device: "B" });
  });
});

describe("renderMerged", () => {
  it("says when, who, how many branches and how to switch", () => {
    const m = { at: MERGE_AT, branches: 3, device: "mac-b" };
    const d = new Date(MERGE_AT);
    const p = (n: number) => String(n).padStart(2, "0");
    const local = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    expect(renderMerged(m, SID)).toBe(
      `laneswap: this session was merged on ${local} because it diverged between Macs (mac-b merged it). It has 3 branches and Claude continues the most recent one. To continue another: laneswap sessions switch ${SID}`,
    );
  });
});

describe("SessionStart hook", () => {
  let home: string, state: string;
  let out: string, err: string;
  const MERGED = { at: MERGE_AT, branches: 2, device: "mac-b" };

  beforeEach(() => {
    home = path.join(tmp, "home");
    state = path.join(home, "state");
    put(path.join(home, "config.yaml"), `source: ${home}\nlanesDir: lanes\nstateDir: ${state}\n`);
    put(path.join(state, "lanes.json"), "[]");
    put(path.join(state, "session-devices.json"), JSON.stringify({ [REL]: { device: "mac-a", lastDevice: "mac-b", merged: MERGED } }));
    out = "";
    err = "";
  });

  const io = (source: string, sessionId = SID): HookIo => ({
    stdin: async () => JSON.stringify({ session_id: sessionId, cwd: home, source }),
    stdout: (t) => (out += t),
    stderr: (t) => (err += t),
    env: {},
    home,
    now: () => new Date("2026-11-24T00:00:00Z"),
    configPath: path.join(home, "config.yaml"),
    makeRunner: () => fakeRunner({}),
  });

  it("says it once on resume and saves the mark", async () => {
    await handoffRead(io("resume"));
    expect(out).toBe(`${renderMerged(MERGED, SID)}\n`);
    expect(JSON.parse(readFileSync(path.join(state, "merge-notices.json"), "utf8"))).toEqual({ [SID]: MERGE_AT });
    out = "";
    await handoffRead(io("resume"));
    expect(out).toBe("");
    expect(err).toBe("");
  });

  it("says nothing on startup and does not use up the mark", async () => {
    await handoffRead(io("startup"));
    expect(out).toBe("");
    await handoffRead(io("resume"));
    expect(out).toBe(`${renderMerged(MERGED, SID)}\n`);
  });

  it("says it again when the session is merged again", async () => {
    await handoffRead(io("resume"));
    const again = { ...MERGED, at: "2026-11-25T09:00:00.000Z" };
    put(path.join(state, "session-devices.json"), JSON.stringify({ [REL]: { merged: again } }));
    out = "";
    await handoffRead(io("resume"));
    expect(out).toBe(`${renderMerged(again, SID)}\n`);
  });

  it("says nothing for a session that was not merged", async () => {
    await handoffRead(io("resume", "22222222-bbbb-4bbb-8bbb-222222222222"));
    expect(out).toBe("");
  });

  it("does not fail the session on a broken marks file", async () => {
    put(path.join(state, "merge-notices.json"), "{nope");
    await handoffRead(io("resume"));
    expect(out).toBe(`${renderMerged(MERGED, SID)}\n`);
  });
});

describe("list and resume", () => {
  let home: string, state: string;
  const MERGED = { at: MERGE_AT, branches: 2, device: "mac-b" };

  // The session lives in ~/.claude/projects, which `bravo` links to, so it is a synced file.
  beforeEach(() => {
    home = path.join(tmp, "home");
    state = path.join(home, "state");
    const bravo = path.join(home, "ids", "bravo");
    const real = path.join(home, ".claude", "projects");
    put(path.join(bravo, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u-bravo" } }));
    mkdirSync(real, { recursive: true });
    symlinkSync(real, path.join(bravo, "projects"));
    const proj = path.join(home, "proj");
    mkdirSync(proj, { recursive: true });
    const rows = [
      { type: "session-owner", accountUuid: "u-bravo" },
      { type: "user", timestamp: "2026-11-23T09:00:00.000Z", cwd: proj, message: { content: "work" } },
    ];
    put(path.join(real, PROJ, `${SID}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n"));
    put(path.join(home, "config.yaml"), `source: ${home}\nlanesDir: lanes\nstateDir: ${state}\n`);
    put(path.join(state, "lanes.json"), "[]");
    put(path.join(state, "session-devices.json"), JSON.stringify({ [REL]: { device: "mac-a", lastDevice: "mac-b", merged: MERGED } }));
  });

  const makeRunner = () =>
    fakeRunner({
      "identity list --json": { code: 0, stdout: JSON.stringify([{ name: "bravo", directory: path.join(home, "ids", "bravo") }]), stderr: "" },
    });
  const listReq = (json = false) =>
    runSessions({
      sub: "list",
      home,
      env: { LANESWAP_DEVICE: "mac-a", LANESWAP_CONFIG: path.join(home, "config.yaml") },
      configPath: path.join(home, "config.yaml"),
      makeRunner,
      json,
      now: () => new Date("2026-11-24T00:00:00Z"),
    });

  it("list marks the row", async () => {
    expect((await listReq()).lines[0]).toMatch(/ MERGED /);
  });

  it("list --json carries the merged object", async () => {
    expect(JSON.parse((await listReq(true)).lines[0]!)[0].merged).toEqual(MERGED);
  });

  it("list has no mark without merged", async () => {
    put(path.join(state, "session-devices.json"), JSON.stringify({ [REL]: { device: "mac-a" } }));
    expect((await listReq()).lines[0]).not.toContain("MERGED");
  });

  it("resume prints the notice before launching, every time", async () => {
    const fakeSpawn = () =>
      vi.fn(() => {
        const child = new EventEmitter();
        setImmediate(() => child.emit("close", 0, null));
        return child as never;
      });
    const prompts: Prompts = {
      pickSession: async (items: { value: Listed }[]) => items[0]!.value,
      pickAccount: async () => "bravo",
      askFolder: async () => home,
      confirmResume: async () => true,
      backgroundAction: async () => "stop",
    };
    for (let i = 0; i < 2; i++) {
      const written: string[] = [];
      const stderr = { write: (s: string) => (written.push(s), true) } as unknown as NodeJS.WriteStream;
      await resume(
        {
          cwd: path.join(home, "proj"),
          home,
          env: { LANESWAP_CONFIG: path.join(home, "config.yaml") },
          makeRunner,
          spawn: fakeSpawn() as never,
          isTTY: true,
          prompts,
        },
        stderr,
      );
      const text = written.join("");
      expect(text).toContain(renderMerged(MERGED, SID));
      expect(text.indexOf("laneswap: this session was merged")).toBeLessThan(text.indexOf("transcript:"));
    }
  });
});
