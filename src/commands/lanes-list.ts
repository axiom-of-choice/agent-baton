import { tilde } from "./sessions.js";
import { loadLanes } from "./lanes.js";
import type { Out } from "./handoff-note.js";

export type LanesListRequest = { configPath: string; home: string; json: boolean };

export type LaneRow = { lane: string; agents: string[]; accounts: string[]; dirs: string[]; pool: string | undefined };

export function renderTable(header: string[], rows: string[][]): string[] {
  const cells = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...cells.map((c) => c[i]!.length)));
  return cells.map((c) => c.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd());
}

// Shared by `lanes` and `account list`: turns a failed loadLanes into the command output.
export function loadFailure(loaded: Extract<ReturnType<typeof loadLanes>, { ok: false }>): Out {
  if (loaded.kind === "config-invalid") return { lines: [`[invalid] ${loaded.path}: ${loaded.detail}`], exitCode: 2 };
  if (loaded.kind === "lanes-missing") return { lines: ['run "laneswap sync" first'], exitCode: 1 };
  return { lines: [`cannot read ${loaded.path}: ${loaded.detail}`], exitCode: 1 };
}

// `laneswap lanes`: one row per lane in lanes.json, for this device.
export function lanesList(req: LanesListRequest): Out {
  const loaded = loadLanes(req.configPath, req.home);
  if (!loaded.ok) return loadFailure(loaded);
  const rows: LaneRow[] = loaded.lanes.map((l) => ({
    lane: l.lane,
    agents: l.agents,
    accounts: l.accounts.map((a) => (a.kind === "subscription" ? a.identity : tilde(a.configDir, req.home))),
    dirs: l.dirs.map((d) => tilde(d, req.home)),
    pool: l.pool,
  }));
  if (req.json) return { lines: [JSON.stringify(rows)], exitCode: 0 };
  const table = rows.map((r) => [r.lane, r.agents.join(","), r.accounts.join(", "), r.dirs.join(", "), r.pool ?? "-"]);
  return { lines: renderTable(["lane", "agents", "accounts", "dirs", "pool"], table), exitCode: 0 };
}
