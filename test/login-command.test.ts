import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { login, type Spawner } from "../src/commands/login.js";
import { fakeRunner, type RunResult } from "../src/shim/runner.js";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const identities = (names: string[]) => ok(JSON.stringify(names.map((name) => ({ name, account: { email: "a@b.c" } }))));

type Call = { kind: "capture" | "interactive"; cmd: string; args: string[]; env: Record<string, string> };

function fakeSpawner(opts: { signedOut?: string[]; failLogin?: string[] } = {}): Spawner & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async capture(cmd, args, env) {
      calls.push({ kind: "capture", cmd, args, env });
      const key = cmd === "claude" ? (env.CLAUDE_CONFIG_DIR ?? "") : (args[1] ?? "").replace(/^@/, "");
      const out = opts.signedOut?.includes(key) ?? false;
      return { code: out ? 1 : 0, stdout: "", stderr: "" };
    },
    async interactive(cmd, args, env) {
      calls.push({ kind: "interactive", cmd, args, env });
      const target = cmd === "claude" ? (env.CLAUDE_CONFIG_DIR ?? "") : (args[1] ?? "");
      return opts.failLogin?.includes(target) ? 1 : 0;
    },
  };
}

const homes: string[] = [];

function makeHome(accounts: string[], extraConfig = ""): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-login-"));
  homes.push(home);
  fs.mkdirSync(path.join(home, "src", "clients"), { recursive: true });
  fs.mkdirSync(path.join(home, "src", "skills"), { recursive: true });
  fs.mkdirSync(path.join(home, "proj"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "config.yaml"),
    `source: ~/src\nclientsDir: clients\nskillsDir: skills\nstateDir: ~/state\n${extraConfig}`,
  );
  fs.writeFileSync(
    path.join(home, "src", "clients", "alpha.yaml"),
    `client: alpha\ndirs:\n  - ~/proj\naccounts:\n${accounts.map((a) => `  - ${a}`).join("\n")}\n`,
  );
  return home;
}

afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const cfg = (home: string) => path.join(home, "config.yaml");

describe("login with no argument", () => {
  it("skips existing identities and adds then logs in the missing ones, in manifest order", async () => {
    const home = makeHome(["subscription: one", "subscription: two", "subscription: three"]);
    const runner = fakeRunner({ "identity list --json": identities(["two"]) });
    const spawner = fakeSpawner();
    const out = await login({ configPath: cfg(home), home, makeRunner: () => runner, spawner });

    expect(out.lines).toContain("[ok] identity two signed in");
    expect(runner.calls.filter((c) => c[1] === "add")).toEqual([
      ["identity", "add", "one"],
      ["identity", "add", "three"],
    ]);
    expect(spawner.calls.map((c) => [c.kind, c.cmd, ...c.args])).toEqual([
      ["interactive", "agent-shim", "run", "@one", "auth", "login"],
      ["capture", "agent-shim", "run", "@two", "auth", "status"],
      ["interactive", "agent-shim", "run", "@three", "auth", "login"],
    ]);
    expect(out.exitCode).toBe(0);
  });

  it("uses the configured agent-shim binary", async () => {
    const home = makeHome(["subscription: one"], "agentShimBin: /opt/shim\n");
    let bin = "";
    const runner = fakeRunner({ "identity list --json": identities([]) });
    const spawner = fakeSpawner();
    await login({ configPath: cfg(home), home, makeRunner: (b) => ((bin = b), runner), spawner });
    expect(bin).toBe("/opt/shim");
    expect(spawner.calls[0]?.cmd).toBe("/opt/shim");
  });

  it("skips a signed-in profile and logs in a signed-out one with CLAUDE_CONFIG_DIR set", async () => {
    const home = makeHome(["profile: ~/.claude-in", "profile: ~/.claude-out"]);
    const inDir = path.join(home, ".claude-in");
    const outDir = path.join(home, ".claude-out");
    const spawner = fakeSpawner({ signedOut: [outDir] });
    const out = await login({ configPath: cfg(home), home, makeRunner: () => fakeRunner({}), spawner });

    expect(out.lines).toContain(`[ok] profile ${inDir} signed in`);
    expect(spawner.calls.filter((c) => c.kind === "interactive")).toEqual([
      { kind: "interactive", cmd: "claude", args: ["auth", "login"], env: { CLAUDE_CONFIG_DIR: outDir } },
    ]);
    expect(spawner.calls.filter((c) => c.kind === "capture").map((c) => c.env.CLAUDE_CONFIG_DIR)).toEqual([inDir, outDir]);
    expect(out.exitCode).toBe(0);
  });

  it("a failed identity add skips that login, continues with the others and exits 1", async () => {
    const home = makeHome(["subscription: bad", "subscription: good"]);
    const runner = fakeRunner({
      "identity list --json": identities([]),
      "identity add bad": { code: 1, stdout: "", stderr: "boom" },
    });
    const spawner = fakeSpawner();
    const out = await login({ configPath: cfg(home), home, makeRunner: () => runner, spawner });

    expect(out.lines).toContain("[error] identity add bad: boom");
    expect(spawner.calls.map((c) => c.args[1])).toEqual(["@good"]);
    expect(out.exitCode).toBe(1);
  });

  it("a failed login exits 1 and continues", async () => {
    const home = makeHome(["subscription: one", "subscription: two"]);
    const runner = fakeRunner({ "identity list --json": identities([]) });
    const spawner = fakeSpawner({ failLogin: ["@one"] });
    const out = await login({ configPath: cfg(home), home, makeRunner: () => runner, spawner });

    expect(spawner.calls).toHaveLength(2);
    expect(out.exitCode).toBe(1);
  });
});

