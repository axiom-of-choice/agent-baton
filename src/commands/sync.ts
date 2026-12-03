import fs from "node:fs";
import path from "node:path";
import { applyFiles, isUnder } from "../apply/files.js";
import { compile } from "../compile/compile.js";
import type { FileOp, Plan, ShimOp } from "../compile/types.js";
import { CompileError } from "../compile/validate.js";
import { deviceName } from "../device.js";
import { loadInput } from "../manifest/load.js";
import { resolvePath } from "../paths.js";
import { realRunner, type Runner } from "../shim/runner.js";
import { pruneShimObjects, staleShimObjects, syncShim } from "../shim/sync.js";
import { realAsk, realIsTTY } from "../terminal.js";

export type Mode = "sync" | "check";

export type RunOptions = {
  mode: Mode;
  prune?: boolean; // sync only: remove stale laneswap-* pools, profiles and their rules
  configPath: string;
  home: string;
  makeRunner?: (bin: string) => Runner;
  // Injected in tests; defaults read the environment and the real terminal.
  device?: string;
  isTTY?: boolean;
  ask?: (prompt: string) => Promise<string>;
};

export type RunOutcome = { lines: string[]; exitCode: number };

export class ConfigMigrationError extends Error {}

export function resolveConfigPath(flag: string | undefined, env: NodeJS.ProcessEnv, home: string): string {
  if (flag) return flag;
  if (env.LANESWAP_CONFIG) return env.LANESWAP_CONFIG;
  if (env.BATON_CONFIG) throw new ConfigMigrationError("BATON_CONFIG is set: rename BATON_CONFIG to LANESWAP_CONFIG");
  const file = path.join(home, ".config", "laneswap", "config.yaml");
  if (!fs.existsSync(file) && fs.existsSync(path.join(home, ".config", "baton", "config.yaml"))) {
    throw new ConfigMigrationError("found ~/.config/baton/config.yaml: move ~/.config/baton to ~/.config/laneswap");
  }
  return file;
}

// Drops the shim ops of every lane whose subscription identity is absent, so no pool is created with a missing identity.
export function dropMissingIdentities(
  plan: Plan,
  present: Set<string>,
): { ops: ShimOp[]; missing: string[] } {
  const missing = new Set<string>();
  const droppedPools = new Set<string>();
  for (const c of plan.lanes) {
    if (!c.pool) continue;
    const absent = c.accounts.flatMap((a) => (a.kind === "subscription" && !present.has(a.identity) ? [a.identity] : []));
    if (absent.length === 0) continue;
    droppedPools.add(c.pool);
    for (const i of absent) missing.add(i);
  }
  const ops = plan.shim.filter((op) => {
    if (op.kind === "profile" || op.kind === "pool") return !droppedPools.has(op.name);
    if (op.kind === "rule") return !droppedPools.has(op.profile);
    return !missing.has(op.identity);
  });
  return { ops, missing: [...missing] };
}

// Checks each lane folder. In sync a missing one is created if the user says so; otherwise
// (or in check) it is reported, and the file ops inside it are dropped.
async function checkDirs(
  plan: Plan,
  opts: { check: boolean; isTTY: boolean; ask: (prompt: string) => Promise<string> },
): Promise<{ lines: string[]; files: FileOp[]; missing: number }> {
  const lines: string[] = [];
  const skipped: string[] = [];
  let missing = 0;
  const seen = new Set<string>();
  for (const c of plan.lanes) {
    for (const dir of c.dirs) {
      if (seen.has(dir) || fs.existsSync(dir)) continue;
      seen.add(dir);
      if (opts.check) {
        lines.push(`[missing dir] ${dir}`);
        missing++;
        skipped.push(dir);
      } else if (opts.isTTY && /^y(es)?$/i.test((await opts.ask(`create ${dir} for lane ${c.lane}? [y/N] `)).trim())) {
        fs.mkdirSync(dir, { recursive: true });
        lines.push(`[created dir] ${dir}`);
      } else {
        lines.push(`[skipped] ${dir}: does not exist`);
        skipped.push(dir);
      }
    }
  }
  const files = plan.files.filter((op) => !skipped.some((d) => isUnder(op.path, d)));
  return { lines, files, missing };
}

