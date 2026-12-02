import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findStoppedSessions,
  projectDirName,
  stoppedSession,
} from "../src/handoff/transcripts.js";

const fx = (n: string) =>
  readFileSync(new URL(`./fixtures/transcripts/${n}`, import.meta.url), "utf8");
const stopped = fx("stopped.jsonl");
const twoTurns = fx("two-turns.jsonl");
const NOW = Date.parse("2026-11-23T17:00:00.000Z");
const CWD = "/T/a.b";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "laneswap-transcripts-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function put(cfg: string, id: string, content: string, mtimeMs?: number): string {
  const dir = join(tmp, cfg, "projects", projectDirName(CWD));
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${id}.jsonl`);
  writeFileSync(p, content);
  if (mtimeMs !== undefined) utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
  return p;
}
const lines = (s: string) => s.split("\n");

describe("projectDirName", () => {
  it("replaces . _ and space with a dash", () => {
    expect(projectDirName("/T/a.b")).toBe("-T-a-b");
    expect(projectDirName("/T/c_d")).toBe("-T-c-d");
    expect(projectDirName("/T/e f")).toBe("-T-e-f");
  });
});

describe("stoppedSession", () => {
  it("detects the stop fixture", () => {
    expect(stoppedSession(lines(stopped))).toEqual({
      at: "2026-11-23T16:52:28.261Z",
      lastMessage: "API Error: Request rejected (429) · fake limit",
    });
  });
  it("ignores a normal session", () => {
    expect(stoppedSession(lines(twoTurns))).toBeNull();
  });
  it("ignores a stop followed by a normal assistant entry", () => {
    const normal = twoTurns.split("\n").find((l) => l.includes('"type":"assistant"'))!;
    expect(stoppedSession([...lines(stopped), normal])).toBeNull();
  });
  it("skips non-JSON lines", () => {
    expect(stoppedSession(["garbage", ...lines(stopped), "{broken"])).not.toBeNull();
  });
});

describe("findStoppedSessions", () => {
  const base = { cwd: CWD, nowMs: NOW };

  it("finds the stop and skips the normal session", () => {
    const p = put("cfg", "s1", stopped);
    put("cfg", "s2", twoTurns);
    const r = findStoppedSessions({ ...base, configDirs: [join(tmp, "cfg")] });
    expect(r).toEqual([
      {
        sessionId: "s1",
        transcriptPath: p,
        configDir: join(tmp, "cfg"),
        at: "2026-11-23T16:52:28.261Z",
        lastMessage: "API Error: Request rejected (429) · fake limit",
      },
    ]);
  });

  it("skips old files", () => {
    put("cfg", "s1", stopped, NOW - 7 * 3600 * 1000);
    expect(findStoppedSessions({ ...base, configDirs: [join(tmp, "cfg")] })).toEqual([]);
  });

  it("skips a stop whose timestamp is outside the window", () => {
    put("cfg", "s1", stopped);
    const r = findStoppedSessions({
      ...base,
      nowMs: Date.parse("2026-11-24T17:00:00.000Z"),
      maxAgeMs: 3600 * 1000,
      configDirs: [join(tmp, "cfg")],
    });
    expect(r).toEqual([]);
  });

  it("honours excludeSessionId", () => {
    put("cfg", "s1", stopped);
    expect(
      findStoppedSessions({ ...base, configDirs: [join(tmp, "cfg")], excludeSessionId: "s1" }),
    ).toEqual([]);
  });

  it("returns two sessions from two configDirs, newest first", () => {
    const older = stopped.replaceAll("2026-11-23T16:52:28.261Z", "2026-11-23T16:40:00.000Z");
    put("a", "old", older);
    put("b", "new", stopped);
    const r = findStoppedSessions({ ...base, configDirs: [join(tmp, "a"), join(tmp, "b")] });
    expect(r.map((s) => s.sessionId)).toEqual(["new", "old"]);
  });

  it("keeps the most recent copy of a session id seen in two configDirs", () => {
    const older = stopped.replaceAll("2026-11-23T16:52:28.261Z", "2026-11-23T16:40:00.000Z");
    put("a", "same", older);
    put("b", "same", stopped);
    const r = findStoppedSessions({ ...base, configDirs: [join(tmp, "a"), join(tmp, "b")] });
    expect(r).toHaveLength(1);
    expect(r[0].configDir).toBe(join(tmp, "b"));
  });

  it("returns [] when the project folder does not exist", () => {
    expect(findStoppedSessions({ ...base, configDirs: [join(tmp, "none")] })).toEqual([]);
  });
});
