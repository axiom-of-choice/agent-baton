import type { ResolvedAccount, ResolvedClient } from "../compile/types.js";
import type { Runner } from "../shim/runner.js";

// Like chooseAccount but never calls the runner: --account if given, else the first account.
export function pickWithoutProbe(client: ResolvedClient, accountIndex?: number): { account: ResolvedAccount; note?: string } {
  const accounts = client.accounts;
  if (accountIndex !== undefined) {
    const account = Number.isInteger(accountIndex) ? accounts[accountIndex - 1] : undefined;
    if (!account) {
      throw new Error(`account ${accountIndex} does not exist for ${client.client}; it has ${accounts.length}`);
    }
    return { account };
  }
  const first = accounts[0];
  if (!first) throw new Error(`client ${client.client} has no accounts`);
  return { account: first };
}

export async function chooseAccount(
  client: ResolvedClient,
  runner: Runner,
  opts: { accountIndex?: number },
): Promise<{ account: ResolvedAccount; note?: string }> {
  const accounts = client.accounts;
  if (opts.accountIndex !== undefined) {
    const n = opts.accountIndex;
    const account = Number.isInteger(n) ? accounts[n - 1] : undefined;
    if (!account) {
      throw new Error(`account ${n} does not exist for ${client.client}; it has ${accounts.length}`);
    }
    return { account };
  }

  const first = accounts[0];
  if (!first) throw new Error(`client ${client.client} has no accounts`);
  if (first.kind === "profile") return { account: first };

  const pool = client.pool;
  if (!pool) throw new Error(`client ${client.client} has no pool`);
  const res = await runner.run(["run", `@pool:${pool}`, "--no-pause", "--no-wait", "--version"]);
  if (res.code === 0) return { account: first };

  const fallback = accounts.find((a) => a.kind === "profile");
  if (fallback && fallback.kind === "profile") {
    return {
      account: fallback,
      note: `pool ${pool} has no member with quota; using ${fallback.configDir}`,
    };
  }
  return {
    account: first,
    note: `pool ${pool} has no member with quota and no fallback; agent-shim will wait`,
  };
}
