import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSummaryCache, type SummaryCache, saveSummaryCache } from "../src/sessions/summary-cache.js";
import type { SessionSummary } from "../src/sessions/summary.js";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "laneswap-cache-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("summary cache", () => {
  it("round-trips through save and load", () => {
    const file = path.join(tmp, "nested", "summary-cache.json");
    // Only the round trip matters here, not the summary's fields.
    const summary = { file: "/a.jsonl", sessionId: "a" } as unknown as SessionSummary;
    const cache: SummaryCache = new Map([["/a.jsonl", { size: 5, mtimeMs: 7, summary }]]);
    saveSummaryCache(file, cache);
    expect(loadSummaryCache(file)).toEqual(cache);
  });

  it("gives an empty cache for a missing or broken file", () => {
    expect(loadSummaryCache(path.join(tmp, "nope.json")).size).toBe(0);
    const bad = path.join(tmp, "bad.json");
    writeFileSync(bad, "{nope");
    expect(loadSummaryCache(bad).size).toBe(0);
  });

  it("gives an empty cache for another version", () => {
    const file = path.join(tmp, "v2.json");
    writeFileSync(file, JSON.stringify({ version: 2, entries: { "/a": { size: 1, mtimeMs: 1, summary: {} } } }));
    expect(loadSummaryCache(file).size).toBe(0);
  });
});
