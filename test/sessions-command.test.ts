import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSessions, sessionLines, type SessionsRequest } from "../src/commands/sessions.js";
import type { Listed } from "../src/sessions/list.js";
import { decrypt, encrypt, objectName } from "../src/sessions/crypto.js";
import { mergeTranscripts } from "../src/sessions/merge.js";
import { fakeRunner } from "../src/shim/runner.js";
import { memoryStore, type Store } from "../src/sessions/store.js";

let home: string, state: string, cfg: string;
const NOW = () => new Date("2026-11-23T15:41:56.123Z");

const put = (p: string, s: string) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, s);
};

function writeConfig(sessionsYaml: string, lanes: unknown[] = []) {
  put(cfg, `source: ${home}\nlanesDir: lanes\nstateDir: ${state}\n${sessionsYaml}`);
  put(path.join(state, "lanes.json"), JSON.stringify(lanes));
}
const BUCKET = `sessions:\n  mode: bucket\n  bucket:\n    endpoint: https://x.example.com\n    name: b\n    credentialsFile: ${"${H}"}/creds\n    keyFile: ${"${H}"}/sessions.key\n`;
const bucketYaml = () => BUCKET.replaceAll("${H}", home);

function writeCreds(mode = 0o600) {
  put(path.join(home, "creds"), "R2_ACCESS_KEY_ID=a\nR2_SECRET_ACCESS_KEY=s\n");
  chmodSync(path.join(home, "creds"), mode);
}

function run(sub: SessionsRequest["sub"], extra: Partial<SessionsRequest> = {}, store: Store = memoryStore()) {
  return runSessions({
    sub,
    home,
    env: { LANESWAP_DEVICE: "mac-a" },
    configPath: cfg,
    makeStore: () => store,
    now: NOW,
    ...extra,
  });
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "laneswap-sessions-")));
  state = path.join(home, "state");
  cfg = path.join(home, "config.yaml");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("init", () => {
  it("writes a 600 key, prints the path, and never overwrites", async () => {
    writeConfig(bucketYaml());
    const first = await run("init");
    const keyFile = path.join(home, "sessions.key");
    expect(first.exitCode).toBe(0);
    expect(first.lines).toEqual([keyFile, "copy this file to the other Mac; without it the bucket cannot be read"]);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    const before = readFileSync(keyFile, "utf8");
    expect(before.startsWith("AGE-SECRET-KEY-")).toBe(true);
    const second = await run("init");
    expect(second.exitCode).toBe(0);
    expect(readFileSync(keyFile, "utf8")).toBe(before);
  });

  it("fails without sessions.bucket", async () => {
    writeConfig("sessions:\n  mode: syncthing\n");
    const r = await run("init");
    expect(r.exitCode).toBe(1);
    expect(r.lines).toEqual(["sessions.bucket is missing in the config; set it to use bucket mode"]);
  });
});

