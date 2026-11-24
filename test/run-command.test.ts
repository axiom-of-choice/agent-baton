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

  it("lists the options and exits 0 when the pool has no quota", async () => {
    writeClients([alpha()]);
    const out = await which(req({ makeRunner: () => fakeRunner(poolFull), spend: () => ({ todayUsd: 1.5, monthUsd: 3 }) }));
    const gcp = path.join(home, ".claude-gcp");
    expect(out).toEqual({
      exitCode: 0,
      lines: [
        "client: alpha",
        "reason: refused",
        `  --account 2  ${gcp}  pay per token  no budget set  today $1.50`,
        "  --account 1 --wait  wait for pool baton-alpha",
      ],
    });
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

  it("--account number with a subscription launches @identity, not the pool", async () => {
    writeClients([alpha()]);
    const out = await which(req({ accountIndex: 1, makeRunner: () => fakeRunner({}) }));
    expect(out.lines).toEqual([
      "client: alpha",
      "account: subscription alpha",
      `command: agent-shim '["run","@alpha","--no-pause"]'`,
    ]);
  });

  it("--account name picks an agent-shim identity outside the client", async () => {
    writeClients([alpha()]);
    const list = ok(JSON.stringify([{ name: "alpha", directory: "/d/v" }, { name: "bravo", directory: "/d/b" }]));
    const out = await which(req({ accountName: "bravo", makeRunner: () => fakeRunner({ "identity list --json": list }) }));
    expect(out.exitCode).toBe(0);
    expect(out.lines[1]).toBe("account: subscription bravo");
    expect(out.lines[2]).toBe(`command: agent-shim '["run","@bravo","--no-pause"]'`);
  });

  it("--account with an unknown name lists the known identities", async () => {
    writeClients([alpha()]);
    const list = ok(JSON.stringify([{ name: "alpha", directory: "/d/v" }, { name: "bravo", directory: "/d/b" }]));
    const out = await which(req({ accountName: "nope", makeRunner: () => fakeRunner({ "identity list --json": list }) }));
    expect(out).toEqual({ exitCode: 1, lines: ["unknown account nope; known: alpha, bravo"] });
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

describe("run asking", () => {
  const gcp = () => path.join(home, ".claude-gcp");
  const zero = () => ({ todayUsd: 0, monthUsd: 0 });
  const quiet = { write: () => true } as unknown as NodeJS.WriteStream;
  const fakeChild = () => nodeSpawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const answers = (...a: string[]) => {
    const prompts: string[] = [];
    return { prompts, ask: async (p: string) => (prompts.push(p), a.shift() ?? "") };
  };
  const full = (over: Partial<LaunchRequest> = {}) => req({ makeRunner: () => fakeRunner(poolFull), spend: zero, isTTY: true, ...over });

  it("choosing the profile launches claude with CLAUDE_CONFIG_DIR", async () => {
    writeClients([alpha()]);
    const a = answers("1");
    const spawnFn = vi.fn(fakeChild);
    expect(await run(full({ ask: a.ask }), spawnFn as never, quiet)).toBe(0);
    expect(a.prompts).toEqual(["choose [3]: "]);
    expect(spawnFn.mock.calls[0]?.[0]).toBe("claude");
    expect(spawnFn.mock.calls[0]?.[2]).toMatchObject({ env: { CLAUDE_CONFIG_DIR: gcp() } });
  });

  it("choosing to wait launches agent-shim with --wait", async () => {
    writeClients([alpha()]);
    const spawnFn = vi.fn(fakeChild);
    await run(full({ ask: answers("2").ask }), spawnFn as never, quiet);
    expect(spawnFn.mock.calls[0]?.[0]).toBe("agent-shim");
    expect(spawnFn.mock.calls[0]?.[1]).toEqual(["run", "@pool:baton-alpha", "--no-pause", "--wait"]);
  });

  it("an empty answer or the cancel number exits 1 without launching", async () => {
    writeClients([alpha()]);
    for (const ans of ["", "3"]) {
      const spawnFn = vi.fn();
      expect(await run(full({ ask: answers(ans).ask }), spawnFn as never, quiet)).toBe(1);
      expect(spawnFn).not.toHaveBeenCalled();
    }
  });

  it("prints the reason and numbered options to stderr", async () => {
    writeClients([alpha()]);
    const out: string[] = [];
    await run(full({ ask: answers("").ask }), vi.fn() as never, { write: (s: string) => out.push(s) } as never);
    expect(out.join("")).toBe(
      `refused\n  1) ${gcp()}  pay per token  no budget set  today $0.00\n  2) wait for pool baton-alpha\n  3) cancel\n`,
    );
  });

  it("a blocked option asks again", async () => {
    writeClients([{ ...alpha(), accounts: [alpha().accounts[0], { kind: "profile", configDir: gcp(), budget: { dailyUsd: 5 } }] }]);
    const a = answers("1", "2");
    const out: string[] = [];
    const spawnFn = vi.fn(fakeChild);
    await run(full({ ask: a.ask, spend: () => ({ todayUsd: 9, monthUsd: 9 }) }), spawnFn as never, { write: (s: string) => out.push(s) } as never);
    expect(out.join("")).toContain("that account is over its budget\n");
    expect(a.prompts).toHaveLength(2);
    expect(spawnFn.mock.calls[0]?.[1]).toContain("--wait");
  });

  it("without a terminal it prints the options and exits 1", async () => {
    writeClients([alpha()]);
    const out: string[] = [];
    const spawnFn = vi.fn();
    const ask = vi.fn();
    const code = await run(full({ isTTY: false, ask }), spawnFn as never, { write: (s: string) => out.push(s) } as never);
    expect(code).toBe(1);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(out.join("")).toBe(
      `refused\n  --account 2  ${gcp()}  pay per token  no budget set  today $0.00\n  --account 1 --wait  wait for pool baton-alpha\nno terminal to ask; pass --account <n>\n`,
    );
  });

  it("--ignore-budget with --account launches a profile over its budget", async () => {
    writeClients([{ ...alpha(), accounts: [alpha().accounts[0], { kind: "profile", configDir: gcp(), budget: { dailyUsd: 5 } }] }]);
    const over = () => ({ todayUsd: 9, monthUsd: 9 });
    const refused = vi.fn();
    expect(await run(req({ accountIndex: 2, spend: over }), refused as never, quiet)).toBe(1);
    expect(refused).not.toHaveBeenCalled();
    const spawnFn = vi.fn(fakeChild);
    expect(await run(req({ accountIndex: 2, spend: over, ignoreBudget: true }), spawnFn as never, quiet)).toBe(0);
    expect(spawnFn.mock.calls[0]?.[0]).toBe("claude");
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

describe("run --resume launch log", () => {
  const list = ok(JSON.stringify([{ name: "alpha", directory: "/d/v" }, { name: "bravo", directory: "/d/b" }]));
  const quiet = { write: () => true } as unknown as NodeJS.WriteStream;
  const child = () => nodeSpawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const logFile = () => path.join(home, "state", "launches.jsonl");

  it("records the session and account when the account is pinned", async () => {
    writeClients([alpha()]);
    const spawnFn = vi.fn(child);
    const r = req({ accountName: "bravo", passthrough: ["--resume", "abc-123"], makeRunner: () => fakeRunner({ "identity list --json": list }) });
    expect(await run(r, spawnFn as never, quiet)).toBe(0);
    expect(JSON.parse(fs.readFileSync(logFile(), "utf8"))).toMatchObject({ sessionId: "abc-123", account: "bravo" });
    expect(spawnFn.mock.calls[0]?.[2]).toMatchObject({ cwd });
  });

  it("records nothing without --account or without --resume", async () => {
    writeClients([alpha()]);
    await run(req({ passthrough: ["--resume", "abc-123"] }), vi.fn(child) as never, quiet);
    await run(req({ accountName: "bravo", passthrough: ["-p", "hi"], makeRunner: () => fakeRunner({ "identity list --json": list }) }), vi.fn(child) as never, quiet);
    expect(fs.existsSync(logFile())).toBe(false);
  });
});
