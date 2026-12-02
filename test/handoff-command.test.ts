import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { projectDirName } from "../src/handoff/transcripts.js";

const stoppedFx = readFileSync(new URL("./fixtures/transcripts/stopped.jsonl", import.meta.url), "utf8");
const NOW = Date.parse("2026-11-23T17:00:00.000Z");
const STOPPED_AT = "2026-11-23T16:52:28.261Z";
const STOPPED_MSG = "API Error: Request rejected (429) · fake limit";

let root: string;
let proj: string;
let cfgA: string;
let state: string;
let logs: string[];
let errs: string[];
let savedExitCode: typeof process.exitCode;

async function show(cwd: string, ...extra: string[]): Promise<void> {
  await buildProgram({
    cwd,
    home: root,
    env: { LANESWAP_CONFIG: join(root, "config.yaml") },
    stdin: async () => "",
  }).parseAsync(["node", "laneswap", "handoff", "show", ...extra]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  root = realpathSync(mkdtempSync(join(tmpdir(), "laneswap-show-")));
  proj = join(root, "proj");
  cfgA = join(root, "cfgA");
  state = join(root, "state");
  mkdirSync(proj);
  mkdirSync(state);
  writeFileSync(join(root, "config.yaml"), `source: ${root}\nlanesDir: lanes\nstateDir: ${state}\n`);
  writeFileSync(
    join(state, "lanes.json"),
    JSON.stringify([{ lane: "acme", dirs: [proj], accounts: [{ kind: "profile", configDir: cfgA }], agents: ["claude"] }]),
  );
  const dir = join(cfgA, "projects", projectDirName(proj));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "stopped.jsonl");
  writeFileSync(file, stoppedFx);
  utimesSync(file, NOW / 1000, NOW / 1000);

  logs = [];
  errs = [];
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => logs.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => errs.push(a.join(" ")));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.exitCode = savedExitCode;
  rmSync(root, { recursive: true, force: true });
});

describe("laneswap handoff show", () => {
  it("prints the stopped session for the current folder", async () => {
    await show(proj);

    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(`- ${STOPPED_AT} on ${cfgA}: ${STOPPED_MSG}`);
    expect(process.exitCode).toBeUndefined();
  });

  it("looks up --cwd instead of the current folder", async () => {
    await show(root, "--cwd", "proj");

    expect(logs[0]).toContain(`on ${cfgA}`);
  });

  it("exits 1 with a message when the folder has no stopped session", async () => {
    await show(root);

    expect(errs).toEqual([`no stopped sessions for ${root}`]);
    expect(logs).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});
