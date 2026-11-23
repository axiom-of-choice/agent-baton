import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import type { HandoffNote } from "../plugin/baton/scripts/lib.mjs";

const NOW = Date.parse("2026-11-23T12:00:00.000Z");
const note = (over: Partial<HandoffNote>): HandoffNote => ({
  sessionId: "s",
  cwd: "/work/alpha",
  transcriptPath: "/cfg/projects/-work-alpha/s.jsonl",
  error: "rate_limit",
  lastMessage: "API Error: 429",
  configDir: "/cfg",
  identity: null,
  at: "2026-11-23T11:00:00.000Z",
  ...over,
});

let root: string;
let cwd: string;
let stateRoot: string;
let logs: string[];
let errs: string[];
let savedExitCode: typeof process.exitCode;

function writeNote(name: string, value: HandoffNote): void {
  const dir = path.join(stateRoot, "handoff");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(value));
}

async function baton(...args: string[]): Promise<void> {
  await buildProgram({ cwd, home: root, env: { BATON_STATE_DIR: stateRoot } }).parseAsync(["node", "baton", ...args]);
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "baton-handoff-")));
  cwd = path.join(root, "alpha");
  stateRoot = path.join(root, "state");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  cwd = fs.realpathSync(cwd);
  logs = [];
  errs = [];
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => logs.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => errs.push(a.join(" ")));
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  process.exitCode = savedExitCode;
});

describe("baton handoff list", () => {
  it("exits 0 with no output when the handoff folder is missing", async () => {
    await baton("handoff", "list");
    expect(logs).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it("prints one line per note, newest first, with pending or consumed", async () => {
    writeNote("old", note({ at: "2026-11-23T09:00:00.000Z", identity: "acct-a" }));
    writeNote("new", note({ at: "2026-11-23T11:00:00.000Z", consumed: true }));
    await baton("handoff", "list");
    expect(logs).toEqual([
      "2026-11-23T11:00:00.000Z  /work/alpha  /cfg  consumed",
      "2026-11-23T09:00:00.000Z  /work/alpha  acct-a  pending",
    ]);
  });

  it("skips unreadable note files", async () => {
    writeNote("good", note({}));
    fs.writeFileSync(path.join(stateRoot, "handoff", "bad.json"), "{not json");
    await baton("handoff", "list");
    expect(logs).toHaveLength(1);
  });
});

describe("baton handoff show", () => {
  it("prints the rendered note for the folder without consuming it", async () => {
    writeNote("a", note({ cwd, at: "2026-11-23T11:00:00.000Z" }));
    await baton("handoff", "show");
    expect(logs).toEqual([
      `baton handoff: the previous session in this folder stopped at 2026-11-23T11:00:00.000Z (rate_limit) on /cfg.\n` +
        `Its transcript is /cfg/projects/-work-alpha/s.jsonl. Last message: API Error: 429\n` +
        "Read that transcript if you need the earlier context before continuing.",
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(stateRoot, "handoff", "a.json"), "utf8")).consumed).toBeUndefined();
  });

  it("looks up --cwd instead of the current folder", async () => {
    const other = path.join(root, "other");
    fs.mkdirSync(other);
    writeNote("a", note({ cwd: fs.realpathSync(other), at: "2026-11-23T11:00:00.000Z" }));
    await baton("handoff", "show", "--cwd", other);
    expect(logs).toHaveLength(1);
    expect(process.exitCode).toBe(0);
  });

  it("exits 1 with a message when no pending note exists", async () => {
    writeNote("a", note({ cwd: "/elsewhere" }));
    await baton("handoff", "show");
    expect(errs).toEqual([`no pending handoff for ${cwd}`]);
    expect(logs).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});