describe("login with an account", () => {
  it("re-logs in an existing identity without calling identity add", async () => {
    const home = makeHome(["subscription: one", "subscription: two"]);
    const runner = fakeRunner({ "identity list --json": identities(["one", "two"]) });
    const spawner = fakeSpawner();
    const out = await login({ configPath: cfg(home), home, account: "two", makeRunner: () => runner, spawner });

    expect(runner.calls.some((c) => c[1] === "add")).toBe(false);
    expect(spawner.calls.map((c) => c.args)).toEqual([["run", "@two", "auth", "login"]]);
    expect(out.exitCode).toBe(0);
  });

  it("matches a profile by path with ~ expanded and logs in even if signed in", async () => {
    const home = makeHome(["profile: ~/.claude-api"]);
    const spawner = fakeSpawner();
    const out = await login({ configPath: cfg(home), home, account: "~/.claude-api", makeRunner: () => fakeRunner({}), spawner });

    expect(spawner.calls).toEqual([
      { kind: "interactive", cmd: "claude", args: ["auth", "login"], env: { CLAUDE_CONFIG_DIR: path.join(home, ".claude-api") } },
    ]);
    expect(out.exitCode).toBe(0);
  });

  it("exits 1 and lists the known accounts for an unknown one", async () => {
    const home = makeHome(["subscription: one", "profile: ~/.claude-api"]);
    const spawner = fakeSpawner();
    const out = await login({ configPath: cfg(home), home, account: "nope", makeRunner: () => fakeRunner({}), spawner });

    expect(out.exitCode).toBe(1);
    expect(out.lines[0]).toContain('unknown account "nope"');
    expect(out.lines[0]).toContain("one");
    expect(out.lines[0]).toContain(path.join(home, ".claude-api"));
    expect(spawner.calls).toEqual([]);
  });

  it("matches a profile path with a trailing slash or a relative form", async () => {
    const home = makeHome(["profile: ~/.claude-api"]);
    for (const account of ["~/.claude-api/", path.join(home, ".claude-api") + "/", path.join(home, "x", "..", ".claude-api")]) {
      const spawner = fakeSpawner();
      const out = await login({ configPath: cfg(home), home, account, makeRunner: () => fakeRunner({}), spawner });
      expect(out.exitCode, account).toBe(0);
      expect(spawner.calls).toHaveLength(1);
    }
  });

  it("adds then logs in a missing identity when forced", async () => {
    const home = makeHome(["subscription: one"]);
    const runner = fakeRunner({ "identity list --json": identities([]) });
    const spawner = fakeSpawner();
    const out = await login({ configPath: cfg(home), home, account: "one", makeRunner: () => runner, spawner });

    expect(runner.calls).toContainEqual(["identity", "add", "one"]);
    expect(spawner.calls.map((c) => c.args)).toEqual([["run", "@one", "auth", "login"]]);
    expect(out.exitCode).toBe(0);
  });
});

