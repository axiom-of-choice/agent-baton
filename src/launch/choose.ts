import type { ResolvedAccount, ResolvedLane } from "../compile/types.js";
import type { Runner } from "../shim/runner.js";
import type { Spend } from "../budget/spend.js";
import { readUsage } from "../usage/shim.js";
import { shortUsage } from "../usage/warn.js";

// Never calls the runner: --account if given, else the first account.
export function pickWithoutProbe(lane: ResolvedLane, accountIndex?: number): { account: ResolvedAccount; note?: string } {
  const accounts = lane.accounts;
  if (accountIndex !== undefined) {
    const account = Number.isInteger(accountIndex) ? accounts[accountIndex - 1] : undefined;
    if (!account) {
      throw new Error(`account ${accountIndex} does not exist for ${lane.lane}; it has ${accounts.length}`);
    }
    return { account };
  }
  const first = accounts[0];
  if (!first) throw new Error(`lane ${lane.lane} has no accounts`);
  return { account: first };
}

export type AccountOption = {
  index: number; // 1-based, as --account; 0 is "wait for the pool"
  account: ResolvedAccount;
  label: string;
  blocked?: string;
};

export type Decision =
  | { kind: "go"; account: ResolvedAccount; waitForPool?: boolean }
  | { kind: "ask"; reason: string; options: AccountOption[] };

type ProfileAccount = Extract<ResolvedAccount, { kind: "profile" }>;

function overBudget(a: ProfileAccount, s: Spend): string | undefined {
  const b = a.budget;
  if (!b) return undefined;
  if (s.todayUsd >= b.dailyUsd) return "over daily budget";
  if (b.monthlyUsd !== undefined && s.monthUsd >= b.monthlyUsd) return "over monthly budget";
  return undefined;
}

function profileLabel(a: ProfileAccount, s: Spend): string {
  const usd = (n: number) => n.toFixed(2);
  const b = a.budget;
  if (!b) return `${a.configDir}  pay per token  no budget set  today $${usd(s.todayUsd)}`;
  let label = `${a.configDir}  pay per token  today $${usd(s.todayUsd)} of $${usd(b.dailyUsd)}`;
  if (b.monthlyUsd !== undefined) label += `, month $${usd(s.monthUsd)} of $${usd(b.monthlyUsd)}`;
  return label;
}

function buildOptions(lane: ResolvedLane, spend: (configDir: string) => Spend, poolLabel?: string): AccountOption[] {
  const options: AccountOption[] = [];
  lane.accounts.forEach((account, i) => {
    if (account.kind !== "profile") return;
    const s = spend(account.configDir);
    const option: AccountOption = { index: i + 1, account, label: profileLabel(account, s) };
    const blocked = overBudget(account, s);
    if (blocked) option.blocked = blocked;
    options.push(option);
  });
  const firstSub = lane.accounts.find((a) => a.kind === "subscription");
  if (lane.pool && firstSub) {
    options.push({ index: 0, account: firstSub, label: poolLabel ?? `wait for pool ${lane.pool}` });
  }
  return options;
}

// Stored usage of the pool members, never refreshed. A failed read keeps the plain label.
async function poolLabel(lane: ResolvedLane, runner: Runner, nowMs: number): Promise<string | undefined> {
  if (!lane.pool) return undefined;
  try {
    const byIdentity = new Map((await readUsage(runner, {})).map((u) => [u.identity, u]));
    const members = lane.accounts.flatMap((a) =>
      a.kind === "subscription" ? [`${a.identity} ${shortUsage(byIdentity.get(a.identity), nowMs, { resets: true })}`] : [],
    );
    return `wait for pool ${lane.pool}: ${members.join("; ")}`;
  } catch {
    return undefined;
  }
}

export async function decideAccount(
  lane: ResolvedLane,
  runner: Runner,
  spend: (configDir: string) => Spend,
  opts: { accountIndex?: number; ignoreBudget?: boolean; nowMs?: number },
): Promise<Decision> {
  const nowMs = opts.nowMs ?? Date.now();
  const accounts = lane.accounts;
  if (opts.accountIndex !== undefined) {
    const n = opts.accountIndex;
    const account = Number.isInteger(n) ? accounts[n - 1] : undefined;
    if (!account) {
      throw new Error(`account ${n} does not exist for ${lane.lane}; it has ${accounts.length}`);
    }
    if (account.kind === "profile" && !opts.ignoreBudget) {
      const blocked = overBudget(account, spend(account.configDir));
      if (blocked) {
        throw new Error(
          `account ${n} (${account.configDir}) is over its budget: ${blocked}; pass --ignore-budget to use it anyway`,
        );
      }
    }
    return { kind: "go", account };
  }

  const first = accounts[0];
  if (!first) throw new Error(`lane ${lane.lane} has no accounts`);

  if (first.kind === "profile") {
    const blocked = overBudget(first, spend(first.configDir));
    if (!blocked) return { kind: "go", account: first };
    return {
      kind: "ask",
      reason: `${first.configDir} is over its budget: ${blocked}`,
      options: buildOptions(lane, spend, await poolLabel(lane, runner, nowMs)),
    };
  }

  const pool = lane.pool;
  if (!pool) throw new Error(`lane ${lane.lane} has no pool`);
  const res = await runner.run(["run", `@pool:${pool}`, "--no-pause", "--no-wait", "--version"]);
  if (res.code === 0) return { kind: "go", account: first };
  const line = res.stderr.split("\n").find((l) => l.trim() !== "")?.trim();
  return {
    kind: "ask",
    reason: line ?? `pool ${pool} has no member with quota`,
    options: buildOptions(lane, spend, await poolLabel(lane, runner, nowMs)),
  };
}
