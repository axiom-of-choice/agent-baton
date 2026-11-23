import path from "node:path";
import { applyFiles } from "../apply/files.js";
import { compile } from "../compile/compile.js";
import type { Plan, ShimOp } from "../compile/types.js";
import { CompileError } from "../compile/validate.js";
import { loadInput } from "../manifest/load.js";
import { resolvePath } from "../paths.js";
import { realRunner, type Runner } from "../shim/runner.js";
import { syncShim } from "../shim/sync.js";

export type Mode = "sync" | "check";

export type RunOptions = {
  mode: Mode;
  configPath: string;
  home: string;
  makeRunner?: (bin: string) => Runner;
};

export type RunOutcome = { lines: string[]; exitCode: number };

export function resolveConfigPath(flag: string | undefined, env: NodeJS.ProcessEnv, home: string): string {
  return flag ?? env.BATON_CONFIG ?? path.join(home, ".config", "baton", "config.yaml");
}

// Drops the shim ops of every client whose subscription identity is absent, so no pool is created with a missing identity.
export function dropMissingIdentities(
  plan: Plan,
  present: Set<string>,
): { ops: ShimOp[]; missing: string[] } {
  const missing = new Set<string>();
  const droppedPools = new Set<string>();
  for (const c of plan.clients) {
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

async function listIdentities(runner: Runner): Promise<{ names: Set<string> } | { error: string }> {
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
    const input = loadInput({ configPath: opts.configPath, home });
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
  const files = applyFiles(plan.files, { check, stateDir });
  for (const p of files.created) lines.push(`[${check ? "would create" : "created"}] ${p}`);
  for (const p of files.updated) lines.push(`[${check ? "would update" : "updated"}] ${p}`);
  for (const c of files.conflicts) lines.push(`[conflict] ${c.path}: ${c.reason}`);

  const runner = (opts.makeRunner ?? realRunner)(bin);
  const errors: string[] = [];
  const drift: string[] = [];
  let missing: string[] = [];
  // No shim ops means no client has a subscription account: agent-shim has nothing to do, so don't call it.
  if (plan.shim.length > 0) {
    const ids = await listIdentities(runner);
    if ("error" in ids) {
      errors.push(ids.error);
    } else {
      const dropped = dropMissingIdentities(plan, ids.names);
      missing = dropped.missing;
      for (const i of missing) {
        lines.push(`[missing] identity ${i}: run "agent-shim identity add ${i}" then "agent-shim run @${i}" and /login`);
      }
      const shim = await syncShim(dropped.ops, runner, { check });
      for (const a of shim.applied) lines.push(`[shim] ${a}`);
      drift.push(...shim.drift);
      errors.push(...shim.errors);
    }
  }
  for (const d of drift) lines.push(`[drift] ${d}`);
  for (const e of errors) lines.push(`[error] ${e}`);

  const exitCode = check
    ? files.conflicts.length + drift.length + errors.length + missing.length > 0 ? 1 : 0
    : files.conflicts.length + errors.length > 0 ? 1 : 0;
  return { lines, exitCode };
}
