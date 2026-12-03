import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listAccounts, removeAccount } from "../src/commands/account.js";
import { lanesList } from "../src/commands/lanes-list.js";
import { fakeRunner } from "../src/shim/runner.js";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const ALPHA = "# keep me\nlane: alpha\ndirs:\n  - ~/proj\naccounts:\n  - subscription: alpha-main # primary\n  - subscription: alpha-second\n";

function makeHome(opts: { alpha?: string; withLanesJson?: boolean } = {}): { home: string; cfg: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-lanes-"));
  homes.push(home);
  fs.mkdirSync(path.join(home, "src", "lanes"), { recursive: true });
  fs.mkdirSync(path.join(home, "src", "skills"), { recursive: true });
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.mkdirSync(path.join(home, "proj"), { recursive: true });
  const cfg = path.join(home, "config.yaml");
  fs.writeFileSync(cfg, `source: ~/src\nlanesDir: lanes\nskillsDir: skills\nstateDir: ~/state\n`);
  fs.writeFileSync(path.join(home, "src", "lanes", "alpha.yaml"), opts.alpha ?? ALPHA);
  if (opts.withLanesJson !== false) {
    fs.writeFileSync(
      path.join(home, "state", "lanes.json"),
      JSON.stringify([
        {
          lane: "alpha",
          dirs: [path.join(home, "proj")],
          accounts: [
            { kind: "subscription", identity: "alpha-main" },
            { kind: "profile", configDir: path.join(home, ".claude-old") },
          ],
          pool: "laneswap-alpha",
          agents: ["claude", "codex"],
        },
        { lane: "beta", dirs: ["/elsewhere"], accounts: [{ kind: "subscription", identity: "beta-main" }], agents: ["claude"] },
      ]),
    );
  }
  return { home, cfg };
}

const usageJson = JSON.stringify([
  {
    usage: {
      identity: "alpha-main",
      providers: { anthropic: { rateLimit: { unified: { fiveHour: { utilization: 0.83 }, sevenDay: { utilization: 0.41 } } } } },
    },
  },
]);

describe("lanes", () => {
  it("prints one row per lane with ~ folders and the pool", () => {
    const { home, cfg } = makeHome();
    const out = lanesList({ configPath: cfg, home, json: false });
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toMatch(/^lane\s+agents\s+accounts\s+dirs\s+pool$/);
    expect(out.lines[1]).toContain("alpha");
    expect(out.lines[1]).toContain("claude,codex");
    expect(out.lines[1]).toContain("alpha-main, ~/.claude-old");
    expect(out.lines[1]).toContain("~/proj");
    expect(out.lines[1]).toContain("laneswap-alpha");
    expect(out.lines[2]).toMatch(/beta\s+claude\s+beta-main\s+\/elsewhere\s+-$/);
  });

  it("prints JSON rows", () => {
    const { home, cfg } = makeHome();
    const rows = JSON.parse(lanesList({ configPath: cfg, home, json: true }).lines[0]!);
    expect(rows[0]).toMatchObject({ lane: "alpha", dirs: ["~/proj"], accounts: ["alpha-main", "~/.claude-old"], pool: "laneswap-alpha" });
  });

  it("asks for a sync when lanes.json is missing", () => {
    const { home, cfg } = makeHome({ withLanesJson: false });
    expect(lanesList({ configPath: cfg, home, json: false })).toEqual({ lines: ['run "laneswap sync" first'], exitCode: 1 });
  });
});

describe("account list", () => {
  it("shows type and stored usage without --refresh", async () => {
    const { home, cfg } = makeHome();
    const runner = fakeRunner({ "account show --json": { code: 0, stdout: usageJson, stderr: "" } });
    const out = await listAccounts({ configPath: cfg, home, json: false, makeRunner: () => runner });
    expect(runner.calls).toEqual([["account", "show", "--json"]]);
    expect(out.lines[1]).toMatch(/alpha\s+alpha-main\s+subscription\s+83%\s+41%/);
    expect(out.lines[2]).toMatch(/alpha\s+~\/\.claude-old\s+profile$/);
  });

  it("filters by lane and fails on an unknown one", async () => {
    const { home, cfg } = makeHome();
    const makeRunner = () => fakeRunner({});
    const one = JSON.parse((await listAccounts({ configPath: cfg, home, lane: "beta", json: true, makeRunner })).lines[0]!);
    expect(one.map((r: { lane: string }) => r.lane)).toEqual(["beta"]);
    const bad = await listAccounts({ configPath: cfg, home, lane: "nope", json: false, makeRunner });
    expect(bad.exitCode).toBe(1);
    expect(bad.lines[0]).toContain('unknown lane "nope"');
  });

  it("leaves usage columns empty when agent-shim fails", async () => {
    const { home, cfg } = makeHome();
    const runner = fakeRunner({ "account show --json": { code: 1, stdout: "", stderr: "boom" } });
    const out = await listAccounts({ configPath: cfg, home, json: true, makeRunner: () => runner });
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.lines[0]!)[0]).toMatchObject({ account: "alpha-main", fiveHour: null, sevenDay: null });
  });
});

describe("account remove", () => {
  const file = (home: string) => path.join(home, "src", "lanes", "alpha.yaml");

  it("removes the entry and keeps comments", () => {
    const { home, cfg } = makeHome();
    const out = removeAccount({ configPath: cfg, home, name: "alpha-second", lane: "alpha", device: "mac" });
    expect(out).toEqual({ lines: ["[removed] alpha-second from lane alpha", "run laneswap sync to apply"], exitCode: 0 });
    const text = fs.readFileSync(file(home), "utf8");
    expect(text).not.toContain("alpha-second");
    expect(text).toContain("# keep me");
    expect(text).toContain("# primary");
  });

  it("refuses to remove the last account", () => {
    const { home, cfg } = makeHome({ alpha: "lane: alpha\ndirs:\n  - ~/proj\naccounts:\n  - subscription: only\n" });
    const before = fs.readFileSync(file(home), "utf8");
    const out = removeAccount({ configPath: cfg, home, name: "only", lane: "alpha", device: "mac" });
    expect(out).toEqual({ lines: ["[error] a lane needs at least one account"], exitCode: 1 });
    expect(fs.readFileSync(file(home), "utf8")).toBe(before);
  });

  it("fails on an account or lane that does not exist", () => {
    const { home, cfg } = makeHome();
    const before = fs.readFileSync(file(home), "utf8");
    expect(removeAccount({ configPath: cfg, home, name: "ghost", lane: "alpha", device: "mac" }).lines[0]).toContain('no account "ghost"');
    expect(removeAccount({ configPath: cfg, home, name: "alpha-main", lane: "nope", device: "mac" }).lines[0]).toContain('unknown lane "nope"');
    expect(fs.readFileSync(file(home), "utf8")).toBe(before);
  });

  it("removes a profile by its path as written", () => {
    const { home, cfg } = makeHome({
      alpha: "lane: alpha\ndirs:\n  - ~/proj\naccounts:\n  - subscription: a\n  - profile: ~/.claude-old\n",
    });
    expect(removeAccount({ configPath: cfg, home, name: "~/.claude-old", lane: "alpha", device: "mac" }).exitCode).toBe(0);
    expect(fs.readFileSync(file(home), "utf8")).not.toContain("claude-old");
  });
});