describe("sync", () => {
  it("syncthing mode does nothing and exits 0", async () => {
    writeConfig("sessions:\n  mode: syncthing\n");
    expect(await run("sync")).toEqual({ lines: ["sessions mode is syncthing; nothing to do"], exitCode: 0 });
  });

  it("fails when the key file is missing", async () => {
    writeConfig(bucketYaml());
    writeCreds();
    const r = await run("sync");
    expect(r.exitCode).toBe(1);
    expect(r.lines).toEqual([`no key file at ${path.join(home, "sessions.key")}; run laneswap sessions init`]);
  });

  it("fails on a key file that is not 600", async () => {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
    chmodSync(path.join(home, "sessions.key"), 0o644);
    const r = await run("sync");
    expect(r.exitCode).toBe(1);
    expect(r.lines[0]).toMatch(/permissions 600/);
  });

  it("fails on missing or loose credentials", async () => {
    writeConfig(bucketYaml());
    await run("init");
    let r = await run("sync");
    expect(r.exitCode).toBe(1);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(/^cannot read credentials file/);
    writeCreds(0o644);
    r = await run("sync");
    expect(r.exitCode).toBe(1);
    expect(r.lines[0]).toMatch(/permissions 600/);
  });

  it("sync --session syncs only that session's files", async () => {
    writeConfig(bucketYaml(), [{ lane: "c", dirs: [], agents: ["claude"], accounts: [{ kind: "profile", configDir: path.join(home, ".claude") }] }]);
    writeCreds();
    await run("init");
    put(path.join(home, ".claude", "projects", "p1", "aaaa-1.jsonl"), "one\n");
    put(path.join(home, ".claude", "projects", "p1", "aaaa-1", "subagents", "x.jsonl"), "sub\n");
    put(path.join(home, ".claude", "projects", "p1", "bbbb-2.jsonl"), "two\n");
    const store = memoryStore();
    const r = await run("sync", { sessionId: "aaaa-1" }, store);
    expect(r.exitCode).toBe(0);
    expect(r.lines.filter((l) => l.startsWith("[upload]")).sort()).toEqual([
      "[upload] .claude/p1/aaaa-1.jsonl",
      "[upload] .claude/p1/aaaa-1/subagents/x.jsonl",
    ]);
    expect((await run("sync", {}, store)).lines).toContain("[upload] .claude/p1/bbbb-2.jsonl");
  });

  it("sync --session with an empty id fails", async () => {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
    expect(await run("sync", { sessionId: "" })).toEqual({ lines: ["--session needs a session id"], exitCode: 1 });
  });

  it("syncs two profiles (deduped, existing only) through the injected store", async () => {
    const gcp = path.join(home, ".claude-gcp");
    const lanes = [
      { lane: "c", dirs: [], agents: ["claude"], accounts: [
        { kind: "profile", configDir: gcp },
        { kind: "profile", configDir: path.join(home, ".claude") },
        { kind: "profile", configDir: path.join(home, ".claude-missing") },
        { kind: "subscription", identity: "x" },
      ] },
    ];
    writeConfig(bucketYaml(), lanes);
    writeCreds();
    await run("init");
    put(path.join(home, ".claude", "projects", "p1", "a.jsonl"), "one\n");
    put(path.join(gcp, "projects", "p2", "b.jsonl"), "two\n");
    // a symlinked alias of an existing root must be deduped by realpath
    symlinkSync(path.join(home, ".claude"), path.join(home, ".claude-alias"));
    lanes[0]!.accounts.push({ kind: "profile", configDir: path.join(home, ".claude-alias") } as never);
    writeConfig(bucketYaml(), lanes);

    const store = memoryStore();
    const r = await run("sync", {}, store);
    expect(r.exitCode).toBe(0);
    expect(r.lines.filter((l) => l.startsWith("[upload]")).sort()).toEqual([
      "[upload] .claude-gcp/p2/b.jsonl",
      "[upload] .claude/p1/a.jsonl",
    ]);
    expect(r.lines.at(-1)).toBe("2 uploaded, 0 downloaded, 0 merged, 0 conflicts, 0 unchanged");
    expect((await store.list("")).length).toBeGreaterThan(0);
    expect(existsSync(path.join(state, "sessions-state.json"))).toBe(true);
  });

  it("--dry-run writes nothing and --quiet hides uploads", async () => {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
    put(path.join(home, ".claude", "projects", "p1", "a.jsonl"), "one\n");
    const store = memoryStore();
    const dry = await run("sync", { dryRun: true }, store);
    expect(dry.lines).toEqual(["[upload] .claude/p1/a.jsonl", "dry run: 1 uploaded, 0 downloaded, 0 merged, 0 conflicts, 0 unchanged"]);
    expect(await store.list("")).toEqual([]);
    expect(existsSync(path.join(state, "sessions-state.json"))).toBe(false);
    expect((await run("sync", { quiet: true }, store)).lines).toEqual([]);
  });

  describe("live mode", () => {
    const fakeTty = () => {
      const write = vi.fn();
      return { stream: { isTTY: true, write } as unknown as NodeJS.WriteStream, write };
    };
    const text = (write: ReturnType<typeof vi.fn>) => write.mock.calls.map((c) => String(c[0])).join("");
    const setup = async () => {
      writeConfig(bucketYaml());
      writeCreds();
      await run("init");
      put(path.join(home, ".claude", "projects", "p1", "a.jsonl"), "one\n");
    };

    it("prints action lines through the spinner and keeps them out of lines", async () => {
      await setup();
      const err = fakeTty();
      const out = fakeTty();
      let t = 0;
      const now = () => (t += 100); // past the redraw throttle on every update
      const r = await run("sync", { dryRun: true, isTTY: true, spinnerOptions: { stream: err.stream, out: out.stream, now } });
      expect(r.lines).toEqual(["dry run: 1 uploaded, 0 downloaded, 0 merged, 0 conflicts, 0 unchanged"]);
      expect(text(out.write)).toBe("[upload] .claude/p1/a.jsonl\n");
      expect(text(err.write)).toContain("reading local files 1/1");
      expect(text(err.write)).toContain("syncing 1/1 \u00b7 1 up, 0 down");
      expect(text(err.write).endsWith("\x1b[?25h")).toBe(true);
    });

    it.each([
      ["quiet", { quiet: true }, []],
      ["timestamp", { timestamp: true }, null],
      ["no TTY", { isTTY: false }, null],
    ] as const)("is off with %s: same lines as before and no spinner output", async (_n, extra, expected) => {
      await setup();
      const err = fakeTty();
      const out = fakeTty();
      const r = await run("sync", { dryRun: true, isTTY: true, spinnerOptions: { stream: err.stream, out: out.stream }, ...extra });
      expect(err.write).not.toHaveBeenCalled();
      expect(out.write).not.toHaveBeenCalled();
      if (expected) expect(r.lines).toEqual(expected);
      else expect(r.lines.join("\n")).toContain("[upload] .claude/p1/a.jsonl");
    });

    it("a spinner owned by the caller gets progress and no live lines", async () => {
      await setup();
      const spinner = { update: vi.fn(), print: vi.fn(), stop: vi.fn() };
      const r = await run("sync", { dryRun: true, isTTY: true, spinner });
      expect(r.lines[0]).toBe("[upload] .claude/p1/a.jsonl");
      expect(spinner.print).not.toHaveBeenCalled();
      expect(spinner.update).toHaveBeenCalledWith("syncing 1/1 \u00b7 1 up, 0 down");
      expect(spinner.stop).not.toHaveBeenCalled();
    });
  });

  it("prints conflicts even with --quiet", async () => {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
    const file = path.join(home, ".claude", "projects", "p1", "memory", "a.md");
    put(file, "base\n");
    const store = memoryStore();
    await run("sync", {}, store);
    // another device uploads a diverging version through a second home state
    const state2 = path.join(home, "state-b");
    const other = path.join(home, "b-claude", "projects", "p1", "memory", "a.md");
    put(other, "base\n");
    const { syncRoots } = await import("../src/sessions/engine.js");
    const sync2 = () => syncRoots({
      roots: [{ profile: ".claude", dir: path.join(home, "b-claude", "projects") }],
      store,
      key: readFileSync(path.join(home, "sessions.key"), "utf8").trim(),
      device: "mac-b",
      stateFile: path.join(state2, "sessions-state.json"),
      dryRun: false,
      nowIso: "2026-11-23T15:50:00.000Z",
    });
    await sync2();
    put(other, "base\nremote\n");
    await sync2();
    put(file, "base\nlocal\n");
    const r = await run("sync", { quiet: true }, store);
    expect(r.exitCode).toBe(0);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(/^\[conflict\] \.claude\/p1\/memory\/a\.md -> /);
  });

  describe("lock", () => {
    const lockFile = () => path.join(state, "sessions-sync.lock");
    const setup = () => {
      writeConfig(bucketYaml());
      writeCreds();
      put(path.join(home, ".claude", "projects", "p1", "a.jsonl"), "one\n");
    };
    const untouched = (): Store => ({
      get: async () => { throw new Error("store touched"); },
      list: async () => { throw new Error("store touched"); },
      put: async () => { throw new Error("store touched"); },
    });

    it("a live lock makes the second sync leave without touching the store", async () => {
      setup();
      await run("init");
      put(lockFile(), "4242");
      const quiet = await run("sync", { quiet: true, isAlive: (p) => p === 4242 }, untouched());
      expect(quiet).toEqual({ lines: [], exitCode: 0 });
      const loud = await run("sync", { isAlive: (p) => p === 4242 }, untouched());
      expect(loud).toEqual({ lines: ["another sync is running (pid 4242)"], exitCode: 1 });
      expect(readFileSync(lockFile(), "utf8")).toBe("4242");
    });

    it("replaces a lock whose pid is dead or whose content is broken, and removes it after", async () => {
      setup();
      await run("init");
      for (const content of ["4242", "garbage"]) {
        put(lockFile(), content);
        const store = memoryStore();
        const r = await run("sync", { isAlive: () => false }, store);
        expect(r.exitCode).toBe(0);
        expect((await store.list("")).length).toBeGreaterThan(0);
        expect(existsSync(lockFile())).toBe(false);
      }
    });

    it("removes the lock when the sync fails", async () => {
      setup();
      await run("init");
      const r = await run("sync", {}, untouched());
      expect(r.exitCode).toBe(1);
      expect(r.lines[0]).toContain("sync failed");
      expect(existsSync(lockFile())).toBe(false);
    });

    it("--dry-run ignores the lock", async () => {
      setup();
      await run("init");
      put(lockFile(), "4242");
      const r = await run("sync", { dryRun: true, isAlive: () => true });
      expect(r.exitCode).toBe(0);
    });
  });

  it("--timestamp starts every line with the ISO time", async () => {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
    put(path.join(home, ".claude", "projects", "p1", "a.jsonl"), "one\n");
    const r = await run("sync", { timestamp: true });
    expect(r.lines).toEqual([
      "2026-11-23T15:41:56.123Z [upload] .claude/p1/a.jsonl",
      "2026-11-23T15:41:56.123Z 1 uploaded, 0 downloaded, 0 merged, 0 conflicts, 0 unchanged",
    ]);
  });

  it("says up to date when nothing moved, and --quiet still prints nothing", async () => {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
    put(path.join(home, ".claude", "projects", "p1", "a.jsonl"), "one\n");
    const store = memoryStore();
    await run("sync", {}, store);
    expect((await run("sync", {}, store)).lines).toEqual(["up to date (1 unchanged)"]);
    expect((await run("sync", { quiet: true }, store)).lines).toEqual([]);
  });

  it("groups files behind a symlinked folder into one [skip] line", async () => {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
    const mem = path.join(home, ".claude", "projects", "p1", "memory");
    put(path.join(mem, "a.md"), "a\n");
    put(path.join(mem, "b.md"), "b\n");
    const store = memoryStore();
    await run("sync", {}, store);
    const external = path.join(home, "shared-memory");
    put(path.join(external, "a.md"), "other\n");
    rmSync(mem, { recursive: true });
    symlinkSync(external, mem);

    const expected = ["[skip] .claude/p1/memory: symlink, not synced (2 files)", "up to date (0 unchanged, skipped 2)"];
    expect((await run("sync", {}, store)).lines).toEqual(expected);
    expect((await run("sync", { dryRun: true }, store)).lines).toEqual(expected);
    expect(readFileSync(path.join(external, "a.md"), "utf8")).toBe("other\n");
  });

  it("downloads into a profile dir that has no projects folder yet", async () => {
    const gcp = path.join(home, ".claude-gcp");
    mkdirSync(gcp);
    writeConfig(bucketYaml(), [{ accounts: [{ kind: "profile", configDir: gcp }] }]);
    writeCreds();
    await run("init");
    // another device uploads a session for the .claude-gcp profile
    const store = memoryStore();
    const { syncRoots } = await import("../src/sessions/engine.js");
    const remote = path.join(home, "remote-gcp", "projects");
    put(path.join(remote, "p1", "a.jsonl"), "one\n");
    await syncRoots({
      roots: [{ profile: ".claude-gcp", dir: remote }],
      store,
      key: readFileSync(path.join(home, "sessions.key"), "utf8").trim(),
      device: "mac-b",
      stateFile: path.join(home, "state-remote", "sessions-state.json"),
      dryRun: false,
      nowIso: "2026-11-23T15:50:00.000Z",
    });
    const r = await run("sync", {}, store);
    expect(r.exitCode).toBe(0);
    expect(r.lines).toContain("[download] .claude-gcp/p1/a.jsonl");
    expect(readFileSync(path.join(gcp, "projects", "p1", "a.jsonl"), "utf8")).toBe("one\n");
  });
});

