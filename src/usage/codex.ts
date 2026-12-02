import path from "node:path";
import type { AccountUsage, WindowUsage } from "./shim.js";

export type CodexUsage = Omit<AccountUsage, "identity">;

const FIVE_HOUR_MINUTES = 300;
const SEVEN_DAY_MINUTES = 10080;
// Codex writes one folder per day; the newest rollouts are in the last of them.
const DAY_FOLDERS = 2;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function list(readDir: (p: string) => string[], dir: string): string[] {
  try {
    return readDir(dir).sort().reverse();
  } catch {
    return [];
  }
}

// Newest first: <sessions>/YYYY/MM/DD folders.
function latestDays(sessions: string, readDir: (p: string) => string[]): string[] {
  const days: string[] = [];
  for (const y of list(readDir, sessions)) {
    for (const m of list(readDir, path.join(sessions, y))) {
      for (const d of list(readDir, path.join(sessions, y, m))) {
        days.push(path.join(sessions, y, m, d));
        if (days.length === DAY_FOLDERS) return days;
      }
    }
  }
  return days;
}

function parseWindow(raw: unknown): { minutes: number; window: WindowUsage } | undefined {
  if (!isRecord(raw) || typeof raw.used_percent !== "number" || typeof raw.window_minutes !== "number") return undefined;
  const resetsAt = typeof raw.resets_at === "number" ? new Date(raw.resets_at * 1000).toISOString() : undefined;
  return { minutes: raw.window_minutes, window: { utilization: raw.used_percent / 100, ...(resetsAt ? { resetsAt } : {}) } };
}

function fromRollout(text: string): CodexUsage | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry: unknown;
    try {
      entry = JSON.parse(lines[i]!);
    } catch {
      continue;
    }
    const limits = isRecord(entry) && isRecord(entry.payload) ? entry.payload.rate_limits : undefined;
    if (!isRecord(limits) || typeof (entry as { timestamp?: unknown }).timestamp !== "string") continue;
    const out: CodexUsage = { observedAt: (entry as { timestamp: string }).timestamp };
    for (const raw of [limits.primary, limits.secondary]) {
      const w = parseWindow(raw);
      if (w?.minutes === FIVE_HOUR_MINUTES) out.fiveHour = w.window;
      else if (w?.minutes === SEVEN_DAY_MINUTES) out.sevenDay = w.window;
    }
    if (out.fiveHour || out.sevenDay) return out;
  }
  return undefined;
}

// Usage of the lane's Codex account, from the newest rollout that has a rate_limits line.
// Only sessions Codex has written are visible, so a lane that never ran has none.
export function codexUsage(
  codexHome: string,
  readDir: (p: string) => string[],
  readFile: (p: string) => string,
): CodexUsage {
  for (const day of latestDays(path.join(codexHome, "sessions"), readDir)) {
    for (const name of list(readDir, day).filter((n) => n.startsWith("rollout-") && n.endsWith(".jsonl"))) {
      let text: string;
      try {
        text = readFile(path.join(day, name));
      } catch {
        continue;
      }
      const found = fromRollout(text);
      if (found) return found;
    }
  }
  return {};
}
