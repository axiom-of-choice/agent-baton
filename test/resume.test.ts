import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountOptions, matches, type Prompts, resume, type ResumeRequest } from "../src/commands/resume.js";
import { projectDirName } from "../src/handoff/transcripts.js";
import type { Listed } from "../src/sessions/list.js";
import { fakeRunner } from "../src/shim/runner.js";

let root: string, home: string, proj: string, bravoProjects: string, stateDir: string;
const quiet = { write: () => true } as unknown as NodeJS.WriteStream;
const ID = "11111111-aaaa";

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-resume-")));
  home = path.join(root, "home");
  proj = path.join(home, "alpha", "webapp");
  stateDir = path.join(home, "state");
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(home, "config.yaml"), "source: ~/src\nlanesDir: lanes\nskillsDir: skills\nstateDir: ~/state\n");
  fs.writeFileSync(
    path.join(stateDir, "lanes.json"),
    JSON.stringify([{ lane: "alpha", dirs: [path.join(home, "alpha")], accounts: [{ kind: "subscription", identity: "alpha" }], agents: ["claude"] }]),
  );
  for (const n of ["bravo", "alpha"]) fs.mkdirSync(path.join(home, "ids", n), { recursive: true });
  fs.writeFileSync(path.join(home, "ids", "bravo", ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u-bravo" } }));
  bravoProjects = path.join(home, "ids", "bravo", "projects");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function session(id: string, cwd: string, extra: object[] = []): string {
  const dir = path.join(bravoProjects, projectDirName(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const rows = [
    { type: "session-owner", accountUuid: "u-bravo" },
    { type: "user", timestamp: new Date().toISOString(), cwd, message: { content: `work on ${id}` } },
    ...extra,
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n"));
  return file;
}

const list = JSON.stringify([
  { name: "bravo", directory: path.join("HOME", "ids", "bravo") },
  { name: "alpha", directory: path.join("HOME", "ids", "alpha") },
]);
const makeRunner = () => fakeRunner({ "identity list --json": { code: 0, stdout: list.replaceAll("HOME", home), stderr: "" } });

function fakeSpawn() {
  return vi.fn(() => {
    const child = new EventEmitter();
    setImmediate(() => child.emit("close", 0, null));
    return child as never;
  });
}

function prompts(over: Partial<Prompts> = {}) {
  return {
    pickSession: vi.fn(async (items: { label: string; value: Listed; group: string }[]) => items[0]!.value),
    pickAccount: vi.fn(async (items: { value: string }[]) => items[0]!.value),
    askFolder: vi.fn(async () => proj),
    confirmResume: vi.fn(async () => true),
    backgroundAction: vi.fn(async () => "stop" as const),
    ...over,
  };
}

function req(over: Partial<ResumeRequest> = {}): ResumeRequest {
  return {
    cwd: proj,
    home,
    env: { LANESWAP_CONFIG: path.join(home, "config.yaml") },
    makeRunner,
    spawn: fakeSpawn() as never,
    isTTY: true,
    prompts: prompts(),
    ...over,
  };
}

const withBucket = () =>
  fs.appendFileSync(path.join(home, "config.yaml"), `sessions:\n  mode: bucket\n  bucket:\n    endpoint: https://x.example.com\n    name: b\n    credentialsFile: ${home}/creds\n    keyFile: ${home}/sessions.key\n`);

describe("resume sync", () => {
  const ok = { lines: [], exitCode: 0 };

  it("syncs only the chosen session before launching", async () => {
    withBucket();
    session(ID, proj);
    const order: string[] = [];
    const syncSession = vi.fn(async (id: string) => (order.push(`sync:${id}`), ok));
    const spawn = vi.fn(() => (order.push("launch"), fakeSpawn()()));
    expect(await resume(req({ syncSession, spawn: spawn as never }), quiet)).toBe(0);
    expect(syncSession).toHaveBeenCalledExactlyOnceWith(ID);
    expect(order).toEqual([`sync:${ID}`, "launch"]);
  });

  it("warns and still launches when the sync fails or throws", async () => {
    withBucket();
    session(ID, proj);
    const failing = async () => ({ lines: ["boom"], exitCode: 1 });
    const throwing = async (): Promise<never> => {
      throw new Error("net down");
    };
    for (const syncSession of [failing, throwing]) {
      const spawn = fakeSpawn();
      const lines: string[] = [];
      const err = { write: (s: string) => (lines.push(s), true) } as unknown as NodeJS.WriteStream;
      expect(await resume(req({ syncSession, spawn: spawn as never }), err)).toBe(0);
      expect(spawn).toHaveBeenCalledOnce();
      expect(lines.join("")).toMatch(/warning: could not sync session 11111111: (boom|net down); continuing with the local copy/);
    }
  });

  it("--no-sync skips it", async () => {
    withBucket();
    session(ID, proj);
    const syncSession = vi.fn(async () => ok);
    await resume(req({ syncSession, noSync: true }), quiet);
    expect(syncSession).not.toHaveBeenCalled();
  });

  it("does not sync without a bucket in the config", async () => {
    session(ID, proj);
    const syncSession = vi.fn(async () => ok);
    await resume(req({ syncSession }), quiet);
    expect(syncSession).not.toHaveBeenCalled();
  });
});

describe("resume", () => {
  it("launches the chosen session with the chosen account from its folder and logs the launch", async () => {
    session(ID, proj);
    const spawn = fakeSpawn();
    const p = prompts({ pickAccount: vi.fn(async () => "alpha") });
    expect(await resume(req({ spawn: spawn as never, prompts: p }), quiet)).toBe(0);
    const [cmd, args, opts] = spawn.mock.calls[0] as unknown as [string, string[], { cwd: string }];
    expect(cmd).toBe("agent-shim");
    expect(args).toEqual(expect.arrayContaining(["@alpha", "--resume", ID]));
    expect(opts.cwd).toBe(proj);
    expect(p.askFolder).not.toHaveBeenCalled();
    const log = fs.readFileSync(path.join(stateDir, "launches.jsonl"), "utf8");
    expect(JSON.parse(log)).toMatchObject({ sessionId: ID, account: "alpha" });
  });

  it("offers the last used account first", async () => {
    session(ID, proj);
    const p = prompts();
    await resume(req({ prompts: p }), quiet);
    const items = p.pickAccount.mock.calls[0]![0];
    expect(items[0]).toEqual({ label: "bravo (last used)", value: "bravo" });
  });

  it("shows the stored usage in the account labels", async () => {
    session(ID, proj);
    const p = prompts();
    const account = {
      account: { name: "alpha" },
      usage: { identity: "alpha", providers: { anthropic: { rateLimit: { unified: { fiveHour: { utilization: 0.42 } } } } } },
    };
    const runner = () =>
      fakeRunner({
        "identity list --json": { code: 0, stdout: list.replaceAll("HOME", home), stderr: "" },
        "account show --json": { code: 0, stdout: JSON.stringify([account]), stderr: "" },
      });
    expect(await resume(req({ prompts: p, makeRunner: runner }), quiet)).toBe(0);
    const labels = p.pickAccount.mock.calls[0]![0].map((i: { label: string }) => i.label);
    expect(labels[1]).toMatch(/^alpha +5h 42%$/);
    expect(labels[0]).toMatch(/^bravo \(last used\) +no usage data$/);
  });

  it("keeps today's labels and the exit code when the usage cannot be read", async () => {
    session(ID, proj);
    const p = prompts();
    const runner = () =>
      fakeRunner({
        "identity list --json": { code: 0, stdout: list.replaceAll("HOME", home), stderr: "" },
        "account show --json": { code: 1, stdout: "", stderr: "boom" },
      });
    expect(await resume(req({ prompts: p, makeRunner: runner }), quiet)).toBe(0);
    expect(p.pickAccount.mock.calls[0]![0].map((i: { label: string }) => i.label)).toEqual(["bravo (last used)", "alpha"]);
  });

  it("skips the account prompt with --account", async () => {
    session(ID, proj);
    const p = prompts();
    const spawn = fakeSpawn();
    await resume(req({ account: "bravo", prompts: p, spawn: spawn as never }), quiet);
    expect(p.pickAccount).not.toHaveBeenCalled();
    expect((spawn.mock.calls[0] as unknown as [string, string[]])[1]).toContain("@bravo");
  });

  it("filters by text before asking", async () => {
    session(ID, proj);
    session("22222222-bbbb", proj);
    const p = prompts();
    await resume(req({ text: "22222222", prompts: p }), quiet);
    expect(p.pickSession.mock.calls[0]![0]).toHaveLength(1);
  });

  it("never offers subagent worktree sessions", async () => {
    const wt = path.join(proj, ".claude", "worktrees", "agent-1");
    fs.mkdirSync(wt, { recursive: true });
    session("44444444-dddd", wt);
    session(ID, proj);
    const p = prompts();
    await resume(req({ prompts: p }), quiet);
    expect(p.pickSession.mock.calls[0]![0].map((i) => i.value.sessionId)).toEqual([ID]);
  });

  it("offers and launches from the transcript's folder a session whose last cd went into a subagent worktree", async () => {
    const wt = path.join(proj, ".claude", "worktrees", "agent-1");
    fs.mkdirSync(wt, { recursive: true });
    session(ID, proj, [{ type: "system", timestamp: new Date().toISOString(), cwd: wt }]);
    const spawn = fakeSpawn();
    const p = prompts({ pickAccount: vi.fn(async () => "alpha") });
    expect(await resume(req({ spawn: spawn as never, prompts: p }), quiet)).toBe(0);
    expect(p.pickSession.mock.calls[0]![0].map((i) => i.value.sessionId)).toEqual([ID]);
    const [, , opts] = spawn.mock.calls[0] as unknown as [string, string[], { cwd: string }];
    expect(opts.cwd).toBe(proj);
  });

  it("puts sessions of the current folder first", async () => {
    const other = path.join(home, "alpha", "other");
    fs.mkdirSync(other);
    session("33333333-cccc", other, []);
    const f = session(ID, proj);
    fs.utimesSync(f, 1, 1);
    const p = prompts();
    await resume(req({ prompts: p, days: 36500 }), quiet);
    expect(p.pickSession.mock.calls[0]![0].map((i) => i.value.sessionId)).toEqual([ID, "33333333-cccc"]);
  });

  it("orders the picker by folder group and gives each item its group header", async () => {
    const other = path.join(home, "alpha", "other");
    const third = path.join(home, "alpha", "third");
    fs.mkdirSync(other);
    fs.mkdirSync(third);
    fs.utimesSync(session("33333333-cccc", other), 1, 1);
    session("55555555-eeee", third, [{ type: "user", timestamp: "2999-01-01T00:00:00.000Z", cwd: third, message: { content: "later" } }]);
    session(ID, proj);
    session("66666666-ffff", proj);
    const p = prompts();
    await resume(req({ prompts: p, days: 36500 }), quiet);
    const items = p.pickSession.mock.calls[0]![0];
    expect(items.map((i) => i.value.sessionId).sort()).toEqual([ID, "33333333-cccc", "55555555-eeee", "66666666-ffff"]);
    expect(items.map((i) => i.group)).toEqual([
      "── ~/alpha/webapp (current) ──",
      "── ~/alpha/webapp (current) ──",
      "── ~/alpha/third ──",
      "── ~/alpha/other ──",
    ]);
    expect(items.every((i) => !i.label.includes("~/alpha"))).toBe(true);
  });

  it("hard-links a renamed folder's session into the new folder without touching the original", async () => {
    const gone = path.join(home, "alpha", "old-name");
    const original = session(ID, gone);
    const before = fs.readFileSync(original, "utf8");
    const spawn = fakeSpawn();
    const p = prompts({ askFolder: vi.fn(async () => proj) });
    expect(await resume(req({ spawn: spawn as never, prompts: p }), quiet)).toBe(0);
    const link = path.join(bravoProjects, projectDirName(proj), `${ID}.jsonl`);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(false);
    expect(fs.statSync(link).ino).toBe(fs.statSync(original).ino);
    expect(fs.lstatSync(original).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(original, "utf8")).toBe(before);
    expect((spawn.mock.calls[0] as unknown as [string, string[], { cwd: string }])[2].cwd).toBe(proj);
  });

  it("falls back to a copy when hard-linking fails, and says so", async () => {
    const original = session(ID, path.join(home, "alpha", "old-name"));
    const spy = vi.spyOn(fs, "linkSync").mockImplementation(() => {
      throw Object.assign(new Error("x"), { code: "EXDEV" });
    });
    const out: string[] = [];
    const code = await resume(req({ prompts: prompts() }), { write: (s: string) => out.push(s) } as never);
    spy.mockRestore();
    expect(code).toBe(0);
    const copy = path.join(bravoProjects, projectDirName(proj), `${ID}.jsonl`);
    expect(fs.readFileSync(copy, "utf8")).toBe(fs.readFileSync(original, "utf8"));
    expect(fs.statSync(copy).ino).not.toBe(fs.statSync(original).ino);
    expect(out.join("")).toContain("copied the transcript");
  });

  it("rejects a new folder that does not exist and launches nothing", async () => {
    session(ID, path.join(home, "alpha", "old-name"));
    const spawn = fakeSpawn();
    const p = prompts({ askFolder: vi.fn(async () => path.join(home, "nope")) });
    expect(await resume(req({ spawn: spawn as never, prompts: p }), quiet)).toBe(1);
    expect(spawn).not.toHaveBeenCalled();
  });

  describe("session open in another window", () => {
    const open = (id: string, pid = 4242) => {
      const dir = path.join(home, "ids", "bravo", "sessions");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd: proj }));
    };
    const errors = () => {
      const lines: string[] = [];
      return { lines, stream: { write: (s: string) => lines.push(s) } as unknown as NodeJS.WriteStream };
    };

    it("warns, asks, and launches nothing when the answer is no", async () => {
      session(ID, proj);
      open(ID);
      const spawn = fakeSpawn();
      const p = prompts({ confirmResume: vi.fn(async () => false) });
      const e = errors();
      expect(await resume(req({ spawn: spawn as never, prompts: p, isAlive: () => true }), e.stream)).toBe(0);
      expect(p.confirmResume).toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(e.lines.join("")).toMatch(/warning: session 11111111 is open in another Claude window \(pid 4242, ~\/alpha\/webapp\)/);
    });

    it("launches when the answer is yes", async () => {
      session(ID, proj);
      open(ID);
      const spawn = fakeSpawn();
      await resume(req({ spawn: spawn as never, isAlive: () => true }), quiet);
      expect(spawn).toHaveBeenCalled();
    });

    it("--yes skips the question but still warns", async () => {
      session(ID, proj);
      open(ID);
      const spawn = fakeSpawn();
      const p = prompts();
      const e = errors();
      await resume(req({ spawn: spawn as never, prompts: p, yes: true, isAlive: () => true }), e.stream);
      expect(p.confirmResume).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalled();
      expect(e.lines.join("")).toContain("warning:");
    });

    it("prints the transcript, folder and command before launching", async () => {
      const file = session(ID, proj);
      const e = errors();
      await resume(req({ spawn: fakeSpawn() as never }), e.stream);
      const text = e.lines.join("");
      expect(text).toContain(`transcript: ~/${path.relative(home, file)}`);
      expect(text).toContain(`cwd: ${proj}`);
      expect(text).toMatch(new RegExp(`command: .*--resume.*${ID}`));
    });

    describe("background session", () => {
      const bg = () => {
        session(ID, proj);
        const dir = path.join(home, "ids", "bravo", "sessions");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "4242.json"), JSON.stringify({ pid: 4242, sessionId: ID, cwd: proj, kind: "bg", jobId: "11111111" }));
      };
      const calls = (spawn: ReturnType<typeof vi.fn>) => spawn.mock.calls.map((c) => [c[0], ...(c[1] as string[])].join(" "));

      it("stop: runs claude stop with the job id, then resumes, without the window question", async () => {
        bg();
        const spawn = fakeSpawn();
        const p = prompts({ backgroundAction: vi.fn(async () => "stop" as const) });
        expect(await resume(req({ spawn: spawn as never, prompts: p, isAlive: () => true }), quiet)).toBe(0);
        expect(p.backgroundAction).toHaveBeenCalledWith("11111111");
        expect(p.confirmResume).not.toHaveBeenCalled();
        const c = calls(spawn);
        expect(c[0]).toBe("claude stop 11111111");
        expect(c).toHaveLength(2);
        expect(c[1]).toContain(`--resume ${ID}`);
      });

      it("stop that fails resumes nothing", async () => {
        bg();
        const spawn = vi.fn(() => {
          const child = new EventEmitter();
          setImmediate(() => child.emit("close", 1, null));
          return child as never;
        });
        expect(await resume(req({ spawn: spawn as never, isAlive: () => true }), quiet)).toBe(1);
        expect(spawn).toHaveBeenCalledTimes(1);
      });

      it("stop with an unknown account stops nothing and reports the launch error", async () => {
        bg();
        const spawn = fakeSpawn();
        const e = errors();
        const p = prompts({ backgroundAction: vi.fn(async () => "stop" as const) });
        expect(await resume(req({ spawn: spawn as never, prompts: p, account: "nope", isAlive: () => true }), e.stream)).toBe(1);
        expect(spawn).not.toHaveBeenCalled();
        expect(e.lines.join("")).toContain("unknown account nope");
      });

      it("attach: runs claude attach and nothing else", async () => {
        bg();
        const spawn = fakeSpawn();
        const p = prompts({ backgroundAction: vi.fn(async () => "attach" as const) });
        await resume(req({ spawn: spawn as never, prompts: p, isAlive: () => true }), quiet);
        expect(calls(spawn)).toEqual(["claude attach 11111111"]);
        expect(p.pickAccount).not.toHaveBeenCalled();
      });

      it("cancel: runs nothing", async () => {
        bg();
        const spawn = fakeSpawn();
        const p = prompts({ backgroundAction: vi.fn(async () => "cancel" as const) });
        expect(await resume(req({ spawn: spawn as never, prompts: p, isAlive: () => true }), quiet)).toBe(0);
        expect(spawn).not.toHaveBeenCalled();
      });
    });

    it("a dead pid neither warns nor asks", async () => {
      session(ID, proj);
      open(ID);
      const p = prompts();
      const e = errors();
      await resume(req({ prompts: p, isAlive: () => false }), e.stream);
      expect(p.confirmResume).not.toHaveBeenCalled();
      expect(e.lines.join("")).not.toContain("warning:");
    });
  });

  it("needs a terminal", async () => {
    const out: string[] = [];
    const spawn = fakeSpawn();
    const code = await resume(req({ isTTY: false, spawn: spawn as never }), { write: (s: string) => out.push(s) } as never);
    expect(code).toBe(1);
    expect(out.join("")).toBe(
      "laneswap resume needs a terminal; use laneswap sessions list and laneswap run --account <name> -- --resume <id>\n",
    );
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("accountOptions", () => {
  const l = (over: Partial<Listed>) => ({ account: "bravo", stopped: null, ...over }) as Listed;
  it("last used first, marked", () => {
    expect(accountOptions(["alpha", "bravo"], l({})).map((i) => i.label)).toEqual(["bravo (last used)", "alpha"]);
  });
  it("another account first when the session hit the limit", () => {
    const stopped = { at: "t", lastMessage: "m" };
    expect(accountOptions(["alpha", "bravo"], l({ stopped })).map((i) => i.label)).toEqual(["alpha", "bravo (last used)"]);
  });
  it("no marker when the account is not an identity", () => {
    expect(accountOptions(["alpha"], l({ account: "abcdef12" })).map((i) => i.label)).toEqual(["alpha"]);
  });
  it("aligns the usage of each account, and says so when an account has none", () => {
    const nowMs = Date.parse("2026-12-02T15:00:00.000Z");
    const byIdentity = new Map([
      ["alpha", { identity: "alpha", fiveHour: { utilization: 0.42 }, sevenDay: { utilization: 0.18 }, observedAt: new Date(nowMs - 2 * 3_600_000).toISOString() }],
    ]);
    expect(accountOptions(["alpha", "bravo"], l({}), { byIdentity, nowMs })).toEqual([
      { label: "bravo (last used)  no usage data", value: "bravo" },
      { label: "alpha              5h 42%, 7d 18% (2h ago)", value: "alpha" },
    ]);
  });
});

describe("matches", () => {
  it("looks at title, first message and folders, ignoring case", () => {
    const l = { title: "Fix Login", firstUserText: "hello", cwds: ["/a/Billing"] } as Listed;
    expect(matches(l, "login")).toBe(true);
    expect(matches(l, "HELLO")).toBe(true);
    expect(matches(l, "billing")).toBe(true);
    expect(matches(l, "zzz")).toBe(false);
  });
});