describe("status", () => {
  it("shows mode, roots, local count and manifest count", async () => {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
    put(path.join(home, ".claude", "projects", "p1", "a.jsonl"), "one\n");
    put(path.join(home, ".claude", "projects", "p1", "notes.txt"), "ignored\n");
    let r = await run("status");
    expect(r.lines).toEqual([
      "mode: bucket",
      `root: .claude ${path.join(home, ".claude", "projects")} (1 local files)`,
      "sessions with branches: 0",
      "in manifest: 0",
      "last sync: never",
    ]);
    await run("sync");
    r = await run("status");
    expect(r.lines).toContain("in manifest: 1");
    expect(r.lines.at(-1)).toMatch(/^last sync: 20\d\d-/);
  });

  it("does not create a missing projects folder", async () => {
    const gcp = path.join(home, ".claude-gcp");
    mkdirSync(gcp);
    writeConfig(bucketYaml(), [{ accounts: [{ kind: "profile", configDir: gcp }] }]);
    writeCreds();
    await run("init");
    const r = await run("status");
    expect(r.lines).toEqual(["mode: bucket", "roots: none", "sessions with branches: 0", "in manifest: 0", "last sync: never"]);
    expect(existsSync(path.join(gcp, "projects"))).toBe(false);
    await run("sync", { dryRun: true });
    expect(existsSync(path.join(gcp, "projects"))).toBe(false);
  });

  it("reports a missing config as one line with exit 1", async () => {
    const r = await run("status");
    expect(r.exitCode).toBe(1);
    expect(r.lines).toHaveLength(1);
  });
});

