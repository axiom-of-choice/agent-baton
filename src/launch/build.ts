import type { ResolvedAccount, ResolvedClient } from "../compile/types.js";

export type Launch = { cmd: string; args: string[]; env: Record<string, string> };

export function buildLaunch(o: {
  client: ResolvedClient;
  agent: "claude" | "opencode";
  account: ResolvedAccount;
  passthrough: string[];
  agentShimBin: string;
  waitForPool?: boolean;
  // The account was chosen explicitly: launch its identity, not the pool.
  pinned?: boolean;
}): Launch {
  const { client, agent, account, passthrough, agentShimBin, waitForPool, pinned } = o;

  if (agent === "opencode") {
    if (!client.opencodeConfig) throw new Error(`client ${client.client} does not enable opencode`);
    return { cmd: "opencode", args: passthrough, env: { OPENCODE_CONFIG: client.opencodeConfig } };
  }

  const settings =
    client.mcpApprove === "all"
      ? ["--settings", JSON.stringify({ enableAllProjectMcpServers: true })]
      : client.mcpApprove
        ? ["--settings", JSON.stringify({ enabledMcpjsonServers: client.mcpApprove })]
        : [];

  if (account.kind === "subscription" && pinned) {
    return { cmd: agentShimBin, args: ["run", "@" + account.identity, "--no-pause", ...settings, ...passthrough], env: {} };
  }
  if (account.kind === "subscription") {
    if (!client.pool) throw new Error(`client ${client.client} has no pool`);
    return {
      cmd: agentShimBin,
      args: ["run", "@pool:" + client.pool, "--no-pause", ...(waitForPool ? ["--wait"] : []), ...settings, ...passthrough],
      env: {},
    };
  }
  return {
    cmd: "claude",
    args: [...settings, ...passthrough],
    env: { CLAUDE_CONFIG_DIR: account.configDir },
  };
}