export async function listIdentities(runner: Runner): Promise<{ names: Set<string> } | { error: string }> {
  const res = await runner.run(["identity", "list", "--json"]);
  if (res.code !== 0) return { error: `identity list --json: ${res.stderr}` };
  try {
    const data: unknown = JSON.parse(res.stdout);
    if (!Array.isArray(data)) throw new Error("not an array");
    return { names: new Set(data.map((i: { name: string }) => i.name)) };
  } catch (e) {
    return { error: `identity list --json: cannot parse output (${String(e)})` };
  }
}

export async function runCommand(opts: RunOptions): Promise<RunOutcome> {
  const { home } = opts;
  const check = opts.mode === "check";
  let plan: Plan;
  let bin: string;
  let stateDir: string;
  try {
    const input = loadInput({ configPath: opts.configPath, home, device: opts.device ?? deviceName(process.env) });
    plan = compile(input);
    bin = input.config.agentShimBin;
    const source = resolvePath(input.config.source, { home, source: home });
    stateDir = resolvePath(input.config.stateDir, { home, source });
  } catch (err) {
    if (err instanceof CompileError) {
      return { lines: err.problems.map((p) => `[invalid] ${p}`), exitCode: 2 };
    }
    throw err;
  }

  const lines: string[] = [];
  const dirs = await checkDirs(plan, {
    check,
    isTTY: opts.isTTY ?? realIsTTY(),
    ask: opts.ask ?? realAsk,
  });
  lines.push(...dirs.lines);
  const files = applyFiles(dirs.files, { check, stateDir });
  for (const p of files.created) lines.push(`[${check ? "would create" : "created"}] ${p}`);
  for (const p of files.updated) lines.push(`[${check ? "would update" : "updated"}] ${p}`);
  for (const c of files.conflicts) lines.push(`[conflict] ${c.path}: ${c.reason}`);
  for (const w of plan.warnings) lines.push(`[warn] ${w}`);

  const runner = (opts.makeRunner ?? realRunner)(bin);
  const errors: string[] = [];
  const drift: string[] = [];
  let missing: string[] = [];
  // No shim ops means no lane has a subscription account: agent-shim has nothing to do, so don't call it.
  const stale: string[] = [];
  if (plan.shim.length > 0 || opts.prune) {
    const ids = await listIdentities(runner);
    if ("error" in ids) {
      errors.push(ids.error);
    } else {
      const dropped = dropMissingIdentities(plan, ids.names);
      missing = dropped.missing;
      for (const i of missing) {
        lines.push(`[missing] identity ${i}: run "laneswap login ${i}"`);
      }
      const shim = await syncShim(dropped.ops, runner, { check });
      for (const a of shim.applied) lines.push(`[shim] ${a}`);
      drift.push(...shim.drift);
      errors.push(...shim.errors);
      // Pools dropped for a missing identity still count as wanted, so prune never removes them.
      const found = await staleShimObjects(plan.shim, runner);
      errors.push(...found.errors.filter((e) => !errors.includes(e)));
      const hasStale = found.rules.length + found.pools.length + found.profiles.length > 0;
      if (hasStale && opts.prune && !check) {
        const pruned = await pruneShimObjects(found, runner);
        for (const a of pruned.applied) lines.push(`[pruned] ${a}`);
        errors.push(...pruned.errors);
      } else {
        const hint = check ? "" : " (run laneswap sync --prune to remove)";
        for (const p of found.rules) stale.push(`[stale] rule ${p}${hint}`);
        for (const n of found.pools) stale.push(`[stale] pool ${n}${hint}`);
        for (const n of found.profiles) stale.push(`[stale] profile ${n}${hint}`);
      }
    }
  }
  lines.push(...stale);
  for (const d of drift) lines.push(`[drift] ${d}`);
  for (const e of errors) lines.push(`[error] ${e}`);

  if (check && lines.length === 0) lines.push("ok");
  const exitCode = check
    ? files.conflicts.length + drift.length + errors.length + missing.length + dirs.missing > 0 ? 1 : 0
    : files.conflicts.length + errors.length > 0 ? 1 : 0;
  return { lines, exitCode };
}
