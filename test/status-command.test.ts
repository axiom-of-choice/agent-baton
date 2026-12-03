import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sessionsLog, status, type StatusRequest } from "../src/commands/status.js";
import { fakeRunner, type RunResult } from "../src/shim/runner.js";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

const usageJson = JSON.stringify([
  {
    usage: {
      identity: "alpha-main",
      providers: { anthropic: { rateLimit: { unified: { fiveHour: { utilization: 0.83 }, sevenDay: { utilization: 0.41 } } } } },
    },
  },
]);

function makeHome(opts: { sessions?: string; lanesJson?: boolean } = {}): { home: string; cfg: string; state: string; proj: string } {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-status-")));
  homes.push(home);
  const state = path.join(home, "state");
  const proj = path.join(home, "proj");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  const cfg = path.join(home, "config.yaml");
  fs.writeFileSync(cfg, `source: ~/src\nlanesDir: lanes\nskillsDir: skills\nstateDir: ~/state\n${opts.sessions ?? ""}`);
  if (opts.lanesJson !== false) {
    fs.writeFileSync(
      path.join(state, "lanes.json"),
      JSON.stringify([
        {
          lane: "alpha",
          dirs: [proj],
          accounts: [
            { kind: "subscription", identity: "alpha-main" },
            { kind: "profile", configDir: path.join(home, ".claude-old") },
          ],
          pool: "laneswap-alpha",
          agents: ["claude", "codex"],
        },
      ]),
    );
  }
  return { home, cfg, state, proj };
}

const POOL_PROBE = "run @pool:laneswap-alpha --no-pause --no-wait --version";

function request(h: { home: string; cfg: string; proj: string }, script: Record<string, RunResult>, over: Partial<StatusRequest> = {}) {
  const runner = fakeRunner(script);
  const req: StatusRequest = {
    cwd: h.proj,
    home: h.home,
    env: {},
    configPath: h.cfg,
    makeRunner: () => runner,
    platform: "darwin",
    uid: 501,
    ...over,
  };
  return { req, runner };
}

const launchctlLoaded = { "print gui/501/app.laneswap.sessions-sync": ok() };