describe("login edge cases", () => {
  it("logs in an identity that exists but is signed out, without identity add", async () => {
    const home = makeHome(["subscription: one", "subscription: two"]);
    const runner = fakeRunner({ "identity list --json": identities(["one", "two"]) });
    const spawner = fakeSpawner({ signedOut: ["one"] });
    const out = await login({ configPath: cfg(home), home, makeRunner: () => runner, spawner });

    expect(runner.calls.some((c) => c[1] === "add")).toBe(false);
    expect(spawner.calls.filter((c) => c.kind === "interactive").map((c) => c.args)).toEqual([["run", "@one", "auth", "login"]]);
    expect(out.lines).toContain("[ok] identity two signed in");
    expect(out.exitCode).toBe(0);
  });

  it("prints which account is being logged in before each spawn", async () => {
    const home = makeHome(["subscription: one", "profile: ~/.claude-api"]);
    const events: string[] = [];
    const base = fakeSpawner({ signedOut: ["one", path.join(home, ".claude-api")] });
    const spawner: Spawner = {
      capture: base.capture,
      interactive: (cmd, args, env) => (events.push(`spawn ${cmd}`), base.interactive(cmd, args, env)),
    };
    const runner = fakeRunner({ "identity list --json": identities(["one"]) });
    await login({ configPath: cfg(home), home, makeRunner: () => runner, spawner, log: (l) => events.push(l) });

    expect(events).toEqual([
      "logging in one",
      "spawn agent-shim",
      `logging in ${path.join(home, ".claude-api")}`,
      "spawn claude",
    ]);
  });

  it("a failed identity list fails the subscriptions but still handles profiles", async () => {
    const home = makeHome(["subscription: one", "profile: ~/.claude-api"]);
    const runner = fakeRunner({ "identity list --json": { code: 1, stdout: "", stderr: "boom" } });
    const spawner = fakeSpawner({ signedOut: [path.join(home, ".claude-api")] });
    const out = await login({ configPath: cfg(home), home, makeRunner: () => runner, spawner, log: () => {} });

    expect(out.lines.some((l) => l.includes("identity list --json: boom"))).toBe(true);
    expect(spawner.calls.filter((c) => c.kind === "interactive").map((c) => c.cmd)).toEqual(["claude"]);
    expect(out.exitCode).toBe(1);
  });

  it("a failed profile login exits 1", async () => {
    const home = makeHome(["profile: ~/.claude-a", "profile: ~/.claude-b"]);
    const a = path.join(home, ".claude-a");
    const b = path.join(home, ".claude-b");
    const spawner = fakeSpawner({ signedOut: [a, b], failLogin: [a] });
    const out = await login({ configPath: cfg(home), home, makeRunner: () => fakeRunner({}), spawner, log: () => {} });

    expect(out.lines).toContain(`[error] login ${a}: exit 1`);
    expect(out.lines).toContain(`[logged in] ${b}`);
    expect(out.exitCode).toBe(1);
  });

  it("returns exit 2 with [invalid] lines on a compile error", async () => {
    const home = makeHome(["subscription: one"]);
    fs.writeFileSync(path.join(home, "src", "clients", "beta.yaml"), "client: alpha\ndirs:\n  - ~/proj\naccounts:\n  - subscription: x\n");
    const out = await login({ configPath: cfg(home), home, makeRunner: () => fakeRunner({}), spawner: fakeSpawner() });
    expect(out.exitCode).toBe(2);
    expect(out.lines.every((l) => l.startsWith("[invalid]"))).toBe(true);
  });
});
