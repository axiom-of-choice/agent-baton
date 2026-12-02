import type { SpawnOptions } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type HookIo, handoffRead, type SpawnFn } from "../src/handoff/hooks.js";
import { renderStopped } from "../src/handoff/render.js";
import { projectDirName } from "../src/handoff/transcripts.js";
import { fakeRunner, type Runner } from "../src/shim/runner.js";

const fx = (n: string) => readFileSync(new URL(`./fixtures/transcripts/${n}`, import.meta.url), "utf8");
const stoppedFx = fx("stopped.jsonl");
const twoTurnsFx = fx("two-turns.jsonl");
const NOW = Date.parse("2026-11-23T17:00:00.000Z");
const SELF_ID = "22222222-2222-4222-8222-222222222222";
const STOPPED_AT = "2026-11-23T16:52:28.261Z";
const STOPPED_MSG = "API Error: Request rejected (429) · fake limit";

let tmp: string;
let out: string;
let err: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "laneswap-hooks-"));
  out = "";
  err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(tmp, { recursive: true, force: true });
});

async function laneswap(
  sub: "read",
  input: string,
  env: Record<string, string> = {},
  makeRunner: (bin: string) => Runner = () => fakeRunner({}),
) {
  out = "";
  err = "";
  await buildProgram({
    cwd: tmp,
    home: tmp,
    env: { LANESWAP_STATE_DIR: tmp, LANESWAP_CONFIG: join(tmp, "config.yaml"), ...env },
    stdin: async () => input,
    makeRunner,
  }).parseAsync(["node", "laneswap", "handoff", sub]);
}

describe("renderStopped", () => {
  it("is empty when nothing stopped", () => {
    expect(renderStopped([])).toBe("");
  });

  it("renders the exact text for two sessions", () => {
    const text = renderStopped([
      { sessionId: "a", transcriptPath: "/c1/projects/p/a.jsonl", configDir: "/c1", at: "2026-11-23T16:52:28.261Z", lastMessage: "m1" },
      { sessionId: "b", transcriptPath: "/c2/projects/p/b.jsonl", configDir: "/c2", at: "2026-11-23T15:00:00.000Z", lastMessage: "m2" },
    ]);
    expect(text).toBe(
      "laneswap handoff: 2 earlier session(s) in this folder stopped on a usage limit.\n" +
        "- 2026-11-23T16:52:28.261Z on /c1: m1\n" +
        "  transcript: /c1/projects/p/a.jsonl\n" +
        "- 2026-11-23T15:00:00.000Z on /c2: m2\n" +
        "  transcript: /c2/projects/p/b.jsonl\n" +
        "Read a transcript if you need its context before continuing.",
    );
  });
});

