import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pickup } from "../src/commands/pickup.js";
import { which } from "../src/commands/run.js";
import type { ResolvedLane } from "../src/compile/types.js";
import { buildLaunch } from "../src/launch/build.js";
import { LaneSchema } from "../src/manifest/schema.js";
import { fakeRunner } from "../src/shim/runner.js";

const lane: ResolvedLane = {
  lane: "acme",
  dirs: ["/w/acme"],
  accounts: [{ kind: "subscription", identity: "a" }],
  pool: "laneswap-acme",
  agents: ["claude", "codex"],
  codexHome: "/s/codex/acme",
};
const common = { passthrough: ["hello"], agentShimBin: "agent-shim" };

describe("buildLaunch for codex", () => {
  it("sets CODEX_HOME and passes the arguments through, for any account", () => {
    for (const account of lane.accounts) {
      expect(buildLaunch({ ...common, lane, agent: "codex", account })).toEqual({
        cmd: "codex",
        args: ["hello"],
        env: { CODEX_HOME: "/s/codex/acme" },
      });
    }
  });

  it("throws when the lane does not enable codex", () => {
    const off = { ...lane, codexHome: undefined };
    expect(() => buildLaunch({ ...common, lane: off, agent: "codex", account: lane.accounts[0]! })).toThrow(
      "lane acme does not enable codex",
    );
  });
});

describe("schema", () => {
  it("accepts codex as an agent", () => {
    const l = LaneSchema.parse({ lane: "a", dirs: ["/x"], accounts: [{ subscription: "s" }], agents: ["claude", "codex"] });
    expect(l.agents).toEqual(["claude", "codex"]);
  });
});

describe("pickup and which for codex", () => {
  let root: string;
  let proj: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "laneswap-codex-")));
    proj = join(root, "proj");
    const state = join(root, "state");
    mkdirSync(proj);
    mkdirSync(join(state, "handoffs", "acme"), { recursive: true });
    writeFileSync(join(state, "handoffs", "acme", "HANDOFF-latest.md"), "# x\n");
    writeFileSync(join(root, "config.yaml"), `source: ${root}\nlanesDir: lanes\nstateDir: ${state}\n`);
    writeFileSync(
      join(state, "lanes.json"),
      JSON.stringify([
        {
          lane: "acme",
          dirs: [proj],
          accounts: [{ kind: "profile", configDir: join(root, "cfgA") }],
          agents: ["claude", "codex"],
          codexHome: join(state, "codex", "acme"),
        },
      ]),
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const base = () => ({
    cwd: proj,
    home: root,
    env: { LANESWAP_CONFIG: join(root, "config.yaml") },
    makeRunner: () => fakeRunner({}),
  });

  it("pickup --dry-run puts the prompt as the last argument", async () => {
    const out = await pickup({ ...base(), agent: "codex", dryRun: true });
    expect(out.exitCode).toBe(0);
    const command = out.lines.find((l) => l.startsWith("command: "))!;
    expect(command).toContain(`CODEX_HOME=${join(root, "state", "codex", "acme")} codex `);
    expect(command).toContain("Read the handoff note at");
    expect(command.endsWith(`before doing anything else. Then say in one sentence what is left and continue the work."]'`)).toBe(true);
  });

  it("which accepts codex and does not probe the pool", async () => {
    const runner = fakeRunner({});
    const out = await which({ ...base(), makeRunner: () => runner, agent: "codex", passthrough: [] });
    expect(out.exitCode).toBe(0);
    expect(runner.calls).toEqual([]);
    expect(out.lines).toContain(`command: CODEX_HOME=${join(root, "state", "codex", "acme")} codex '[]'`);
  });
});
