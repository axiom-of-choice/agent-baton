import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ClientSchema, ConfigSchema } from "../src/manifest/schema.js";

const example = `
client: alpha
dirs: [~/alpha]
instructions: [instructions/alpha-CLAUDE.md]
skills: all
mcp:
  file: ~/.claude-shared/mcp/alpha.mcp.json
  approve: all
accounts:
  - subscription: alpha
  - profile: ~/.claude-gcp
compact: 80
agents: [claude, opencode]
`;

describe("ClientSchema", () => {
  it("parses the manifest example", () => {
    expect(() => ClientSchema.parse(parse(example))).not.toThrow();
  });

  it("applies defaults when only the required keys are present", () => {
    const c = ClientSchema.parse({ client: "alpha", dirs: ["~/alpha"], accounts: [{ subscription: "alpha" }] });
    expect(c.instructions).toEqual([]);
    expect(c.skills).toBe("all");
    expect(c.agents).toEqual(["claude"]);
  });

  it("rejects a client name with uppercase letters", () => {
    expect(() => ClientSchema.parse({ client: "Alpha", dirs: ["~/alpha"], accounts: [{ subscription: "alpha" }] })).toThrow();
  });

  it("rejects an empty accounts list", () => {
    expect(() => ClientSchema.parse({ client: "alpha", dirs: ["~/alpha"], accounts: [] })).toThrow();
  });

  it("rejects an account with both subscription and profile", () => {
    expect(() =>
      ClientSchema.parse({
        client: "alpha",
        dirs: ["~/alpha"],
        accounts: [{ subscription: "alpha", profile: "~/.claude-gcp" }],
      }),
    ).toThrow();
  });

  it("rejects an unknown root key", () => {
    expect(() =>
      ClientSchema.parse({ client: "alpha", dirs: ["~/alpha"], accounts: [{ subscription: "alpha" }], extra: 1 }),
    ).toThrow();
  });

  describe("profile budget", () => {
    const withAccount = (account: unknown) =>
      ClientSchema.parse({ client: "alpha", dirs: ["~/alpha"], accounts: [account] });

    it("parses a profile with daily and monthly budget", () => {
      const c = withAccount({ profile: "~/.claude-gcp", budget: { dailyUsd: 20, monthlyUsd: 200 } });
      expect(c.accounts[0]).toEqual({ profile: "~/.claude-gcp", budget: { dailyUsd: 20, monthlyUsd: 200 } });
    });

    it("rejects dailyUsd of zero", () => {
      expect(() => withAccount({ profile: "~/.claude-gcp", budget: { dailyUsd: 0 } })).toThrow();
    });

    it("rejects a budget with only monthlyUsd", () => {
      expect(() => withAccount({ profile: "~/.claude-gcp", budget: { monthlyUsd: 200 } })).toThrow();
    });

    it("rejects a budget on a subscription account", () => {
      expect(() => withAccount({ subscription: "alpha", budget: { dailyUsd: 20 } })).toThrow();
    });
  });
});

describe("ConfigSchema", () => {
  it("fills the documented defaults", () => {
    const c = ConfigSchema.parse({ source: "~/notes", clientsDir: "clients" });
    expect(c.skillsDir).toBe("skills");
    expect(c.stateDir).toBe("~/.local/state/baton");
    expect(c.agentShimBin).toBe("agent-shim");
  });

  it("accepts devices with lowercase names and at least one dir", () => {
    const base = { client: "v", dirs: ["~/v"], accounts: [{ subscription: "v" }] };
    const c = ClientSchema.parse({ ...base, devices: { laptop: { dirs: ["~/l"] } } });
    expect(c.devices).toEqual({ laptop: { dirs: ["~/l"] } });
    expect(ClientSchema.parse(base).devices).toBeUndefined();
    expect(() => ClientSchema.parse({ ...base, devices: { Laptop: { dirs: ["~/l"] } } })).toThrow();
    expect(() => ClientSchema.parse({ ...base, devices: { laptop: { dirs: [] } } })).toThrow();
    expect(() => ClientSchema.parse({ ...base, devices: { laptop: {} } })).toThrow();
  });
});