describe("laneswap handoff read", () => {
  let root: string;
  let proj: string;
  let cfgA: string;
  let cfgB: string;
  let state: string;

  const payload = (cwd: string, sessionId = SELF_ID) =>
    JSON.stringify({ session_id: sessionId, cwd, hook_event_name: "SessionStart", source: "startup" });

  function writeLanes(accounts: unknown[], dirs: string[] = [proj]) {
    writeFileSync(
      join(state, "lanes.json"),
      JSON.stringify([{ lane: "acme", dirs, accounts, agents: ["claude"] }]),
    );
  }

  function transcript(configDir: string, id: string, content: string): string {
    const dir = join(configDir, "projects", projectDirName(proj));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, content);
    utimesSync(file, NOW / 1000, NOW / 1000);
    return file;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    root = realpathSync(tmp);
    proj = join(root, "proj");
    cfgA = join(root, "cfgA");
    cfgB = join(root, "cfgB");
    state = join(root, "state");
    mkdirSync(proj);
    mkdirSync(state);
    writeFileSync(join(tmp, "config.yaml"), `source: ${root}\nlanesDir: lanes\nstateDir: ${state}\n`);
  });

  it("prints the notice for a stopped session in a profile folder", async () => {
    writeLanes([{ kind: "profile", configDir: cfgA }]);
    const file = transcript(cfgA, "stopped", stoppedFx);

    await laneswap("read", payload(proj));

    expect(out).toBe(
      `laneswap handoff: 1 earlier session(s) in this folder stopped on a usage limit.\n` +
        `- ${STOPPED_AT} on ${cfgA}: ${STOPPED_MSG}\n` +
        `  transcript: ${file}\n` +
        "Read a transcript if you need its context before continuing.\n",
    );
    expect(err).toBe("");
  });

  it("reads subscription transcripts from the identity directory", async () => {
    const identDir = join(root, "ident-i1");
    writeLanes([{ kind: "subscription", identity: "i1" }]);
    transcript(identDir, "stopped", stoppedFx);
    const runner = fakeRunner({
      "identity list --json": {
        code: 0,
        stdout: JSON.stringify([{ name: "i1", directory: identDir }]),
        stderr: "",
      },
    });

    await laneswap("read", payload(proj), {}, () => runner);

    expect(runner.calls).toEqual([["identity", "list", "--json"]]);
    expect(out).toContain(`on ${identDir}: ${STOPPED_MSG}`);
  });

  it("keeps profile sessions when identity list fails", async () => {
    writeLanes([
      { kind: "profile", configDir: cfgA },
      { kind: "subscription", identity: "i1" },
    ]);
    transcript(cfgA, "stopped", stoppedFx);
    const runner = fakeRunner({ "identity list --json": { code: 1, stdout: "", stderr: "boom" } });

    await laneswap("read", payload(proj), {}, () => runner);

    expect(out).toContain(`on ${cfgA}: ${STOPPED_MSG}`);
    expect(err).toContain("subscription transcripts skipped");
  });

  it("collects the stopped session from every profile of the lane", async () => {
    writeLanes([
      { kind: "profile", configDir: cfgA },
      { kind: "profile", configDir: cfgB },
    ]);
    transcript(cfgA, "stopped", stoppedFx);
    transcript(cfgB, "other", stoppedFx);

    await laneswap("read", payload(proj));

    expect(out).toContain("2 earlier session(s)");
    expect(out.match(/- /g)).toHaveLength(2);
  });

  it("excludes the session that is reading", async () => {
    writeLanes([{ kind: "profile", configDir: cfgA }]);
    transcript(cfgA, SELF_ID, stoppedFx);

    await laneswap("read", payload(proj, SELF_ID));

    expect(out).toBe("");
  });

  it("ignores a session that resumed and moved on", async () => {
    writeLanes([{ kind: "profile", configDir: cfgA }]);
    transcript(cfgA, "two-turns", twoTurnsFx);

    await laneswap("read", payload(proj));

    expect(out).toBe("");
  });

  it("prints nothing without lanes.json", async () => {
    transcript(cfgA, "stopped", stoppedFx);

    await laneswap("read", payload(proj));

    expect(out).toBe("");
    expect(err).toBe("");
  });

  it("prints nothing for a folder that no lane owns", async () => {
    writeLanes([{ kind: "profile", configDir: cfgA }]);
    transcript(cfgA, "stopped", stoppedFx);

    await laneswap("read", payload(join(root, "other")));

    expect(out).toBe("");
  });

  it("prints nothing without a config file", async () => {
    rmSync(join(tmp, "config.yaml"));
    writeLanes([{ kind: "profile", configDir: cfgA }]);
    transcript(cfgA, "stopped", stoppedFx);

    await laneswap("read", payload(proj));

    expect(out).toBe("");
    expect(err).toBe("");
  });

  it("reports bad input on stderr and prints nothing", async () => {
    await laneswap("read", "not json");

    expect(out).toBe("");
    expect(err).toContain("laneswap handoff read");
  });

  describe("background session sync", () => {
    const sessionsCfg = (mode: string) =>
      `source: ${root}\nlanesDir: lanes\nstateDir: ${state}\n` +
      (mode === "none"
        ? ""
        : `sessions:\n  mode: ${mode}\n` +
          (mode === "bucket"
            ? `  bucket:\n    endpoint: https://example.invalid\n    name: laneswap-sessions\n`
            : ""));

    type Spawned = { command: string; args: string[]; options: SpawnOptions; unref: ReturnType<typeof vi.fn> };
    let spawned: Spawned[];
    const fakeSpawn: SpawnFn = (command, args, options) => {
      const unref = vi.fn();
      spawned.push({ command, args, options, unref });
      return { unref };
    };

    function io(over: Partial<HookIo> = {}): HookIo {
      return {
        stdin: async () => payload(proj),
        stdout: (text) => (out += text),
        stderr: (text) => (err += text),
        env: {},
        home: root,
        now: () => new Date(NOW),
        configPath: join(root, "config.yaml"),
        makeRunner: () => fakeRunner({}),
        spawn: fakeSpawn,
        execPath: "/usr/local/bin/node",
        argv1: "/opt/laneswap/dist/cli.js",
        ...over,
      };
    }

    beforeEach(() => {
      spawned = [];
      writeLanes([{ kind: "profile", configDir: cfgA }]);
    });

    it("spawns a detached sync with the log file as stdout and stderr in bucket mode", async () => {
      writeFileSync(join(root, "config.yaml"), sessionsCfg("bucket"));
      transcript(cfgA, "stopped", stoppedFx);

      await handoffRead(io());

      expect(spawned).toHaveLength(1);
      const [call] = spawned;
      expect(call.command).toBe("/usr/local/bin/node");
      expect(call.args).toEqual(["/opt/laneswap/dist/cli.js", "sessions", "sync", "--quiet", "--timestamp"]);
      expect(call.options.detached).toBe(true);
      const stdio = call.options.stdio as unknown[];
      expect(stdio[0]).toBe("ignore");
      expect(typeof stdio[1]).toBe("number");
      expect(stdio[2]).toBe(stdio[1]);
      expect(call.unref).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(state, "sessions-sync.log"), "utf8")).toBe("");
    });

    it("appends to an existing sessions-sync.log", async () => {
      writeFileSync(join(root, "config.yaml"), sessionsCfg("bucket"));
      writeFileSync(join(state, "sessions-sync.log"), "earlier run\n");

      await handoffRead(io());

      expect(readFileSync(join(state, "sessions-sync.log"), "utf8")).toBe("earlier run\n");
    });

    it("does not spawn in syncthing mode", async () => {
      writeFileSync(join(root, "config.yaml"), sessionsCfg("syncthing"));

      await handoffRead(io());

      expect(spawned).toHaveLength(0);
    });

    it("does not spawn without a sessions block", async () => {
      writeFileSync(join(root, "config.yaml"), sessionsCfg("none"));

      await handoffRead(io());

      expect(spawned).toHaveLength(0);
      expect(err).toBe("");
    });

    it("does not spawn without a config file", async () => {
      rmSync(join(root, "config.yaml"));

      await handoffRead(io());

      expect(spawned).toHaveLength(0);
      expect(err).toBe("");
    });

    it("keeps the notice and writes the spawn error to stderr when spawn throws", async () => {
      writeFileSync(join(root, "config.yaml"), sessionsCfg("bucket"));
      const file = transcript(cfgA, "stopped", stoppedFx);

      await handoffRead(
        io({
          spawn: () => {
            throw new Error("EPERM");
          },
        }),
      );

      expect(out).toBe(
        `laneswap handoff: 1 earlier session(s) in this folder stopped on a usage limit.\n` +
          `- ${STOPPED_AT} on ${cfgA}: ${STOPPED_MSG}\n` +
          `  transcript: ${file}\n` +
          "Read a transcript if you need its context before continuing.\n",
      );
      expect(err).toBe("laneswap handoff read: sessions sync not started: EPERM\n");
    });

    it("keeps the output unchanged when the config is invalid", async () => {
      writeFileSync(join(root, "config.yaml"), sessionsCfg("bucket").replace("endpoint: https://example.invalid", "endpoint: not-a-url"));

      await handoffRead(io());

      expect(spawned).toHaveLength(0);
      expect(err).toContain("sessions sync not started");
    });
  });

  describe("account record", () => {
    const UUID_P = "aaaaaaaa-0000-4000-8000-000000000001";
    const UUID_B = "bbbbbbbb-0000-4000-8000-000000000002";

    const login = (dir: string, uuid: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
    };
    const identity = (name: string, uuid: string) => login(join(root, ".agent-shim", "identities", name), uuid);
    const launches = () =>
      readFileSync(join(state, "launches.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

    async function start(env: Record<string, string> = {}, stdin = payload(proj)) {
      await handoffRead({
        stdin: async () => stdin,
        stdout: () => {},
        stderr: (t) => (err += t),
        env,
        home: root,
        now: () => new Date(NOW),
        configPath: join(root, "config.yaml"),
        makeRunner: () => fakeRunner({}),
      });
    }

    beforeEach(() => writeLanes([{ kind: "profile", configDir: cfgA }]));

    it("names the identity whose directory is CLAUDE_CONFIG_DIR", async () => {
      identity("bravo", UUID_B);

      await start({ CLAUDE_CONFIG_DIR: join(root, ".agent-shim", "identities", "bravo") });

      expect(launches()).toEqual([
        { sessionId: SELF_ID, account: "bravo", at: new Date(NOW).toISOString(), source: "startup" },
      ]);
    });

    it("matches plain claude by the login in ~/.claude.json", async () => {
      identity("personal", UUID_P);
      writeFileSync(join(root, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: UUID_P } }));

      await start();

      expect(launches()[0].account).toBe("personal");
    });

    it("falls back to the directory for a profile without a Claude login", async () => {
      identity("personal", UUID_P);

      await start({ CLAUDE_CONFIG_DIR: join(root, ".claude-gcp") });

      expect(launches()[0].account).toBe("~/.claude-gcp");
    });

    it("does not break the hook when .claude.json is broken", async () => {
      mkdirSync(join(root, ".agent-shim", "identities", "x"), { recursive: true });
      writeFileSync(join(root, ".agent-shim", "identities", "x", ".claude.json"), "{nope");
      writeFileSync(join(root, ".claude.json"), "{nope");
      transcript(cfgA, "stopped", stoppedFx);

      await start();

      expect(launches()[0].account).toBe("~/.claude");
      expect(err).toBe("");
    });

    it("records nothing without a session id", async () => {
      await start({}, JSON.stringify({ cwd: proj }));

      expect(() => readFileSync(join(state, "launches.jsonl"))).toThrow();
    });
  });
});
