import fs from "node:fs";
import path from "node:path";
import type { SessionSummary } from "./summary.js";

export type CacheEntry = { size: number; mtimeMs: number; summary: SessionSummary };
/** Keyed by the transcript path as `listSessions` sees it. */
export type SummaryCache = Map<string, CacheEntry>;

const VERSION = 1;

/** Never throws: a missing, broken or other-version file gives an empty cache. */
export function loadSummaryCache(file: string): SummaryCache {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data?.version !== VERSION || typeof data.entries !== "object" || data.entries === null) return new Map();
    return new Map(Object.entries(data.entries as Record<string, CacheEntry>));
  } catch {
    return new Map();
  }
}

export function saveSummaryCache(file: string, cache: SummaryCache): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, entries: Object.fromEntries(cache) }));
  fs.renameSync(tmp, file);
}