describe("syncthing-setup", () => {
  const ST = () => `sessions:\n  mode: syncthing\n  syncthing:\n    folder: ${path.join(home, "shared")}\n`;
  const gcp = () => path.join(home, ".claude-gcp");
  const twoProfiles = () =>
    writeConfig(ST(), [{ accounts: [{ kind: "profile", configDir: gcp() }] }]);

  it("moves each real projects folder into the shared folder and links it", async () => {
    twoProfiles();
    put(path.join(home, ".claude", "projects", "p", "a.jsonl"), "one\n");
    put(path.join(gcp(), "projects", "q", "b.jsonl"), "two\n");
    const r = await run("syncthing-setup");
    expect(r.exitCode).toBe(0);
    expect(r.lines.at(-1)).toBe(`add ${path.join(home, "shared")} to Syncthing on both Macs`);
    for (const [dir, profile, rel, body] of [
      [path.join(home, ".claude"), ".claude", "p/a.jsonl", "one\n"],
      [gcp(), ".claude-gcp", "q/b.jsonl", "two\n"],
    ] as const) {
      const dest = path.join(home, "shared", profile, "projects");
      expect(lstatSync(path.join(dir, "projects")).isSymbolicLink()).toBe(true);
      expect(readFileSync(path.join(dest, rel), "utf8")).toBe(body);
      expect(readFileSync(path.join(dir, "projects", rel), "utf8")).toBe(body);
    }
  });

  it("is a no-op when already linked", async () => {
    twoProfiles();
    put(path.join(home, ".claude", "projects", "p", "a.jsonl"), "one\n");
    await run("syncthing-setup");
    const r = await run("syncthing-setup");
    expect(r.exitCode).toBe(0);
    expect(r.lines[0]).toMatch(/^ok: /);
    expect(readFileSync(path.join(home, "shared", ".claude", "projects", "p", "a.jsonl"), "utf8")).toBe("one\n");
  });

  it("stops without moving anything when a destination exists", async () => {
    twoProfiles();
    put(path.join(home, ".claude", "projects", "p", "a.jsonl"), "one\n");
    put(path.join(gcp(), "projects", "q", "b.jsonl"), "two\n");
    mkdirSync(path.join(home, "shared", ".claude-gcp", "projects"), { recursive: true });
    const r = await run("syncthing-setup");
    expect(r.exitCode).toBe(1);
    expect(lstatSync(path.join(home, ".claude", "projects")).isSymbolicLink()).toBe(false);
    expect(lstatSync(path.join(gcp(), "projects")).isSymbolicLink()).toBe(false);
    expect(existsSync(path.join(home, "shared", ".claude"))).toBe(false);
  });

  it("dry run changes nothing", async () => {
    writeConfig(ST());
    put(path.join(home, ".claude", "projects", "p", "a.jsonl"), "one\n");
    const r = await run("syncthing-setup", { dryRun: true });
    expect(r.exitCode).toBe(0);
    expect(r.lines[0]).toMatch(/^would move /);
    expect(lstatSync(path.join(home, ".claude", "projects")).isSymbolicLink()).toBe(false);
    expect(existsSync(path.join(home, "shared"))).toBe(false);
  });

  it("rejects bucket mode", async () => {
    writeConfig(bucketYaml());
    put(path.join(home, ".claude", "projects", "p", "a.jsonl"), "one\n");
    const r = await run("syncthing-setup");
    expect(r.exitCode).toBe(1);
    expect(lstatSync(path.join(home, ".claude", "projects")).isSymbolicLink()).toBe(false);
  });

  it("rejects bucket state unless --switch, which sets it aside", async () => {
    writeConfig(ST());
    put(path.join(home, ".claude", "projects", "p", "a.jsonl"), "one\n");
    put(path.join(state, "sessions-state.json"), "{}");
    const refused = await run("syncthing-setup");
    expect(refused.exitCode).toBe(1);
    expect(lstatSync(path.join(home, ".claude", "projects")).isSymbolicLink()).toBe(false);
    const ok = await run("syncthing-setup", { switch: true });
    expect(ok.exitCode).toBe(0);
    expect(existsSync(path.join(state, "sessions-state.json"))).toBe(false);
    expect(existsSync(path.join(state, "sessions-state.json.bak"))).toBe(true);
    expect(lstatSync(path.join(home, ".claude", "projects")).isSymbolicLink()).toBe(true);
  });
});

describe("branches", () => {
  const fx = (n: string) => readFileSync(path.join(__dirname, "fixtures", "transcripts", n));
  const ID = "sess-1";
  const file = (profile = ".claude") => path.join(home, profile, "projects", "p1", `${ID}.jsonl`);
  const setup = async () => {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
  };
  const branchFile = () => {
    const merged = mergeTranscripts(new Uint8Array(fx("diverged-a.jsonl")), new Uint8Array(fx("diverged-b.jsonl")));
    return merged.merged;
  };

  it("sync prints a [merged] line and counts the merge; --quiet keeps it", async () => {
    await setup();
    const store = memoryStore();
    put(file(), fx("diverged-a.jsonl").toString());
    await run("sync", {}, store);
    // the other Mac uploads the diverged copy
    const { syncRoots } = await import("../src/sessions/engine.js");
    const remote = path.join(home, "b-claude", "projects");
    put(path.join(remote, "p1", `${ID}.jsonl`), fx("diverged-b.jsonl").toString());
    await syncRoots({
      roots: [{ profile: ".claude", dir: remote }],
      store,
      key: readFileSync(path.join(home, "sessions.key"), "utf8").trim(),
      device: "mac-b",
      stateFile: path.join(home, "state-b", "sessions-state.json"),
      dryRun: false,
      nowIso: "2026-11-23T15:50:00.000Z",
    });
    const r = await run("sync", { quiet: true }, store);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(
      /^\[merged\] \.claude\/p1\/sess-1\.jsonl: 2 branches; continuing the one from \d\d:\d\d \(".{0,40}"\); laneswap sessions switch sess-1 for another$/,
    );
    expect((await run("status")).lines).toContain("sessions with branches: 1");
  });

  it("lists branches, marks the last, and switches with --to", async () => {
    await setup();
    put(file(), Buffer.from(branchFile()).toString());
    const list = await run("switch", { sessionId: ID });
    expect(list.exitCode).toBe(0);
    expect(list.lines).toHaveLength(2);
    expect(list.lines[0]).toMatch(/^  1\) \d\d:\d\d  ".*"  \(\d+ lines\)$/);
    expect(list.lines[1]).toMatch(/^  2\) .*  <- claude continues this one$/);
    const before = readFileSync(file());
    const to1 = await run("switch", { sessionId: ID, to: 1 });
    expect(to1).toEqual({ lines: ["continuing branch 1; run laneswap sessions sync to share it"], exitCode: 0 });
    const after = readFileSync(file());
    expect(after.equals(before)).toBe(false);
    expect([...after.toString().split("\n")].sort()).toEqual([...before.toString().split("\n")].sort());
    // branch 1 is now last
    const again = (await run("switch", { sessionId: ID })).lines;
    const text = (l: string) => /"(.*?)"/.exec(l)?.[1];
    expect(text(again[1]!)).toBe(text(list.lines[0]!));
    expect(again[1]).toMatch(/<- claude continues this one$/);
    expect(statSync(file()).mode & 0o777).toBe(statSync(path.join(home, "sessions.key")).mode & 0o777 ? 0o644 : 0o644);
  });

  it("rejects --to out of range and says one branch when there is no fork", async () => {
    await setup();
    put(file(), Buffer.from(branchFile()).toString());
    expect((await run("switch", { sessionId: ID, to: 3 })).exitCode).toBe(1);
    expect((await run("switch", { sessionId: ID, to: 0 })).exitCode).toBe(1);
    put(path.join(home, ".claude", "projects", "p1", "plain.jsonl"), fx("two-turns.jsonl").toString());
    expect(await run("switch", { sessionId: "plain" })).toEqual({ lines: ["plain has one branch"], exitCode: 0 });
  });

  it("fails on unknown id, and on an id in two roots unless --root", async () => {
    const gcp = path.join(home, ".claude-gcp");
    writeConfig(bucketYaml(), [{ accounts: [{ kind: "profile", configDir: gcp }] }]);
    expect((await run("switch", { sessionId: ID })).exitCode).toBe(1);
    put(file(), Buffer.from(branchFile()).toString());
    put(file(".claude-gcp"), Buffer.from(branchFile()).toString());
    const amb = await run("switch", { sessionId: ID });
    expect(amb.exitCode).toBe(1);
    expect(amb.lines.at(-1)).toMatch(/--root <profile>/);
    expect((await run("switch", { sessionId: ID, root: ".claude-gcp" })).exitCode).toBe(0);
  });
});

