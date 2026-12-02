import fs from "node:fs";
import path from "node:path";
import { currentIdentity, type HookIo } from "../handoff/hooks.js";
import { codexUsage } from "../usage/codex.js";
import { type AccountUsage, readUsage } from "../usage/shim.js";
import { formatAge, formatReset, percent, USAGE_MAX_AGE_MS, warning } from "../usage/warn.js";
import type { Runner } from "../shim/runner.js";
import type { Out } from "./handoff-note.js";
import { loadLanes } from "./lanes.js";
import { resolveConfigPath } from "./sync.js";

export type UsageRow = {
  lane: string;
  account: string;
  fiveHour: string;
  fiveHourReset: string;
  sevenDay: string;
  sevenDayReset: string;
  seen: string;
};

export type UsageRequest = {
  home: string;
  env: NodeJS.ProcessEnv;
  configPath?: string;
  refresh: boolean;
  json: boolean;
  makeRunner: (bin: string) => Runner;
  now: () => Date;
};

const readDirSync = (p: string): string[] => fs.readdirSync(p);
const readFileUtf8 = (p: string): string => fs.readFileSync(p, "utf8");

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const NO_DATA = { fiveHour: "-", fiveHourReset: "-", sevenDay: "-", sevenDayReset: "-" };

function identityRow(lane: string, identity: string, u: AccountUsage | undefined, nowMs: number): UsageRow {
  const base = { lane, account: identity, ...NO_DATA };
  if (!u) return { ...base, seen: "never" };
  return {
    ...base,
    fiveHour: u.fiveHour ? percent(u.fiveHour.utilization) : "-",
    fiveHourReset: u.fiveHour?.resetsAt ? formatReset("fiveHour", u.fiveHour.resetsAt) : "-",
    sevenDay: u.sevenDay ? percent(u.sevenDay.utilization) : "-",
    sevenDayReset: u.sevenDay?.resetsAt ? formatReset("sevenDay", u.sevenDay.resetsAt) : "-",
    seen: u.observedAt ? formatAge(u.observedAt, nowMs) : "never",
  };
}

const HEADER = ["lane", "account", "5h", "5h reset", "7d", "7d reset", "seen"];

function renderTable(rows: UsageRow[]): string[] {
  const cells = [HEADER, ...rows.map((r) => [r.lane, r.account, r.fiveHour, r.fiveHourReset, r.sevenDay, r.sevenDayReset, r.seen])];
  const widths = HEADER.map((_, i) => Math.max(...cells.map((c) => c[i]!.length)));
  return cells.map((c) => c.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd());
}

// `laneswap usage`: one row per lane and account, from a single agent-shim call.
export async function usage(req: UsageRequest): Promise<Out> {
  const loaded = loadLanes(resolveConfigPath(req.configPath, req.env, req.home), req.home);
  if (!loaded.ok) {
    if (loaded.kind === "config-invalid") return { lines: [`[invalid] ${loaded.path}: ${loaded.detail}`], exitCode: 2 };
    if (loaded.kind === "lanes-missing") return { lines: ['run "laneswap sync" first'], exitCode: 1 };
    return { lines: [`cannot read ${loaded.path}: ${loaded.detail}`], exitCode: 1 };
  }

  let byIdentity = new Map<string, AccountUsage>();
  if (loaded.lanes.some((l) => l.accounts.some((a) => a.kind === "subscription"))) {
    try {
      const all = await readUsage(req.makeRunner(loaded.config.agentShimBin), { refresh: req.refresh });
      byIdentity = new Map(all.map((u) => [u.identity, u]));
    } catch (err) {
      return { lines: [`laneswap usage: ${msg(err)}`], exitCode: 1 };
    }
  }

  const nowMs = req.now().getTime();
  const rows = loaded.lanes.flatMap((l) => [
    ...l.accounts.map((a): UsageRow =>
      a.kind === "subscription"
        ? identityRow(l.lane, a.identity, byIdentity.get(a.identity), nowMs)
        : { lane: l.lane, account: a.configDir, ...NO_DATA, seen: "profile" },
    ),
    ...(l.codexHome
      ? [identityRow(l.lane, "codex", { identity: "codex", ...codexUsage(l.codexHome, readDirSync, readFileUtf8) }, nowMs)]
      : []),
  ]);
  return { lines: req.json ? [JSON.stringify(rows)] : renderTable(rows), exitCode: 0 };
}

// Keys already warned, per session; `at` lets old sessions be dropped on write.
type WarnedFile = Record<string, { at: string; keys: string[] }>;
const SESSION_TTL_MS = 7 * 24 * 3_600_000;

function readWarned(file: string): WarnedFile {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as WarnedFile) : {};
  } catch {
    return {};
  }
}

function saveWarned(file: string, warned: WarnedFile, sessionId: string, key: string, now: Date): void {
  const keep = Object.fromEntries(Object.entries(warned).filter(([, v]) => now.getTime() - Date.parse(v.at) < SESSION_TTL_MS));
  keep[sessionId] = { at: now.toISOString(), keys: [...(keep[sessionId]?.keys ?? []), key] };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(keep));
  fs.renameSync(tmp, file);
}

// UserPromptSubmit hook. Prints a warning once per session and window; never fails the session.
export async function usageCheck(io: HookIo): Promise<void> {
  try {
    const identity = currentIdentity(io);
    if (identity === undefined) return;
    const payload: unknown = JSON.parse(await io.stdin());
    const sessionId = typeof (payload as { session_id?: unknown })?.session_id === "string" ? (payload as { session_id: string }).session_id : "unknown";

    const loaded = loadLanes(io.configPath, io.home);
    if (!loaded.ok) return;
    const [current] = await readUsage(io.makeRunner(loaded.config.agentShimBin), { identity });
    if (!current) return;

    const file = path.join(loaded.stateDir, "usage-warned.json");
    const warned = readWarned(file);
    const found = warning(current, {
      warnAt: loaded.config.usageWarnAt,
      nowMs: io.now().getTime(),
      maxAgeMs: USAGE_MAX_AGE_MS,
      warned: new Set(warned[sessionId]?.keys ?? []),
    });
    if (!found) return;
    io.stdout(
      JSON.stringify({
        systemMessage: found.text,
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: found.text },
      }),
    );
    saveWarned(file, warned, sessionId, found.key, io.now());
  } catch (err) {
    io.stderr(`laneswap usage check: ${msg(err)}\n`);
  }
}
