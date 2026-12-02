import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { pickup, pickupPrompt } from "../src/commands/pickup.js";
import type { SpawnFn } from "../src/commands/run.js";
import { fakeRunner } from "../src/shim/runner.js";

let root: string;
let proj: string;
let cfgA: string;
let state: string;
let notePath: string;
let configPath: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "laneswap-pickup-")));
  proj = join(root, "proj");
  cfgA = join(root, "cfgA");
  state = join(root, "state");
  configPath = join(root, "config.yaml");
  mkdirSync(proj);
  mkdirSync(join(state, "handoffs", "acme"), { recursive: true });
  notePath = join(state, "handoffs", "acme", "HANDOFF-latest.md");
  writeFileSync(configPath, `source: ${root}\nlanesDir: lanes\nstateDir: ${state}\n`);
  writeFileSync(
    join(state, "lanes.json"),
    JSON.stringify([
      {
        lane: "acme",
        dirs: [proj],
        accounts: [{ kind: "profile", configDir: cfgA }],
        agents: ["claude", "opencode"],
        opencodeConfig: join(state, "opencode", "acme.json"),
      },
    ]),
  );
  writeFileSync(notePath, "# Handoff: x\n");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const req = (over: Partial<Parameters<typeof pickup>[0]> = {}): Parameters<typeof pickup>[0] => ({
  cwd: proj,
  home: root,
  env: { LANESWAP_CONFIG: configPath },
  agent: "claude",
  makeRunner: () => fakeRunner({}),
  dryRun: true,
  ...over,
});

describe("pickupPrompt", () => {
  it("names the absolute note path", () => {
    expect(pickupPrompt("/x/HANDOFF-latest.md")).toBe(
      "Read the handoff note at /x/HANDOFF-latest.md before doing anything else. Then say in one sentence what is left and continue the work.",
    );
  });
});

describe("pickup --dry-run", () => {
  it("prints the claude launch with the prompt as the last argument", async () => {
    const out = await pickup(req());

    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      "lane: acme",
      `account: profile ${cfgA}`,
      `command: CLAUDE_CONFIG_DIR=${cfgA} claude '${JSON.stringify([pickupPrompt(notePath)])}'`,
    ]);
  });

  it("prints the opencode launch with --prompt", async () => {
    const out = await pickup(req({ agent: "opencode" }));

    expect(out.exitCode).toBe(0);
    expect(out.lines[2]).toBe(
      `command: OPENCODE_CONFIG=${join(state, "opencode", "acme.json")} opencode '${JSON.stringify(["--prompt", pickupPrompt(notePath)])}'`,
    );
  });

  it("uses --note instead of the latest note", async () => {
    const other = join(root, "other.md");
    writeFileSync(other, "# other\n");

    const out = await pickup(req({ noteFile: other }));

    expect(out.lines[2]).toContain(`Read the handoff note at ${other} `);
  });

  it("fails when the lane has no note", async () => {
    rmSync(notePath);

    const out = await pickup(req());

    expect(out).toEqual({ lines: ["no handoff note for lane acme; run laneswap handoff first"], exitCode: 1 });
  });

  it("fails when no lane owns the folder", async () => {
    const out = await pickup(req({ cwd: root }));

    expect(out).toEqual({ lines: [`no lane for ${root}`], exitCode: 1 });
  });
});

describe("pickup", () => {
  it("spawns the agent with the prompt in the lane folder", async () => {
    const calls: { cmd: string; args: string[]; cwd: unknown }[] = [];
    const spawn: SpawnFn = (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd });
      const child = new EventEmitter() as ReturnType<SpawnFn>;
      setImmediate(() => child.emit("close", 0, null));
      return child;
    };

    const out = await pickup(req({ dryRun: false }), spawn);

    expect(out).toEqual({ lines: [], exitCode: 0 });
    expect(calls).toEqual([{ cmd: "claude", args: [pickupPrompt(notePath)], cwd: proj }]);
  });
});

describe("laneswap pickup", () => {
  it("rejects an unknown agent", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const program = buildProgram({ cwd: proj, home: root, env: { LANESWAP_CONFIG: configPath } }).exitOverride();
    program.configureOutput({ writeErr: () => undefined });

    await expect(program.parseAsync(["node", "laneswap", "pickup", "--to", "gemini"])).rejects.toThrow();
  });

  it("prints the launch for --dry-run", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => logs.push(a.join(" ")));
    const saved = process.exitCode;

    await buildProgram({
      cwd: proj,
      home: root,
      env: { LANESWAP_CONFIG: configPath },
      makeRunner: () => fakeRunner({}),
    }).parseAsync(["node", "laneswap", "pickup", "--to", "opencode", "--dry-run"]);

    expect(logs[0]).toBe("lane: acme");
    expect(logs[2]).toContain("opencode");
    expect(process.exitCode).toBe(0);
    process.exitCode = saved;
  });
});
