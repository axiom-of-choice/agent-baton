import { canonicalPath } from "../paths.js";
import type { ShimOp } from "../compile/types.js";
import type { Runner } from "./runner.js";

export type ShimReport = { applied: string[]; drift: string[]; errors: string[] };

type ProfileState = { categories: Record<string, boolean>; entries: Record<string, boolean> };
type PoolState = {
  identities: string[];
  preference: string;
  resumeOnLimit: boolean;
  compactBeforeLimit?: boolean; // agent-shim omits the key when the pool has no compact
  compactAtUtilisation?: number;
};
type State = {
  profiles: Map<string, ProfileState> | null;
  rules: Map<string, string> | null;
  pools: Map<string, PoolState> | null;
};

async function readList(runner: Runner, kind: string, errors: string[]): Promise<unknown[] | null> {
  const args = [kind, "list", "--json"];
  const res = await runner.run(args);
  if (res.code !== 0) {
    errors.push(`${args.join(" ")}: ${res.stderr}`);
    return null;
  }
  try {
    const data: unknown = JSON.parse(res.stdout);
    if (!Array.isArray(data)) throw new Error("not an array");
    return data;
  } catch (e) {
    errors.push(`${args.join(" ")}: cannot parse output (${String(e)})`);
    return null;
  }
}

async function readState(runner: Runner, errors: string[]): Promise<State> {
  const profiles = await readList(runner, "profile", errors);
  const rules = await readList(runner, "rule", errors);
  const pools = await readList(runner, "pool", errors);
  return {
    profiles: profiles && new Map(profiles.map((p: any) => [p.name, { categories: p.categories ?? {}, entries: p.entries ?? {} }])),
    rules: rules && new Map(rules.map((r: any) => [canonicalPath(r.path), r.configProfile])),
    pools: pools && new Map(pools.map((p: any) => [p.name, p])),
  };
}

// "key=true" -> { key: true }. Anything other than "true" counts as false.
function toMap(flags: string[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const f of flags) {
    const i = f.indexOf("=");
    out[f.slice(0, i)] = f.slice(i + 1) === "true";
  }
  return out;
}

function sameMap(a: Record<string, boolean>, b: Record<string, boolean>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => k in b && a[k] === b[k]);
}

function poolMatches(op: Extract<ShimOp, { kind: "pool" }>, cur: PoolState): boolean {
  const wantCompact = op.compactAt !== undefined;
  return (
    cur.identities.length === op.identities.length &&
    cur.identities.every((id, i) => id === op.identities[i]) &&
    cur.preference === "listed" &&
    cur.resumeOnLimit === true &&
    (cur.compactBeforeLimit ?? false) === wantCompact &&
    (!wantCompact || cur.compactAtUtilisation === op.compactAt)
  );
}

export async function syncShim(ops: ShimOp[], runner: Runner, opts: { check: boolean }): Promise<ShimReport> {
  const report: ShimReport = { applied: [], drift: [], errors: [] };
  const state = await readState(runner, report.errors);

  // Runs the commands of one op in order; stops at the first failure.
  async function exec(cmds: string[][]): Promise<void> {
    for (const args of cmds) {
      if (opts.check) {
        report.drift.push(`agent-shim ${args.join(" ")}`);
        continue;
      }
      const res = await runner.run(args);
      if (res.code !== 0) {
        report.errors.push(`${args.join(" ")}: ${res.stderr}`);
        return;
      }
      report.applied.push(`agent-shim ${args.join(" ")}`);
    }
  }

  for (const op of ops) {
    if (op.kind === "profile") {
      if (!state.profiles) continue;
      const cur = state.profiles.get(op.name);
      if (cur && sameMap(cur.categories, toMap(op.categories)) && sameMap(cur.entries, toMap(op.entries))) continue;
      const cmds: string[][] = [];
      if (cur) cmds.push(["profile", "remove", op.name, "--yes"]);
      cmds.push(["profile", "add", op.name]);
      if (op.categories.length || op.entries.length) {
        cmds.push([
          "profile", "set", op.name,
          ...op.categories.flatMap((c) => ["--category", c]),
          ...op.entries.flatMap((e) => ["--entry", e]),
        ]);
      }
      await exec(cmds);
    } else if (op.kind === "rule") {
      if (!state.rules) continue;
      const cur = state.rules.get(canonicalPath(op.path));
      if (cur === op.profile) continue;
      await exec([["rule", cur === undefined ? "add" : "set", op.path, "--config-profile", op.profile]]);
    } else if (op.kind === "pool") {
      if (!state.pools) continue;
      const cur = state.pools.get(op.name);
      if (cur && poolMatches(op, cur)) continue;
      const cmds: string[][] = [];
      if (cur) cmds.push(["pool", "remove", op.name, "--yes"]);
      cmds.push([
        "pool", "add", op.name,
        ...op.identities.flatMap((i) => ["--identity", i]),
        "--preference", "listed", "--resume-on-limit",
        ...(op.compactAt !== undefined ? ["--compact-before-limit", "--compact-at-utilisation", String(op.compactAt)] : []),
      ]);
      await exec(cmds);
    } else if (!opts.check) {
      await exec([["run", `@${op.identity}`, "--no-pause", "--version"]]);
    }
  }
  return report;
}

export type StaleShim = { rules: string[]; pools: string[]; profiles: string[]; errors: string[] };

const OWNED_PREFIX = "laneswap-";

// Pools and profiles named `laneswap-*` that `ops` do not produce, and the rules that point at them.
// Names without the prefix are never returned.
export async function staleShimObjects(ops: ShimOp[], runner: Runner): Promise<StaleShim> {
  const errors: string[] = [];
  const profiles = await readList(runner, "profile", errors);
  const rules = await readList(runner, "rule", errors);
  const pools = await readList(runner, "pool", errors);
  const wanted = new Set(ops.flatMap((op) => (op.kind === "profile" || op.kind === "pool" ? [op.name] : [])));
  const stale = (list: unknown[] | null): string[] =>
    (list ?? []).map((x: any) => String(x.name)).filter((n) => n.startsWith(OWNED_PREFIX) && !wanted.has(n));
  const stalePools = stale(pools);
  const staleProfiles = stale(profiles);
  const doomed = new Set([...stalePools, ...staleProfiles]);
  const staleRules = (rules ?? []).map((r: any) => ({ path: String(r.path), to: String(r.configProfile) })).filter((r) => doomed.has(r.to)).map((r) => r.path);
  return { rules: staleRules, pools: stalePools, profiles: staleProfiles, errors };
}

// Removes stale objects: rules first, then pools, then profiles. Stops at the first failure.
export async function pruneShimObjects(stale: StaleShim, runner: Runner): Promise<{ applied: string[]; errors: string[] }> {
  const cmds = [
    ...stale.rules.map((p) => ["rule", "remove", p, "--yes"]),
    ...stale.pools.map((n) => ["pool", "remove", n, "--yes"]),
    ...stale.profiles.map((n) => ["profile", "remove", n, "--yes"]),
  ];
  const applied: string[] = [];
  for (const args of cmds) {
    const res = await runner.run(args);
    if (res.code !== 0) return { applied, errors: [`${args.join(" ")}: ${res.stderr}`] };
    applied.push(`agent-shim ${args.join(" ")}`);
  }
  return { applied, errors: [] };
}
