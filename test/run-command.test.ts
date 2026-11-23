import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { run, which, type LaunchRequest } from "../src/commands/run.js";
import { fakeRunner, type RunResult } from "../src/shim/runner.js";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const poolFree = { "run @pool:baton-alpha --no-pause --no-wait --version": ok() };
const poolFull = { "run @pool:baton-alpha --no-pause --no-wait --version": { code: 1, stdout: "", stderr: "refused" } };

let root: string;
let home: string;
let cwd: string;
let configPath: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "baton-run-")));
  home = path.join(root, "home");
  cwd = path.join(home, "alpha", "webapp");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  configPath = path.join(home, "config.yaml");
  fs.writeFileSync(configPath, "source: ~/src\nclientsDir: clients\nskillsDir: skills\nstateDir: ~/state\n");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

type Entry = { client: string; dirs: string[]; accounts: object[]; pool?: string; agents: string[]; mcpApprove?: string[] | "all"; opencodeConfig?: string };

function writeClients(clients: Entry[]): void {
  fs.writeFileSync(path.join(home, "state", "clients.json"), JSON.stringify(clients, null, 2));
}

const alpha = (): Entry => ({
  client: "alpha",
  dirs: [path.join(home, "alpha")],
  accounts: [{ kind: "subscription", identity: "alpha" }, { kind: "profile", configDir: path.join(home, ".claude-gcp") }],
  pool: "baton-alpha",
  agents: ["claude"],
});

function req(over: Partial<LaunchRequest> = {}): LaunchRequest {
  return {
    cwd,
    home,
    env: { BATON_CONFIG: configPath },
    agent: "claude",
    passthrough: [],
    makeRunner: () => fakeRunner(poolFree),
    ...over,
  };
}

describe("which", () => {
  it("shows the pool command when the first account is a subscription and the pool has quota", async () => {
    writeClients([alpha()]);
    const out = await which(req());
    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      "client: alpha",
      "account: subscription alpha",
      `command: agent-shim '["run","@pool:baton-alpha","--no-pause"]'`,
    ]);
  });

  it("uses the profile with its config dir and a note when the pool has no quota", async () => {
    writeClients([alpha()]);
    const out = await which(req({ makeRunner: () => fakeRunner(poolFull) }));
    expect(out.lines[1]).toBe(`account: profile ${path.join(home, ".claude-gcp")}`);
    expect(out.lines[2]).toBe(`command: CLAUDE_CONFIG_DIR=${path.join(home, ".claude-gcp")} claude '[]'`);
    expect(out.lines[3]).toBe("note: pool baton-alpha has no member with quota; using " + path.join(home, ".claude-gcp"));
  });

  it("--account picks that account without calling the pool", async () => {
    writeClients([{ ...alpha(), mcpApprove: ["betterstack-alpha"] }]);
    const runner = fakeRunner(poolFree);
    const out = await which(req({ accountIndex: 2, makeRunner: () => runner, passthrough: [] }));
    expect(runner.calls).toEqual([]);
    expect(out.lines[1]).toBe(`account: profile ${path.join(home, ".claude-gcp")}`);
    expect(out.lines[2]).toContain(`'["--settings","{\\"enabledMcpjsonServers\\":[\\"betterstack-alpha\\"]}"]'`);
  });

  it("matches a client whose dir is a symlink to the real cwd folder", async () => {
    const link = path.join(home, "alpha-link");
    fs.symlinkSync(path.join(home, "alpha"), link);
    writeClients([{ ...alpha(), dirs: [link] }]);
    const out = await which(req());
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toBe("client: alpha");
  });

  it("opencode makes no runner call, with or without --account", async () => {
    writeClients([{ ...alpha(), agents: ["claude", "opencode"], opencodeConfig: path.join(home, "oc.json") }]);
    const runner = fakeRunner(poolFree);
    const a = await which(req({ agent: "opencode", makeRunner: () => runner }));
    const b = await which(req({ agent: "opencode", accountIndex: 2, makeRunner: () => runner }));
    const c = await which(req({ agent: "opencode", accountIndex: 3, makeRunner: () => runner }));
    expect(runner.calls).toEqual([]);
    expect(a.exitCode).toBe(0);
    expect(a.lines[1]).toBe("account: subscription alpha");
    expect(b.lines[1]).toBe(`account: profile ${path.join(home, ".claude-gcp")}`);
    expect(c.exitCode).toBe(1);
  });

  it("exits 1 when no client owns the directory", async () => {
    writeClients([{ ...alpha(), dirs: [path.join(home, "other")] }]);
    const out = await which(req());
    expect(out).toEqual({ lines: [`no client for ${cwd}`], exitCode: 1 });
  });

  it("exits 1 and asks for sync when clients.json is missing", async () => {
    const out = await which(req());
    expect(out).toEqual({ lines: ['run "baton sync" first'], exitCode: 1 });
  });
});

describe("run", () => {
  it("returns the child exit code (node -e process.exit(3))", async () => {
    writeClients([alpha()]);
    const spawnFn = () => nodeSpawn(process.execPath, ["-e", "process.exit(3)"], { stdio: "ignore" });
    const code = await run(req(), spawnFn, { write: () => true } as unknown as NodeJS.WriteStream);
    expect(code).toBe(3);
  });

  it("does not spawn when no client owns the directory", async () => {
    writeClients([{ ...alpha(), dirs: [path.join(home, "other")] }]);
    const spawnFn = vi.fn();
    const code = await run(req(), spawnFn as never, { write: () => true } as unknown as NodeJS.WriteStream);
    expect(code).toBe(1);
    expect(spawnFn).not.toHaveBeenCalled();
  });
});

describe("commander passthrough", () => {
  it("passes everything after -- to the agent, flags included", async () => {
    writeClients([alpha()]);
    const seen: { cmd: string; args: string[] }[] = [];
    const program = buildProgram({
      cwd,
      home,
      env: { BATON_CONFIG: configPath },
      makeRunner: () => fakeRunner(poolFree),
      spawn: (cmd, args) => {
        seen.push({ cmd, args });
        return nodeSpawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
      },
    });
    program.exitOverride();
    await program.parseAsync(["node", "baton", "run", "--", "--resume", "abc"]);
    expect(seen).toEqual([
      { cmd: "agent-shim", args: ["run", "@pool:baton-alpha", "--no-pause", "--resume", "abc"] },
    ]);
    expect(process.exitCode).toBe(0);
    process.exitCode = undefined;
  });
});
