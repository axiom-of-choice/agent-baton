import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderNote } from "../plugin/baton/scripts/lib.mjs";

const writeScript = fileURLToPath(
  new URL("../plugin/baton/scripts/handoff-write.mjs", import.meta.url),
);
const readScript = fileURLToPath(
  new URL("../plugin/baton/scripts/handoff-read.mjs", import.meta.url),
);
const stopFailure = readFileSync(
  new URL("./fixtures/hooks/stopfailure.json", import.meta.url),
  "utf8",
);
const sessionStart = readFileSync(
  new URL("./fixtures/hooks/sessionstart.json", import.meta.url),
  "utf8",
);
const STOP_SESSION_ID = "008d412d-b155-41f4-980e-3f70d0136618";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "baton-hooks-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function run(script: string, input: string, extraEnv: Record<string, string> = {}) {
  const base: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete base.CLAUDE_CONFIG_DIR;
  delete base.AGENT_SHIM_IDENTITY;
  return spawnSync("node", [script], {
    input,
    encoding: "utf8",
    env: { ...base, BATON_STATE_DIR: tmp, ...extraEnv },
  });
}

function handoffFile(name: string) {
  return join(tmp, "handoff", name);
}

describe("handoff-write.mjs", () => {
  it("writes a note on rate_limit", () => {
    const result = run(writeScript, stopFailure, { CLAUDE_CONFIG_DIR: "/tmp/cfg" });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    const note = JSON.parse(readFileSync(handoffFile(`${STOP_SESSION_ID}.json`), "utf8"));
    expect(note).toMatchObject({
      sessionId: STOP_SESSION_ID,
      cwd: "/tmp/exp",
      transcriptPath: `/tmp/cfg/projects/-tmp-exp/${STOP_SESSION_ID}.jsonl`,
      error: "rate_limit",
      configDir: "/tmp/cfg",
      identity: null,
    });
    expect(Number.isNaN(Date.parse(note.at))).toBe(false);
  });

  it("writes nothing for other errors", () => {
    const payload = { ...JSON.parse(stopFailure), error: "server_error" };
    const result = run(writeScript, JSON.stringify(payload));

    expect(result.status).toBe(0);
    expect(existsSync(join(tmp, "handoff"))).toBe(false);
  });

  it("exits 0 and reports on invalid JSON", () => {
    const result = run(writeScript, "not json");

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("baton handoff-write");
    expect(existsSync(join(tmp, "handoff"))).toBe(false);
  });

  it("exits 0 and reports when the state dir cannot be created", () => {
    const blocker = join(tmp, "blocker");
    writeFileSync(blocker, "a file, not a folder");
    const result = run(writeScript, stopFailure, { BATON_STATE_DIR: blocker });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("baton handoff-write");
  });
});

describe("handoff-read.mjs", () => {
  it("prints the pending note once and marks it consumed", () => {
    expect(run(writeScript, stopFailure, { CLAUDE_CONFIG_DIR: "/tmp/cfg" }).status).toBe(0);
    const saved = JSON.parse(readFileSync(handoffFile(`${STOP_SESSION_ID}.json`), "utf8"));
    const expected = renderNote(saved);

    const first = run(readScript, sessionStart);
    expect(first.status).toBe(0);
    expect(first.stdout).toBe(`${expected}\n`);
    expect(first.stdout).toContain(`/tmp/cfg/projects/-tmp-exp/${STOP_SESSION_ID}.jsonl`);
    const after = JSON.parse(readFileSync(handoffFile(`${STOP_SESSION_ID}.json`), "utf8"));
    expect(after.consumed).toBe(true);

    const second = run(readScript, sessionStart);
    expect(second.status).toBe(0);
    expect(second.stdout).toBe("");
  });

  it("ignores notes from other folders", () => {
    const note = {
      sessionId: "22222222-2222-4222-8222-222222222222",
      cwd: "/tmp/other",
      transcriptPath: "/tmp/cfg/projects/-tmp-other/t.jsonl",
      error: "rate_limit",
      lastMessage: "API Error",
      configDir: null,
      identity: "acct-2",
      at: new Date().toISOString(),
    };
    const dir = join(tmp, "handoff");
    mkdirSync(dir);
    writeFileSync(join(dir, `${note.sessionId}.json`), JSON.stringify(note));

    const result = run(readScript, sessionStart);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    const after = JSON.parse(readFileSync(join(dir, `${note.sessionId}.json`), "utf8"));
    expect(after.consumed).toBeUndefined();
  });

  it("skips unreadable note files and still prints a valid one", () => {
    const dir = join(tmp, "handoff");
    mkdirSync(dir);
    writeFileSync(join(dir, "corrupt.json"), "{not json");
    const note = {
      sessionId: STOP_SESSION_ID,
      cwd: "/tmp/exp",
      transcriptPath: "/tmp/t.jsonl",
      error: "rate_limit",
      lastMessage: "API Error",
      configDir: null,
      identity: null,
      at: new Date().toISOString(),
    };
    writeFileSync(join(dir, `${STOP_SESSION_ID}.json`), JSON.stringify(note));

    const result = run(readScript, sessionStart);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${renderNote(note)}\n`);
  });

  it("exits 0 with no output when there is no state dir", () => {
    const result = run(readScript, sessionStart);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });
});
