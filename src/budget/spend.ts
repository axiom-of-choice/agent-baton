import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type Spend = { todayUsd: number; monthUsd: number };

type Session = { costUsd: number; atMs: number };

function readSession(file: string, mtimeMs: number): Session | undefined {
  let cost: number | undefined;
  let lastTs: number | undefined;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj !== "object" || obj === null) continue;
    const o = obj as Record<string, unknown>;
    if (typeof o.timestamp === "string") {
      const t = Date.parse(o.timestamp);
      if (!Number.isNaN(t)) lastTs = t;
    }
    if (o.type === "cost-state" && typeof o.totalCostUSD === "number") cost = o.totalCostUSD;
  }
  if (cost === undefined) return undefined;
  return { costUsd: cost, atMs: lastTs ?? mtimeMs };
}

/**
 * Spend of a Claude profile, read from `cost-state` lines in its transcripts.
 * Each session counts whole on the local day of its last timestamp (or the
 * file mtime when none). Uses the process time zone.
 */
export function spendFor(configDir: string, nowMs: number): Spend {
  const spend: Spend = { todayUsd: 0, monthUsd: 0 };
  const projects = join(configDir, "projects");
  if (!existsSync(projects)) return spend;

  const now = new Date(nowMs);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const sameMonth = (d: Date) => d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();

  for (const dir of readdirSync(projects, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const dirPath = join(projects, dir.name);
    for (const name of readdirSync(dirPath)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(dirPath, name);
      const st = statSync(file);
      if (!st.isFile() || st.mtimeMs < monthStart) continue;
      const s = readSession(file, st.mtimeMs);
      if (!s) continue;
      const d = new Date(s.atMs);
      if (!sameMonth(d)) continue;
      spend.monthUsd += s.costUsd;
      if (d.getDate() === now.getDate()) spend.todayUsd += s.costUsd;
    }
  }
  return spend;
}