describe("status", () => {
  it("prints one line per fact for a lane folder", async () => {
    const h = makeHome();
    fs.mkdirSync(path.join(h.state, "handoffs", "alpha"), { recursive: true });
    fs.writeFileSync(path.join(h.state, "handoffs", "alpha", "HANDOFF-latest.md"), "note");
    fs.writeFileSync(path.join(h.state, "sessions-state.json"), "{}");
    const { req } = request(h, { [POOL_PROBE]: ok(), "account show --json": ok(usageJson), ...launchctlLoaded });
    const out = await status(req);
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    expect(out.lines[0]).toBe("lane: alpha (agents: claude, codex)");
    expect(out.lines[1]).toBe("account: subscription alpha-main (claude)");
    expect(out.lines[2]).toMatch(/^usage: alpha-main 5h 83% 7d 41%; .*\.claude-old \(profile, no usage\)$/);
    expect(out.lines[3]).toMatch(/^handoff note: .*HANDOFF-latest\.md \(\d{4}-\d\d-\d\d \d\d:\d\d\)$/);
    expect(out.lines[4]).toBe("sessions mode: bucket");
    expect(out.lines[5]).toMatch(/^last sync: \d{4}-\d\d-\d\d \d\d:\d\d$/);
    expect(out.lines[6]).toBe("auto-sync: not installed, loaded");
    expect(text).not.toContain("last sync error");
  });

  it("reports no lane and keeps the global lines", async () => {
    const h = makeHome();
    const { req } = request(h, launchctlLoaded, { cwd: h.home });
    const out = await status(req);
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toBe("lane: no lane owns this folder");
    expect(out.lines.map((l) => l.split(":")[0])).toEqual(["lane", "sessions mode", "last sync", "auto-sync"]);
    expect(out.lines[2]).toBe("last sync: never");
  });

  it("says would ask when the pool has no quota, without prompting", async () => {
    const h = makeHome();
    const { req, runner } = request(h, {
      [POOL_PROBE]: { code: 1, stdout: "", stderr: "pool laneswap-alpha is exhausted\n" },
      "account show --json": ok(usageJson),
      ...launchctlLoaded,
    });
    const out = await status(req);
    expect(out.lines[1]).toBe("account: would ask (pool laneswap-alpha is exhausted)");
    expect(runner.calls.every((c) => c[0] === "run" || c[0] === "account" || c[0] === "print")).toBe(true);
  });

  it("prints unknown (reason) for a failing part and goes on", async () => {
    const h = makeHome();
    const { req } = request(h, { [POOL_PROBE]: ok(), "account show --json": ok(usageJson) }, {
      makeRunner: (bin) => {
        if (bin === "launchctl") throw new Error("launchctl missing");
        return fakeRunner({ [POOL_PROBE]: ok(), "account show --json": ok(usageJson) });
      },
    });
    const out = await status(req);
    expect(out.exitCode).toBe(0);
    expect(out.lines.at(-1)).toBe("auto-sync: unknown (launchctl missing)");
    expect(out.lines[0]).toContain("alpha");
  });

  it("prints unknown for every line when lanes.json is missing", async () => {
    const h = makeHome({ lanesJson: false });
    const { req } = request(h, launchctlLoaded);
    const out = await status(req);
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toBe('lane: unknown (run "laneswap sync" first)');
    expect(out.lines.filter((l) => l.includes("unknown (")).length).toBeGreaterThanOrEqual(5);
  });

  it("shows the newest error only when it is newer than the last sync", async () => {
    const h = makeHome();
    const stateFile = path.join(h.state, "sessions-state.json");
    fs.writeFileSync(stateFile, "{}");
    const synced = new Date("2026-12-01T10:00:00Z");
    fs.utimesSync(stateFile, synced, synced);
    const log = path.join(h.state, "sessions-sync.log");
    const script = { [POOL_PROBE]: ok(), "account show --json": ok(usageJson), ...launchctlLoaded };

    fs.writeFileSync(log, "2026-12-01T09:00:00.000Z sync failed: old\n2026-12-01T09:30:00.000Z up to date\n");
    expect((await status(request(h, script).req)).lines.join("\n")).not.toContain("last sync error");

    fs.writeFileSync(log, "2026-12-01T09:00:00.000Z sync failed: old\n2026-12-01T11:00:00.000Z sync failed: bucket unreachable\n2026-12-01T11:15:00.000Z [upload] a\n");
    const out = await status(request(h, script).req);
    expect(out.lines).toContain("last sync error: 2026-12-01T11:00:00.000Z sync failed: bucket unreachable");
  });

  it("does not look for a sync time in syncthing mode", async () => {
    const h = makeHome({ sessions: "sessions:\n  mode: syncthing\n" });
    const { req } = request(h, { [POOL_PROBE]: ok(), "account show --json": ok(usageJson), ...launchctlLoaded });
    const out = await status(req);
    expect(out.lines).toContain("sessions mode: syncthing");
    expect(out.lines).toContain("last sync: n/a (syncthing mode)");
  });

  it("skips launchctl off macOS", async () => {
    const h = makeHome();
    const { req, runner } = request(h, { [POOL_PROBE]: ok(), "account show --json": ok(usageJson) }, { platform: "linux" });
    const out = await status(req);
    expect(out.lines.at(-1)).toBe("auto-sync: n/a (macOS only)");
    expect(runner.calls.some((c) => c[0] === "print")).toBe(false);
  });
});

describe("sessions log", () => {
  it("prints the last lines", () => {
    const h = makeHome();
    fs.writeFileSync(path.join(h.state, "sessions-sync.log"), Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    const out = sessionsLog({ configPath: h.cfg, home: h.home, lines: 3 });
    expect(out).toEqual({ lines: ["line 98", "line 99", "line 100"], exitCode: 0 });
    expect(sessionsLog({ configPath: h.cfg, home: h.home, lines: 40 }).lines).toHaveLength(40);
  });

  it("says so when there is no log", () => {
    const h = makeHome();
    expect(sessionsLog({ configPath: h.cfg, home: h.home, lines: 40 })).toEqual({
      lines: [`no sync log yet at ${path.join(h.state, "sessions-sync.log")}`],
      exitCode: 0,
    });
  });

  it("finds the log before the first sync wrote lanes.json", () => {
    const h = makeHome({ lanesJson: false });
    fs.writeFileSync(path.join(h.state, "sessions-sync.log"), "hello\n");
    expect(sessionsLog({ configPath: h.cfg, home: h.home, lines: 5 }).lines).toEqual(["hello"]);
  });
});
