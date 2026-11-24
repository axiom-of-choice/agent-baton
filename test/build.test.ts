import { describe, expect, it } from "vitest";
import { buildLaunch } from "../src/launch/build.js";
import type { ResolvedClient } from "../src/compile/types.js";

const base: ResolvedClient = {
  client: "acme",
  dirs: ["/h/acme"],
  accounts: [],
  pool: "baton-acme",
  agents: ["claude", "opencode"],
  opencodeConfig: "/s/acme/opencode.json",
};
const sub = { kind: "subscription", identity: "i1" } as const;
const prof = { kind: "profile", configDir: "/p/acme" } as const;
const common = { passthrough: ["-p", "hi"], agentShimBin: "/bin/agent-shim" };

describe("buildLaunch", () => {
  it("claude + subscription goes through the pool", () => {
    expect(buildLaunch({ ...common, client: base, agent: "claude", account: sub })).toEqual({
      cmd: "/bin/agent-shim",
      args: ["run", "@pool:baton-acme", "--no-pause", "-p", "hi"],
      env: {},
    });
  });

  it("pinned subscription launches its identity, not the pool", () => {
    expect(buildLaunch({ ...common, client: base, agent: "claude", account: sub, pinned: true })).toEqual({
      cmd: "/bin/agent-shim",
      args: ["run", "@i1", "--no-pause", "-p", "hi"],
      env: {},
    });
  });

  it("pinned profile still uses CLAUDE_CONFIG_DIR", () => {
    expect(buildLaunch({ ...common, client: base, agent: "claude", account: prof, pinned: true }).cmd).toBe("claude");
  });

  it("waitForPool adds --wait right after --no-pause, only for a subscription", () => {
    expect(buildLaunch({ ...common, client: base, agent: "claude", account: sub, waitForPool: true }).args).toEqual([
      "run", "@pool:baton-acme", "--no-pause", "--wait", "-p", "hi",
    ]);
    expect(buildLaunch({ ...common, client: base, agent: "claude", account: prof, waitForPool: true }).args).toEqual([
      "-p", "hi",
    ]);
  });

  it("claude + profile sets CLAUDE_CONFIG_DIR", () => {
    expect(buildLaunch({ ...common, client: base, agent: "claude", account: prof })).toEqual({
      cmd: "claude",
      args: ["-p", "hi"],
      env: { CLAUDE_CONFIG_DIR: "/p/acme" },
    });
  });

  it("mcpApprove all passes --settings (subscription and profile)", () => {
    const client = { ...base, mcpApprove: "all" as const };
    const json = '{"enableAllProjectMcpServers":true}';
    expect(buildLaunch({ ...common, client, agent: "claude", account: sub }).args).toEqual([
      "run", "@pool:baton-acme", "--no-pause", "--settings", json, "-p", "hi",
    ]);
    expect(buildLaunch({ ...common, client, agent: "claude", account: prof }).args).toEqual([
      "--settings", json, "-p", "hi",
    ]);
  });

  it("mcpApprove list passes enabledMcpjsonServers", () => {
    const client = { ...base, mcpApprove: ["a", "b"] };
    expect(buildLaunch({ ...common, client, agent: "claude", account: prof }).args).toEqual([
      "--settings", '{"enabledMcpjsonServers":["a","b"]}', "-p", "hi",
    ]);
  });

  it("no mcp means no --settings", () => {
    const l = buildLaunch({ ...common, client: base, agent: "claude", account: sub });
    expect(l.args).not.toContain("--settings");
  });

  it("opencode uses OPENCODE_CONFIG for any account", () => {
    for (const account of [sub, prof]) {
      expect(buildLaunch({ ...common, client: base, agent: "opencode", account })).toEqual({
        cmd: "opencode",
        args: ["-p", "hi"],
        env: { OPENCODE_CONFIG: "/s/acme/opencode.json" },
      });
    }
  });

  it("opencode without opencodeConfig throws", () => {
    const client = { ...base, opencodeConfig: undefined };
    expect(() => buildLaunch({ ...common, client, agent: "opencode", account: sub })).toThrow(
      "client acme does not enable opencode",
    );
  });

  it("claude + subscription without a pool throws", () => {
    const client = { ...base, pool: undefined };
    expect(() => buildLaunch({ ...common, client, agent: "claude", account: sub })).toThrow(
      "client acme has no pool",
    );
  });
});