describe("list", () => {
  const sess = (dir: string, id: string, rows: object[]) =>
    put(path.join(dir, "projects", "-slug", `${id}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n"));
  const limit = {
    type: "assistant",
    timestamp: "2026-11-23T10:00:00.000Z",
    isApiErrorMessage: true,
    error: "rate_limit",
    message: { content: [{ type: "text", text: "limit" }] },
  };

  function setup() {
    const personal = path.join(home, "id", "personal");
    const bravo = path.join(home, "id", "bravo");
    for (const [d, uuid] of [[personal, "u-personal"], [bravo, "u-bravo"]] as const) {
      put(path.join(d, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
    }
    const proj = path.join(home, "proj");
    mkdirSync(proj, { recursive: true });
    sess(personal, "aaaaaaaa-1111", [
      { type: "session-owner", accountUuid: "u-personal" },
      { type: "user", timestamp: "2026-11-23T09:00:00.000Z", cwd: proj, message: { content: "first" } },
    ]);
    sess(bravo, "bbbbbbbb-2222", [
      { type: "session-owner", accountUuid: "u-bravo" },
      { type: "user", timestamp: "2026-11-23T08:00:00.000Z", cwd: path.join(home, "gone"), message: { content: "second" } },
      { type: "ai-title", aiTitle: "A title" },
      { ...limit, cwd: path.join(home, "gone") },
    ]);
    writeConfig("", []);
    const list = JSON.stringify([
      { name: "personal", directory: personal },
      { name: "bravo", directory: bravo },
    ]);
    return { proj, makeRunner: () => fakeRunner({ "identity list --json": { code: 0, stdout: list, stderr: "" } }) };
  }
  const req = (extra: Partial<SessionsRequest>) => run("list", { now: () => new Date("2026-11-24T00:00:00Z"), ...extra });

  it("prints one line per session with account, LIMIT, moved folder and title", async () => {
    const { makeRunner } = setup();
    const out = await req({ makeRunner });
    expect(out.exitCode).toBe(0);
    expect(out.lines).toHaveLength(4);
    expect(out.lines[0]).toBe("── ~/gone (moved) ──");
    expect(out.lines[1]).toMatch(/^bbbbbbbb {2}\d\d-\d\d \d\d:\d\d {2}bravo {5}\? {2}LIMIT {2}A title$/);
    expect(out.lines[2]).toBe("── ~/proj ──");
    expect(out.lines[3]).toMatch(/^aaaaaaaa {2}\d\d-\d\d \d\d:\d\d {2}personal {2}\? {9}first$/);
  });

  it("puts the group of the current folder first, with (current) in its header", async () => {
    const { makeRunner, proj } = setup();
    const out = await req({ makeRunner, cwd: proj });
    expect(out.lines.filter((l) => l.startsWith("──"))).toEqual(["── ~/proj (current) ──", "── ~/gone (moved) ──"]);
    expect(out.lines[1]).toContain("aaaaaaaa");
    expect(out.lines[3]).toContain("bbbbbbbb");
  });

  it("--json keeps the flat newest-first list, whatever the folder", async () => {
    const { makeRunner, proj } = setup();
    const ids = async (cwd: string) => JSON.parse((await req({ makeRunner, json: true, cwd })).lines[0]!).map((l: { sessionId: string }) => l.sessionId);
    expect(await ids(proj)).toEqual(["bbbbbbbb-2222", "aaaaaaaa-1111"]);
    expect(await ids(home)).toEqual(["bbbbbbbb-2222", "aaaaaaaa-1111"]);
  });

  it("hides subagent worktree sessions unless --all", async () => {
    const { makeRunner } = setup();
    const wt = path.join(home, "repo", ".claude", "worktrees", "agent-1");
    mkdirSync(wt, { recursive: true });
    sess(path.join(home, "id", "bravo"), "cccccccc-3333", [
      { type: "user", timestamp: "2026-11-23T07:00:00.000Z", cwd: wt, message: { content: "in worktree" } },
    ]);
    expect((await req({ makeRunner })).lines).toHaveLength(4);
    const all = await req({ makeRunner, all: true });
    expect(all.lines).toHaveLength(6);
    expect(all.lines.join("\n")).toContain("cccccccc");
  });

  it("shows ? instead of an identity projects path when nothing names the account", async () => {
    const { makeRunner } = setup();
    sess(path.join(home, "id", "bravo"), "dddddddd-4444", [
      { type: "user", timestamp: "2026-11-23T07:00:00.000Z", cwd: home, message: { content: "no owner" } },
    ]);
    const out = await req({ makeRunner });
    expect(out.lines.find((l) => l.includes("dddddddd"))).toMatch(/\d\d:\d\d {2}\? {2}/);
  });

  it("--stopped keeps only the limit session", async () => {
    const { makeRunner } = setup();
    const out = await req({ makeRunner, stopped: true });
    expect(out.lines).toHaveLength(2);
    expect(out.lines[1]).toContain("bbbbbbbb");
  });

  it("--here keeps sessions that ran in or below the current folder", async () => {
    const { makeRunner, proj } = setup();
    expect((await req({ makeRunner, here: true, cwd: proj })).lines).toHaveLength(2);
    expect((await req({ makeRunner, here: true, cwd: home })).lines).toHaveLength(4);
    expect((await req({ makeRunner, here: true, cwd: path.join(home, "other") })).lines).toHaveLength(0);
  });

  it("--days drops old sessions", async () => {
    const { makeRunner } = setup();
    expect((await req({ makeRunner, days: 1, now: () => new Date("2027-01-01T00:00:00Z") })).lines).toHaveLength(0);
  });

  it("--days filters on the last message, not the file mtime", async () => {
    const { makeRunner } = setup();
    sess(path.join(home, "id", "bravo"), "eeeeeeee-5555", [
      { type: "user", timestamp: "2026-10-01T09:00:00.000Z", cwd: home, message: { content: "old" } },
    ]);
    const out = await req({ makeRunner, days: 2 });
    expect(out.lines).toHaveLength(4);
    expect(out.lines.join("\n")).not.toContain("eeeeeeee");
  });

  it("drops sessions with no timestamp and no folder", async () => {
    const { makeRunner } = setup();
    sess(path.join(home, "id", "bravo"), "ffffffff-6666", [{ type: "ai-title", aiTitle: "Empty" }]);
    const out = await req({ makeRunner, all: true });
    expect(out.lines).toHaveLength(4);
    expect(out.lines.join("\n")).not.toContain("ffffffff");
  });

  it("aligns columns to the widest value and omits LIMIT when nobody has it", async () => {
    const { makeRunner } = setup();
    const out = await req({ makeRunner, here: true, cwd: path.join(home, "proj") });
    expect(out.lines).toHaveLength(2);
    expect(out.lines[1]).toMatch(/^aaaaaaaa {2}\d\d-\d\d \d\d:\d\d {2}personal {2}\? {2}first$/);
  });

  it("shows a long folder in full in its group header", async () => {
    const { makeRunner } = setup();
    const long = path.join(home, "x".repeat(60));
    mkdirSync(long, { recursive: true });
    sess(path.join(home, "id", "bravo"), "99999999-7777", [
      { type: "user", timestamp: "2026-11-23T07:00:00.000Z", cwd: long, message: { content: "long" } },
    ]);
    const lines = (await req({ makeRunner })).lines;
    expect(lines[lines.findIndex((x) => x.includes("99999999")) - 1]).toBe(`── ~/${"x".repeat(60)} ──`);
  });

  it("shows OPEN for a session with a live process, and openPid in --json", async () => {
    const { makeRunner } = setup();
    put(path.join(home, "id", "bravo", "sessions", "77.json"), JSON.stringify({ pid: 77, sessionId: "bbbbbbbb-2222", cwd: "/x" }));
    put(path.join(home, "id", "bravo", "sessions", "78.json"), JSON.stringify({ pid: 78, sessionId: "aaaaaaaa-1111" }));
    const out = await req({ makeRunner, isAlive: (pid) => pid === 77 });
    expect(out.lines[1]).toMatch(/bravo {5}\? {2}LIMIT OPEN {2}A title/);
    expect(out.lines[3]).not.toContain("OPEN");
    const json = JSON.parse((await req({ makeRunner, json: true, isAlive: (pid) => pid === 77 })).lines[0]!);
    expect(json[0].openPid).toBe(77);
    expect(json[1].openPid).toBeUndefined();
  });

  describe("device column", () => {
    // A session under ~/.claude/projects is the synced profile `.claude`; its rel is `.claude/-slug/<id>.jsonl`.
    function synced(cache: Record<string, object> | undefined) {
      const { makeRunner } = setup();
      const real = path.join(home, ".claude", "projects");
      const personal = path.join(home, "id", "personal2");
      put(path.join(personal, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u-p2" } }));
      mkdirSync(personal, { recursive: true });
      symlinkSync(real, path.join(personal, "projects"));
      for (const id of ["11111111-a", "22222222-b", "33333333-c", "44444444-d"]) {
        put(path.join(real, "-slug", `${id}.jsonl`), JSON.stringify({ type: "user", timestamp: "2026-11-23T11:00:00.000Z", cwd: home, message: { content: id } }));
      }
      if (cache) put(path.join(state, "session-devices.json"), JSON.stringify(cache));
      const list = JSON.stringify([{ name: "p2", directory: personal }]);
      return { makeRunner: () => fakeRunner({ "identity list --json": { code: 0, stdout: list, stderr: "" } }), makeRunner0: makeRunner };
    }
    const rel = (id: string) => `.claude/-slug/${id}.jsonl`;
    const CACHE = {
      [rel("11111111-a")]: { device: "mac-a", lastDevice: "mac-a" },
      [rel("22222222-b")]: { device: "mac-b", lastDevice: "mac-b" },
      [rel("33333333-c")]: { device: "mac-b", lastDevice: "mac-a" },
      [rel("44444444-d")]: { lastDevice: "mac-b" },
    };

    it("shows local, another device, origin→last and ? after the account", async () => {
      const { makeRunner } = synced(CACHE);
      const out = await req({ makeRunner });
      const col = (id: string) => out.lines.find((l) => l.includes(id))!.split("  ")[3]!.trim();
      expect(col("11111111")).toBe("local");
      expect(col("22222222")).toBe("mac-b");
      expect(col("33333333")).toBe("mac-b→local");
      expect(col("44444444")).toBe("?→mac-b");
    });

    it("shows ? for every session when there is no cache", async () => {
      const { makeRunner } = synced(undefined);
      const out = await req({ makeRunner });
      expect(out.lines.find((l) => l.includes("11111111"))).toMatch(/^11111111 {2}\d\d-\d\d \d\d:\d\d {2}\S+ {2}\? {2}/);
      const data = JSON.parse((await req({ makeRunner, json: true })).lines[0]!);
      expect(data[0]).toMatchObject({ device: null, lastDevice: null, local: false });
    });

    it("--json has device, lastDevice and local", async () => {
      const { makeRunner } = synced(CACHE);
      const data = JSON.parse((await req({ makeRunner, json: true })).lines[0]!);
      const by = (id: string) => data.find((d: any) => d.sessionId.startsWith(id));
      expect(by("11111111")).toMatchObject({ device: "mac-a", lastDevice: "mac-a", local: true });
      expect(by("33333333")).toMatchObject({ device: "mac-b", lastDevice: "mac-a", local: false });
      expect(by("44444444")).toMatchObject({ device: null, lastDevice: "mac-b", local: false });
    });
  });

  it("--json prints the records", async () => {
    const { makeRunner } = setup();
    const out = await req({ makeRunner, json: true });
    const data = JSON.parse(out.lines[0]!);
    expect(data.map((d: any) => d.account)).toEqual(["bravo", "personal"]);
    expect(data[0].stopped).not.toBeNull();
  });
});

describe("backfill-devices", () => {
  const ID = "aaaaaaaa-1111-2222-3333-444444444444";
  async function seeded() {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
    put(path.join(home, ".claude", "projects", "p1", `${ID}.jsonl`), "one\n");
    const store = memoryStore();
    await run("sync", {}, store);
    return store;
  }

  it("requires --others and refuses this device", async () => {
    const store = await seeded();
    expect((await run("backfill-devices", {}, store)).exitCode).toBe(1);
    const same = await run("backfill-devices", { others: "mac-a" }, store);
    expect(same.exitCode).toBe(1);
    expect(same.lines[0]).toContain("not this one");
  });

  it("stamps legacy entries with the --others device when the file is not here; --dry-run writes nothing", async () => {
    const store = await seeded();
    const key = readFileSync(path.join(home, "sessions.key"), "utf8").trim();
    const name = objectName(key, "_manifest");
    const got = (await store.get(name))!;
    const m = JSON.parse(new TextDecoder().decode(await decrypt(key, got.data)));
    const rel = `.claude/p1/${ID}.jsonl`;
    delete m[rel].device;
    delete m[rel].lastDevice;
    await store.put(name, await encrypt(key, new TextEncoder().encode(JSON.stringify(m))), { ifMatch: got.etag });
    rmSync(path.join(home, ".claude", "projects", "p1", `${ID}.jsonl`));
    const etag = (await store.get(name))!.etag;
    expect(await run("backfill-devices", { others: "mac-b", dryRun: true }, store)).toEqual({ lines: ["dry run: mac-b: 1 entries"], exitCode: 0 });
    expect((await store.get(name))!.etag).toBe(etag);
    expect(await run("backfill-devices", { others: "mac-b" }, store)).toEqual({ lines: ["mac-b: 1 entries"], exitCode: 0 });
    const after = JSON.parse(new TextDecoder().decode(await decrypt(key, (await store.get(name))!.data)));
    expect(after[rel]).toMatchObject({ device: "mac-b", lastDevice: "mac-b" });
  });

  it("has nothing to do once every entry has a device", async () => {
    const store = await seeded();
    expect(await run("backfill-devices", { others: "mac-b" }, store)).toEqual({ lines: ["nothing to backfill"], exitCode: 0 });
  });
});

describe("forget", () => {
  const ID = "aaaaaaaa-1111-2222-3333-444444444444";
  const file = () => path.join(home, ".claude", "projects", "p1", `${ID}.jsonl`);
  const setup = async () => {
    writeConfig(bucketYaml());
    writeCreds();
    await run("init");
    put(file(), "one\n");
    const store = memoryStore();
    await run("sync", {}, store);
    return store;
  };
  const backups = () => path.join(state, "forgotten", "2026-11-23", ".claude", "p1", `${ID}.jsonl`);

  it("--yes moves the file aside and the next sync does not bring it back", async () => {
    const store = await setup();
    const objects = (await store.list("")).length;
    const r = await run("forget", { sessionId: ID, yes: true }, store);
    expect(r).toEqual({ lines: [`forgotten 1 files; 1 local files moved to ${path.join(state, "forgotten", "2026-11-23")}`], exitCode: 0 });
    expect(existsSync(file())).toBe(false);
    expect(readFileSync(backups(), "utf8")).toBe("one\n");
    expect((await store.list("")).length).toBe(objects);
    expect(existsSync(path.join(state, "sessions-sync.lock"))).toBe(false);
    const again = await run("sync", {}, store);
    expect(again.lines).toEqual(["up to date (0 unchanged)"]);
    expect(existsSync(file())).toBe(false);
  });

  it("sync on another Mac prints one grouped [forgotten] line", async () => {
    const store = await setup();
    await run("forget", { sessionId: ID, yes: true }, store);
    put(file(), "one\n");
    const r = await run("sync", {}, store);
    expect(r.lines).toEqual([`[forgotten] 1 files moved to ${path.join(state, "forgotten", "2026-11-23")}`, "0 uploaded, 0 downloaded, 0 merged, 0 conflicts, 0 unchanged"]);
    put(file(), "one\n");
    expect((await run("sync", { quiet: true }, store)).lines).toEqual([]);
  });

  it("asks first, and a no changes nothing", async () => {
    const store = await setup();
    const asked: string[] = [];
    const no = await run("forget", { sessionId: ID, isTTY: true, confirm: async (m) => (asked.push(m), false) }, store);
    expect(no).toEqual({ lines: ["nothing forgotten"], exitCode: 0 });
    expect(asked[0]).toContain("Forget 1 files?");
    expect(existsSync(file())).toBe(true);
    const yes = await run("forget", { sessionId: ID, isTTY: true, confirm: async () => true }, store);
    expect(yes.exitCode).toBe(0);
    expect(existsSync(file())).toBe(false);
  });

  it("without a terminal and without --yes it fails", async () => {
    const store = await setup();
    const r = await run("forget", { sessionId: ID, isTTY: false }, store);
    expect(r).toEqual({ lines: ["laneswap sessions forget needs a terminal or --yes"], exitCode: 1 });
    expect(existsSync(file())).toBe(true);
  });

  it("--dry-run lists and changes nothing", async () => {
    const store = await setup();
    const man = (await store.list("")).map((o) => o.etag).join();
    const r = await run("forget", { sessionId: ID, dryRun: true }, store);
    expect(r.exitCode).toBe(0);
    expect(r.lines[1]).toBe(`  .claude/p1/${ID}.jsonl`);
    expect(existsSync(file())).toBe(true);
    expect((await store.list("")).map((o) => o.etag).join()).toBe(man);
  });

  it("refuses an open session and an unknown id", async () => {
    const store = await setup();
    put(path.join(home, ".claude", "sessions", "4242.json"), JSON.stringify({ pid: 4242, sessionId: ID }));
    const open = await run("forget", { sessionId: ID, yes: true, isAlive: () => true }, store);
    expect(open).toEqual({ lines: ["session aaaaaaaa is open in pid 4242; close it first"], exitCode: 1 });
    expect(existsSync(file())).toBe(true);
    const unknown = await run("forget", { sessionId: "nope", yes: true }, store);
    expect(unknown).toEqual({ lines: ["unknown session nope"], exitCode: 1 });
  });

  it("a live sync lock stops it", async () => {
    const store = await setup();
    put(path.join(state, "sessions-sync.lock"), String(process.pid));
    const r = await run("forget", { sessionId: ID, yes: true }, store);
    expect(r).toEqual({ lines: [`another sync is running (pid ${process.pid})`], exitCode: 1 });
    expect(existsSync(file())).toBe(true);
  });
});

describe("sync then list", () => {
  it("maps profile roots and a symlinked ~/.claude/projects to their rel, and another Mac sees the origin", async () => {
    const gcp = path.join(home, ".claude-gcp");
    const real = path.join(home, "agent-sync", ".claude", "projects");
    mkdirSync(real, { recursive: true });
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    symlinkSync(real, path.join(home, ".claude", "projects"));
    const ident = path.join(home, "id", "p");
    put(path.join(ident, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u-p" } }));
    symlinkSync(path.join(home, ".claude", "projects"), path.join(ident, "projects"));
    writeConfig(bucketYaml(), [{ accounts: [{ kind: "profile", configDir: gcp }] }]);
    writeCreds();
    const store = memoryStore();
    expect((await run("init", {}, store)).exitCode).toBe(0);
    const line = (id: string) => JSON.stringify({ type: "user", timestamp: "2026-11-23T11:00:00.000Z", cwd: home, message: { content: id } }) + "\n";
    put(path.join(gcp, "projects", "-slug", "aaaaaaaa-1.jsonl"), line("a"));
    put(path.join(real, "-slug", "bbbbbbbb-2.jsonl"), line("b"));
    expect((await run("sync", {}, store)).exitCode).toBe(0);
    const ids = JSON.stringify([{ name: "p", directory: ident }]);
    const makeRunner = () => fakeRunner({ "identity list --json": { code: 0, stdout: ids, stderr: "" } });
    const list = async (env: NodeJS.ProcessEnv) =>
      JSON.parse((await run("list", { json: true, makeRunner, env, now: () => new Date("2026-11-24T00:00:00Z") }, store)).lines[0]!);
    const here = await list({ LANESWAP_DEVICE: "mac-a" });
    const by = (data: { sessionId: string }[], id: string) => data.find((d) => d.sessionId.startsWith(id));
    expect(by(here, "aaaaaaaa")).toMatchObject({ device: "mac-a", lastDevice: "mac-a", local: true });
    expect(by(here, "bbbbbbbb")).toMatchObject({ device: "mac-a", lastDevice: "mac-a", local: true });
    const other = await list({ LANESWAP_DEVICE: "mac-b" });
    expect(by(other, "aaaaaaaa")).toMatchObject({ device: "mac-a", local: false });
  });
});

describe("sessionLines", () => {
  const item = (o: Partial<Listed>): Listed =>
    ({ sessionId: "abcdef12-3456", lastTimestamp: "2026-11-23T09:00:00.000Z", account: "personal", device: "mac-a", lastDevice: "mac-a", title: "a title", ...o }) as Listed;

  it("puts the id first, then time, account, device, marks and title", () => {
    const [line] = sessionLines([item({ device: "mac-b", lastDevice: "mac-b", stopped: {} as Listed["stopped"] })], "mac-a");
    expect(line).toMatch(/^abcdef12 {2}\d\d-\d\d \d\d:\d\d {2}personal {2}mac-b {2}LIMIT {2}a title$/);
  });

  it("shows local and mac-b, aligned", () => {
    const lines = sessionLines([item({ sessionId: "11111111-x" }), item({ sessionId: "22222222-x", device: "mac-b", lastDevice: "mac-b" })], "mac-a");
    expect(lines[0]).toMatch(/^11111111 {2}\d\d-\d\d \d\d:\d\d {2}personal {2}local {2}a title$/);
    expect(lines[1]).toMatch(/^22222222 {2}\d\d-\d\d \d\d:\d\d {2}personal {2}mac-b {2}a title$/);
    expect(lines[0]!.indexOf("a title")).toBe(lines[1]!.indexOf("a title"));
  });

  it("cuts the title to the terminal width, ending in an ellipsis", () => {
    const [line] = sessionLines([item({ account: "p", title: "x".repeat(100) })], "mac-a", { width: 60 });
    expect(line!.length).toBeLessThanOrEqual(58);
    expect(line!.endsWith("…")).toBe(true);
  });

  it("keeps at least 20 characters of title on a narrow terminal", () => {
    const [line] = sessionLines([item({ title: "x".repeat(100) })], "mac-a", { width: 20 });
    expect(line!.split("  ").at(-1)).toHaveLength(20);
  });

  it("cuts the title to 80 characters without a width", () => {
    const [line] = sessionLines([item({ title: "x".repeat(100) })], "mac-a");
    const title = line!.split("  ").at(-1)!;
    expect(title).toHaveLength(80);
    expect(title.endsWith("…")).toBe(true);
  });

  it("joins LIMIT and BG in one column", () => {
    const [line] = sessionLines([item({ stopped: {} as Listed["stopped"], openPid: 5, openJob: "j" } as Partial<Listed>)], "mac-a");
    expect(line).toContain("  LIMIT BG  ");
  });
});
