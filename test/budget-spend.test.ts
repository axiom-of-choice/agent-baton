import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spendFor } from "../src/budget/spend.js";

const fixture = join(import.meta.dirname, "fixtures/transcripts/two-turns.jsonl");
const FIXTURE_COST = 0.00028000000000000003; // last cost-state in the fixture

// Local-time "now": 15 Nov 2026, 10:00.
const now = new Date(2026, 10, 15, 10).getTime();

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "laneswap-spend-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Copy the fixture with every ISO timestamp rewritten to `at`; set mtime to `mtime`. */
function session(name: string, at: Date, mtime: Date = at, project = "-proj"): string {
  const folder = join(dir, "projects", project);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name);
  const text = readFileSync(fixture, "utf8").replace(
    /"timestamp":"[^"]*"/g,
    `"timestamp":"${at.toISOString()}"`,
  );
  writeFileSync(file, text);
  utimesSync(file, mtime, mtime);
  return file;
}

describe("spendFor", () => {
  it("counts a session from today in both totals", () => {
    session("a.jsonl", new Date(2026, 10, 15, 9));
    const s = spendFor(dir, now);
    expect(s.todayUsd).toBeCloseTo(FIXTURE_COST, 12);
    expect(s.monthUsd).toBeCloseTo(FIXTURE_COST, 12);
  });

  it("uses the last cost-state, not the sum", () => {
    session("a.jsonl", new Date(2026, 10, 15, 9));
    expect(spendFor(dir, now).todayUsd).toBeLessThan(0.0003);
  });

  it("counts a session from another day of the month only in monthUsd", () => {
    session("a.jsonl", new Date(2026, 10, 3, 12));
    expect(spendFor(dir, now)).toEqual({ todayUsd: 0, monthUsd: FIXTURE_COST });
  });

  it("ignores a session from the previous month", () => {
    session("a.jsonl", new Date(2026, 9, 31, 23), new Date(2026, 10, 15, 9));
    expect(spendFor(dir, now)).toEqual({ todayUsd: 0, monthUsd: 0 });
  });

  it("skips a file with an old mtime without reading it", () => {
    // Content says today; only the mtime check can exclude it.
    session("a.jsonl", new Date(2026, 10, 15, 9), new Date(2026, 9, 20));
    expect(spendFor(dir, now)).toEqual({ todayUsd: 0, monthUsd: 0 });
  });

  it("sums sessions across files and project folders", () => {
    session("a.jsonl", new Date(2026, 10, 15, 9), undefined, "-p1");
    session("b.jsonl", new Date(2026, 10, 15, 1), undefined, "-p2");
    session("c.jsonl", new Date(2026, 10, 2, 1), undefined, "-p2");
    const s = spendFor(dir, now);
    expect(s.todayUsd).toBeCloseTo(2 * FIXTURE_COST, 12);
    expect(s.monthUsd).toBeCloseTo(3 * FIXTURE_COST, 12);
  });

  it("attributes the session to the day of its last timestamp", () => {
    // Starts the day before, ends today: counts today.
    const file = session("a.jsonl", new Date(2026, 10, 14, 23, 50));
    const lines = readFileSync(file, "utf8").split("\n");
    const end = new Date(2026, 10, 15, 0, 5).toISOString();
    const last = lines.map((l, i) => [l, i] as const).filter(([l]) => l.includes('"timestamp"')).at(-1)![1];
    lines[last] = lines[last]!.replace(/"timestamp":"[^"]*"/, `"timestamp":"${end}"`);
    writeFileSync(file, lines.join("\n"));
    expect(spendFor(dir, now).todayUsd).toBeCloseTo(FIXTURE_COST, 12);
  });

  it("falls back to mtime when no line has a timestamp", () => {
    const file = session("a.jsonl", new Date(2026, 10, 15, 9));
    const noTs = readFileSync(file, "utf8").replace(/"timestamp":"[^"]*"/g, '"x":1');
    writeFileSync(file, noTs);
    const at = new Date(2026, 10, 15, 9);
    utimesSync(file, at, at);
    expect(spendFor(dir, now).todayUsd).toBeCloseTo(FIXTURE_COST, 12);
    const earlier = new Date(2026, 10, 4, 9);
    utimesSync(file, earlier, earlier);
    expect(spendFor(dir, now)).toEqual({ todayUsd: 0, monthUsd: FIXTURE_COST });
  });

  it("ignores non-JSON lines and files without cost-state", () => {
    const file = session("a.jsonl", new Date(2026, 10, 15, 9));
    writeFileSync(file, "not json\n" + readFileSync(file, "utf8") + "\n{broken\n");
    const noCost = join(dir, "projects", "-proj", "b.jsonl");
    writeFileSync(noCost, '{"type":"user","timestamp":"2026-11-15T10:00:00.000Z"}\n');
    expect(spendFor(dir, now).todayUsd).toBeCloseTo(FIXTURE_COST, 12);
  });

  it("returns zeros when there is no projects folder or it is empty", () => {
    expect(spendFor(dir, now)).toEqual({ todayUsd: 0, monthUsd: 0 });
    mkdirSync(join(dir, "projects"));
    expect(spendFor(dir, now)).toEqual({ todayUsd: 0, monthUsd: 0 });
  });
});
