import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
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
  tmp = mkdtempSync(join(tmpdir(), "baton-hooks-"));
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

async function baton(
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
    env: { BATON_STATE_DIR: tmp, BATON_CONFIG: join(tmp, "config.yaml"), ...env },
    stdin: async () => input,
    makeRunner,
  }).parseAsync(["node", "baton", "handoff", sub]);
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
      "baton handoff: 2 earlier session(s) in this folder stopped on a usage limit.\n" +
        "- 2026-11-23T16:52:28.261Z on /c1: m1\n" +
        "  transcript: /c1/projects/p/a.jsonl\n" +
        "- 2026-11-23T15:00:00.000Z on /c2: m2\n" +
        "  transcript: /c2/projects/p/b.jsonl\n" +
        "Read a transcript if you need its context before continuing.",
    );
  });
});

describe("baton handoff read", () => {
  let root: string;
  let proj: string;
  let cfgA: string;
  let cfgB: string;
  let state: string;

  const payload = (cwd: string, sessionId = SELF_ID) =>
    JSON.stringify({ session_id: sessionId, cwd, hook_event_name: "SessionStart", source: "startup" });

  function writeClients(accounts: unknown[], dirs: string[] = [proj]) {
    writeFileSync(
      join(state, "clients.json"),
      JSON.stringify([{ client: "acme", dirs, accounts, agents: ["claude"] }]),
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
    writeFileSync(join(tmp, "config.yaml"), `source: ${root}\nclientsDir: clients\nstateDir: ${state}\n`);
  });

  it("prints the notice for a stopped session in a profile folder", async () => {
    writeClients([{ kind: "profile", configDir: cfgA }]);
    const file = transcript(cfgA, "stopped", stoppedFx);

    await baton("read", payload(proj));

    expect(out).toBe(
      `baton handoff: 1 earlier session(s) in this folder stopped on a usage limit.\n` +
        `- ${STOPPED_AT} on ${cfgA}: ${STOPPED_MSG}\n` +
        `  transcript: ${file}\n` +
        "Read a transcript if you need its context before continuing.\n",
    );
    expect(err).toBe("");
  });

  it("reads subscription transcripts from the identity directory", async () => {
    const identDir = join(root, "ident-i1");
    writeClients([{ kind: "subscription", identity: "i1" }]);
    transcript(identDir, "stopped", stoppedFx);
    const runner = fakeRunner({
      "identity list --json": {
        code: 0,
        stdout: JSON.stringify([{ name: "i1", directory: identDir }]),
        stderr: "",
      },
    });

    await baton("read", payload(proj), {}, () => runner);

    expect(runner.calls).toEqual([["identity", "list", "--json"]]);
    expect(out).toContain(`on ${identDir}: ${STOPPED_MSG}`);
  });

  it("keeps profile sessions when identity list fails", async () => {
    writeClients([
      { kind: "profile", configDir: cfgA },
      { kind: "subscription", identity: "i1" },
    ]);
    transcript(cfgA, "stopped", stoppedFx);
    const runner = fakeRunner({ "identity list --json": { code: 1, stdout: "", stderr: "boom" } });

    await baton("read", payload(proj), {}, () => runner);

    expect(out).toContain(`on ${cfgA}: ${STOPPED_MSG}`);
    expect(err).toContain("subscription transcripts skipped");
  });

  it("collects the stopped session from every profile of the client", async () => {
    writeClients([
      { kind: "profile", configDir: cfgA },
      { kind: "profile", configDir: cfgB },
    ]);
    transcript(cfgA, "stopped", stoppedFx);
    transcript(cfgB, "other", stoppedFx);

    await baton("read", payload(proj));

    expect(out).toContain("2 earlier session(s)");
    expect(out.match(/- /g)).toHaveLength(2);
  });

  it("excludes the session that is reading", async () => {
    writeClients([{ kind: "profile", configDir: cfgA }]);
    transcript(cfgA, SELF_ID, stoppedFx);

    await baton("read", payload(proj, SELF_ID));

    expect(out).toBe("");
  });

  it("ignores a session that resumed and moved on", async () => {
    writeClients([{ kind: "profile", configDir: cfgA }]);
    transcript(cfgA, "two-turns", twoTurnsFx);

    await baton("read", payload(proj));

    expect(out).toBe("");
  });

  it("prints nothing without clients.json", async () => {
    transcript(cfgA, "stopped", stoppedFx);

    await baton("read", payload(proj));

    expect(out).toBe("");
    expect(err).toBe("");
  });

  it("prints nothing for a folder that no client owns", async () => {
    writeClients([{ kind: "profile", configDir: cfgA }]);
    transcript(cfgA, "stopped", stoppedFx);

    await baton("read", payload(join(root, "other")));

    expect(out).toBe("");
  });

  it("prints nothing without a config file", async () => {
    rmSync(join(tmp, "config.yaml"));
    writeClients([{ kind: "profile", configDir: cfgA }]);
    transcript(cfgA, "stopped", stoppedFx);

    await baton("read", payload(proj));

    expect(out).toBe("");
    expect(err).toBe("");
  });

  it("reports bad input on stderr and prints nothing", async () => {
    await baton("read", "not json");

    expect(out).toBe("");
    expect(err).toContain("baton handoff read");
  });
});
