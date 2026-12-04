import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { usageCheck } from "../src/commands/usage.js";
import { type HookIo, handoffRead } from "../src/handoff/hooks.js";
import { ConfigSchema } from "../src/manifest/schema.js";
import { fakeRunner, type Runner } from "../src/shim/runner.js";
import { type AccountUsage, parseAccountShow, readUsage } from "../src/usage/shim.js";
import { current, formatReset, shortUsage, usageLine, warning } from "../src/usage/warn.js";

const NOW = Date.parse("2026-12-02T15:00:00.000Z");
const HOUR = 3_600_000;
const SIX_HOURS = 6 * HOUR;
const observed = (msAgo: number) => new Date(NOW - msAgo).toISOString();

type Win = { utilization?: number; resetsAt?: string | null };
function entry(identity: string, o: { observedAt?: string; fiveHour?: Win; sevenDay?: Win } = {}) {
  const unified = { ...(o.fiveHour && { fiveHour: o.fiveHour }), ...(o.sevenDay && { sevenDay: o.sevenDay }) };
  return {
    account: { name: identity },
    usage: { identity, providers: { anthropic: { rateLimit: { ...(o.observedAt && { observedAt: o.observedAt }), unified } } } },
  };
}
const alpha = (msAgo = 4 * 60_000) =>
  entry("alpha-main", {
    observedAt: observed(msAgo),
    fiveHour: { utilization: 0.83, resetsAt: "2026-12-02T18:30:00.000Z" },
    sevenDay: { utilization: 0.41, resetsAt: "2026-12-05T09:00:00.000Z" },
  });

beforeAll(() => {
  process.env.TZ = "UTC";
});

describe("parseAccountShow", () => {
  it("reads both windows, the reset times and observedAt", () => {
    expect(parseAccountShow([alpha()])).toEqual([
      {
        identity: "alpha-main",
        observedAt: observed(4 * 60_000),
        fiveHour: { utilization: 0.83, resetsAt: "2026-12-02T18:30:00.000Z" },
        sevenDay: { utilization: 0.41, resetsAt: "2026-12-05T09:00:00.000Z" },
      },
    ]);
  });

  it("tolerates missing windows, a null resetsAt and a missing observedAt", () => {
    const got = parseAccountShow([entry("a", { fiveHour: { utilization: 0.5, resetsAt: null } }), entry("b")]);
    expect(got).toEqual([{ identity: "a", fiveHour: { utilization: 0.5 } }, { identity: "b" }]);
  });

  it("ignores elements without an identity and non-array input", () => {
    expect(parseAccountShow([{ usage: {} }, { nope: 1 }, null, 3])).toEqual([]);
    expect(parseAccountShow({ usage: { identity: "a" } })).toEqual([]);
    expect(parseAccountShow(null)).toEqual([]);
  });

  it("drops a window whose utilization is not a number", () => {
    expect(parseAccountShow([entry("a", { fiveHour: { utilization: "x" as unknown as number } })])).toEqual([{ identity: "a" }]);
  });
});

describe("readUsage", () => {
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

  it("asks for every account with one call", async () => {
    const r = fakeRunner({ "account show --json": ok(JSON.stringify([alpha()])) });
    await readUsage(r, {});
    expect(r.calls).toEqual([["account", "show", "--json"]]);
  });

  it("asks for one identity, and passes --refresh only when requested", async () => {
    const r = fakeRunner({});
    await readUsage(r, { identity: "alpha-main" }).catch(() => {});
    await readUsage(r, { refresh: true }).catch(() => {});
    expect(r.calls).toEqual([
      ["account", "show", "alpha-main", "--json"],
      ["account", "show", "--refresh", "--json"],
    ]);
  });

  it("throws on a failed run and on output that is not JSON", async () => {
    await expect(readUsage(fakeRunner({ "account show --json": { code: 1, stdout: "", stderr: "boom" } }), {})).rejects.toThrow(/boom/);
    await expect(readUsage(fakeRunner({ "account show --json": ok("not json") }), {})).rejects.toThrow();
  });
});

describe("current", () => {
  it("zeroes a window whose reset time has passed and keeps a future one", () => {
    const u: AccountUsage = {
      identity: "a",
      observedAt: observed(HOUR),
      fiveHour: { utilization: 0.95, resetsAt: observed(60_000) },
      sevenDay: { utilization: 0.4, resetsAt: observed(-HOUR) },
    };
    expect(current(u, NOW)).toEqual({
      identity: "a",
      observedAt: observed(HOUR),
      fiveHour: { utilization: 0 },
      sevenDay: { utilization: 0.4, resetsAt: observed(-HOUR) },
    });
  });
});

describe("usageLine", () => {
  it("shows 0% for a window whose reset time has passed", () => {
    const u: AccountUsage = { identity: "a", observedAt: observed(60_000), fiveHour: { utilization: 0.95, resetsAt: observed(1_000) } };
    expect(usageLine(u, NOW)).toBe("laneswap: account a: 5h 0%.");
  });
});

describe("warning", () => {
  const base = { warnAt: 0.8, nowMs: NOW, maxAgeMs: SIX_HOURS, warned: new Set<string>() };
  const acct = (five: number, seven: number, msAgo = 60_000): AccountUsage => ({
    identity: "alpha-main",
    observedAt: observed(msAgo),
    fiveHour: { utilization: five, resetsAt: "2026-12-02T18:30:00.000Z" },
    sevenDay: { utilization: seven, resetsAt: "2026-12-05T09:00:00.000Z" },
  });

  it("is null below the threshold", () => {
    expect(warning(acct(0.79, 0.1), base)).toBeNull();
  });

  it("warns at the threshold, with the fixed text", () => {
    expect(warning(acct(0.8, 0.1), base)).toEqual({
      key: "alpha-main:fiveHour:2026-12-02T18:30:00.000Z",
      text:
        "laneswap: account alpha-main is at 80% of its 5-hour limit (resets 18:30). Options: keep going (the lane's pool moves the session to the next account at the limit), " +
        'run "laneswap handoff" and then "laneswap pickup --to codex|opencode", or switch to a cheaper model with /model.',
    });
  });

  it("warns above the threshold", () => {
    expect(warning(acct(0.97, 0.1), base)?.text).toContain("is at 97% of its 5-hour limit");
  });

  it("picks the window with the higher utilization", () => {
    const w = warning(acct(0.85, 0.92), base);
    expect(w?.key).toBe("alpha-main:sevenDay:2026-12-05T09:00:00.000Z");
    expect(w?.text).toContain("is at 92% of its 7-day limit (resets Sat 09:00)");
  });

  it("ignores a window under the threshold even if the other one warns", () => {
    expect(warning(acct(0.95, 0.5), base)?.key).toContain(":fiveHour:");
  });

  it("is null when the data is older than maxAgeMs, or has no observedAt", () => {
    expect(warning(acct(0.95, 0.1, SIX_HOURS + 1), base)).toBeNull();
    expect(warning({ identity: "a", fiveHour: { utilization: 0.95 } }, base)).toBeNull();
  });

  it("is null when the key was already warned", () => {
    const warned = new Set(["alpha-main:fiveHour:2026-12-02T18:30:00.000Z"]);
    expect(warning(acct(0.95, 0.1), { ...base, warned })).toBeNull();
  });

  it("does not warn for a window whose reset time has passed", () => {
    const u: AccountUsage = { identity: "a", observedAt: observed(60_000), fiveHour: { utilization: 0.95, resetsAt: observed(1_000) } };
    expect(warning(u, base)).toBeNull();
  });

  it("omits the reset when resetsAt is missing", () => {
    const w = warning({ identity: "a", observedAt: observed(0), fiveHour: { utilization: 0.9 } }, base);
    expect(w?.key).toBe("a:fiveHour:");
    expect(w?.text).toContain("of its 5-hour limit. Options:");
  });
});

describe("usageWarnAt", () => {
  const cfg = (extra: object = {}) => ConfigSchema.parse({ source: "/s", lanesDir: "lanes", ...extra });

  it("defaults to 0.8", () => {
    expect(cfg().usageWarnAt).toBe(0.8);
  });

  it("accepts 1 and rejects 0 and values above 1", () => {
    expect(cfg({ usageWarnAt: 1 }).usageWarnAt).toBe(1);
    expect(() => cfg({ usageWarnAt: 0 })).toThrow();
    expect(() => cfg({ usageWarnAt: 1.1 })).toThrow();
  });
});

describe("shortUsage", () => {
  it("says no usage data when there is no entry or no window", () => {
    expect(shortUsage(undefined, NOW)).toBe("no usage data");
    expect(shortUsage({ identity: "a" }, NOW)).toBe("no usage data");
  });

  it("shows both windows and the age of the data", () => {
    const u: AccountUsage = {
      identity: "a",
      observedAt: observed(2 * HOUR),
      fiveHour: { utilization: 0.42, resetsAt: "2026-12-02T18:30:00.000Z" },
      sevenDay: { utilization: 0.18, resetsAt: "2026-12-05T09:00:00.000Z" },
    };
    expect(shortUsage(u, NOW)).toBe("5h 42%, 7d 18% (2h ago)");
  });

  it("omits the age when observedAt is missing", () => {
    expect(shortUsage({ identity: "a", sevenDay: { utilization: 0.5 } }, NOW)).toBe("7d 50%");
  });

  it("shows 0% for a window whose reset time has passed", () => {
    const u: AccountUsage = {
      identity: "a",
      fiveHour: { utilization: 0.95, resetsAt: observed(60_000) },
      sevenDay: { utilization: 0.3 },
    };
    expect(shortUsage(u, NOW)).toBe("5h 0%, 7d 30%");
  });

  it("adds the reset time with the resets option", () => {
    const resetsAt = observed(-HOUR);
    const u: AccountUsage = { identity: "a", fiveHour: { utilization: 1, resetsAt } };
    expect(shortUsage(u, NOW, { resets: true })).toBe(`5h 100% until ${formatReset("fiveHour", resetsAt)}`);
  });
});

describe("laneswap usage and the hooks", () => {
  let root: string;
  let state: string;
  let alphaDir: string;
  let logs: string[];
  let errs: string[];
  let savedExitCode: typeof process.exitCode;

  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
  const payload = (sessionId = "sess-1") => JSON.stringify({ session_id: sessionId, cwd: root, hook_event_name: "UserPromptSubmit", prompt: "hi" });

  function writeLanes(lanes: unknown[]) {
    writeFileSync(join(state, "lanes.json"), JSON.stringify(lanes));
  }

  function hookIo(runner: Runner, stdin: string, env: Record<string, string>, out: string[], extra: Partial<HookIo> = {}): HookIo {
    return {
      stdin: async () => stdin,
      stdout: (t) => out.push(t),
      stderr: (t) => errs.push(t),
      env,
      home: root,
      now: () => new Date(NOW),
      configPath: join(root, "config.yaml"),
      makeRunner: () => runner,
      ...extra,
    };
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "laneswap-usage-")));
    state = join(root, "state");
    alphaDir = join(root, ".agent-shim", "identities", "alpha-main");
    mkdirSync(state);
    mkdirSync(alphaDir, { recursive: true });
    writeFileSync(join(root, "config.yaml"), `source: ${root}\nlanesDir: lanes\nstateDir: ${state}\n`);
    writeLanes([
      {
        lane: "acme",
        dirs: [root],
        accounts: [
          { kind: "subscription", identity: "alpha-main" },
          { kind: "subscription", identity: "beta-old" },
          { kind: "subscription", identity: "gamma-none" },
          { kind: "profile", configDir: join(root, "cfgA") },
        ],
        agents: ["claude"],
      },
    ]);
    logs = [];
    errs = [];
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => errs.push(a.join(" ")));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = savedExitCode;
    rmSync(root, { recursive: true, force: true });
  });

  async function usage(runner: Runner, ...extra: string[]) {
    await buildProgram({
      cwd: root,
      home: root,
      env: { LANESWAP_CONFIG: join(root, "config.yaml") },
      stdin: async () => "",
      makeRunner: () => runner,
      now: () => new Date(NOW),
    }).parseAsync(["node", "laneswap", "usage", ...extra]);
  }

  const showAll = () =>
    fakeRunner({
      "account show --json": ok(
        JSON.stringify([
          alpha(),
          entry("beta-old", { observedAt: observed(2 * 24 * HOUR + HOUR), fiveHour: { utilization: 0.1 }, sevenDay: { utilization: 0.2, resetsAt: null } }),
        ]),
      ),
    });

  describe("table", () => {
    it("prints one row per lane and account with a single agent-shim call", async () => {
      const r = showAll();
      await usage(r);

      expect(r.calls).toEqual([["account", "show", "--json"]]);
      const rows = logs.map((l) => l.trim().split(/\s{2,}/));
      expect(rows[0]).toEqual(["lane", "account", "5h", "5h reset", "7d", "7d reset", "seen"]);
      expect(rows[1]).toEqual(["acme", "alpha-main", "83%", "18:30", "41%", "Sat 09:00", "4m"]);
      expect(rows[2]).toEqual(["acme", "beta-old", "10%", "-", "20%", "-", "2d"]);
      expect(rows[3]).toEqual(["acme", "gamma-none", "-", "-", "-", "-", "never"]);
      expect(rows[4]).toEqual(["acme", join(root, "cfgA"), "-", "-", "-", "-", "profile"]);
      expect(process.exitCode).toBe(0);
    });

    it("shows 0% and no reset time for a window that has already reset", async () => {
      const passed = entry("alpha-main", {
        observedAt: observed(60_000),
        fiveHour: { utilization: 0.24, resetsAt: observed(1_000) },
        sevenDay: { utilization: 0.41, resetsAt: "2026-12-05T09:00:00.000Z" },
      });
      await usage(fakeRunner({ "account show --json": ok(JSON.stringify([passed])) }));
      expect(logs[1]!.trim().split(/\s{2,}/)).toEqual(["acme", "alpha-main", "0%", "-", "41%", "Sat 09:00", "1m"]);
    });

    it("shows hours for data between one hour and a day old", async () => {
      await usage(fakeRunner({ "account show --json": ok(JSON.stringify([alpha(3 * HOUR + 60_000)])) }), "--json");
      expect(JSON.parse(logs[0]!)[0].seen).toBe("3h");
    });

    it("prints the rows as JSON with --json", async () => {
      await usage(showAll(), "--json");
      expect(JSON.parse(logs[0]!)[0]).toEqual({
        lane: "acme",
        account: "alpha-main",
        fiveHour: "83%",
        fiveHourReset: "18:30",
        sevenDay: "41%",
        sevenDayReset: "Sat 09:00",
        seen: "4m",
      });
    });

    it("passes --refresh to agent-shim only when asked", async () => {
      const r = fakeRunner({});
      await usage(r, "--refresh");
      expect(r.calls).toEqual([["account", "show", "--refresh", "--json"]]);
    });

    it("does not call agent-shim when no lane has a subscription", async () => {
      writeLanes([{ lane: "acme", dirs: [root], accounts: [{ kind: "profile", configDir: join(root, "cfgA") }], agents: ["claude"] }]);
      const r = fakeRunner({});
      await usage(r);
      expect(r.calls).toEqual([]);
      expect(logs[1]!.trim().split(/\s{2,}/)).toEqual(["acme", join(root, "cfgA"), "-", "-", "-", "-", "profile"]);
    });

    it("reports a failing agent-shim and exits 1", async () => {
      await usage(fakeRunner({ "account show --json": { code: 1, stdout: "", stderr: "boom" } }));
      expect(errs.join("\n")).toContain("boom");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("usage check hook", () => {
    const env = () => ({ CLAUDE_CONFIG_DIR: alphaDir });
    const runnerFor = (u: unknown) => fakeRunner({ "account show alpha-main --json": ok(JSON.stringify([u])) });

    it("prints the JSON once for a session, then nothing", async () => {
      const r = runnerFor(alpha());
      const first: string[] = [];
      await usageCheck(hookIo(r, payload(), env(), first));
      const second: string[] = [];
      await usageCheck(hookIo(r, payload(), env(), second));

      const parsed = JSON.parse(first.join(""));
      expect(parsed.systemMessage).toContain("laneswap: account alpha-main is at 83% of its 5-hour limit (resets 18:30).");
      expect(parsed.hookSpecificOutput).toEqual({ hookEventName: "UserPromptSubmit", additionalContext: parsed.systemMessage });
      expect(Object.keys(parsed).sort()).toEqual(["hookSpecificOutput", "systemMessage"]);
      expect(second).toEqual([]);
      expect(errs).toEqual([]);
    });

    it("warns again in another session", async () => {
      const r = runnerFor(alpha());
      await usageCheck(hookIo(r, payload("one"), env(), []));
      const out: string[] = [];
      await usageCheck(hookIo(r, payload("two"), env(), out));
      expect(out.join("")).toContain("systemMessage");
    });

    it("warns again after the window resets (new key)", async () => {
      await usageCheck(hookIo(runnerFor(alpha()), payload(), env(), []));
      const later = entry("alpha-main", {
        observedAt: observed(0),
        fiveHour: { utilization: 0.9, resetsAt: "2026-12-02T23:30:00.000Z" },
      });
      const out: string[] = [];
      await usageCheck(hookIo(runnerFor(later), payload(), env(), out));
      expect(out.join("")).toContain("is at 90%");
    });

    it("stores the keys per session and drops sessions older than 7 days", async () => {
      const file = join(state, "usage-warned.json");
      writeFileSync(
        file,
        JSON.stringify({
          old: { at: new Date(NOW - 8 * 24 * HOUR).toISOString(), keys: ["x"] },
          recent: { at: new Date(NOW - 6 * 24 * HOUR).toISOString(), keys: ["y"] },
        }),
      );
      await usageCheck(hookIo(runnerFor(alpha()), payload("sess-1"), env(), []));

      const saved = JSON.parse(readFileSync(file, "utf8"));
      expect(Object.keys(saved).sort()).toEqual(["recent", "sess-1"]);
      expect(saved["sess-1"].keys).toEqual(["alpha-main:fiveHour:2026-12-02T18:30:00.000Z"]);
    });

    it("prints nothing below the threshold", async () => {
      const low = entry("alpha-main", { observedAt: observed(0), fiveHour: { utilization: 0.2 }, sevenDay: { utilization: 0.1 } });
      const out: string[] = [];
      await usageCheck(hookIo(runnerFor(low), payload(), env(), out));
      expect(out).toEqual([]);
    });

    it("honours usageWarnAt from the config", async () => {
      writeFileSync(join(root, "config.yaml"), `source: ${root}\nlanesDir: lanes\nstateDir: ${state}\nusageWarnAt: 0.9\n`);
      const out: string[] = [];
      await usageCheck(hookIo(runnerFor(alpha()), payload(), env(), out));
      expect(out).toEqual([]);
    });

    it("prints nothing and does not call agent-shim for a profile account", async () => {
      const r = fakeRunner({});
      const out: string[] = [];
      await usageCheck(hookIo(r, payload(), { CLAUDE_CONFIG_DIR: join(root, "cfgA") }, out));
      expect(out).toEqual([]);
      expect(r.calls).toEqual([]);
    });

    it("never fails the session: errors go to stderr and nothing is printed", async () => {
      const out: string[] = [];
      await usageCheck(hookIo(fakeRunner({ "account show alpha-main --json": { code: 1, stdout: "", stderr: "boom" } }), payload(), env(), out));
      await usageCheck(hookIo(fakeRunner({}), "not json", env(), out));
      expect(out).toEqual([]);
      expect(errs.join("")).toContain("laneswap usage check");
    });

    it("is registered as `laneswap usage check`", async () => {
      const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      await buildProgram({
        cwd: root,
        home: root,
        env: { LANESWAP_CONFIG: join(root, "config.yaml"), CLAUDE_CONFIG_DIR: alphaDir },
        stdin: async () => payload(),
        makeRunner: () => runnerFor(alpha(0)),
        now: () => new Date(NOW),
      }).parseAsync(["node", "laneswap", "usage", "check"]);
      expect(String(out.mock.calls[0]?.[0])).toContain("systemMessage");
    });
  });

  describe("SessionStart line", () => {
    const start = async (r: Runner, env: Record<string, string>) => {
      const out: string[] = [];
      await handoffRead(hookIo(r, JSON.stringify({ session_id: "s", cwd: root, hook_event_name: "SessionStart" }), env, out));
      return out.join("");
    };

    it("adds the usage line for an agent-shim account", async () => {
      const r = fakeRunner({ "account show alpha-main --json": ok(JSON.stringify([alpha()])) });
      expect(await start(r, { CLAUDE_CONFIG_DIR: alphaDir })).toBe("laneswap: account alpha-main: 5h 83%, 7d 41%.\n");
    });

    it("adds nothing when the data is older than 6 hours", async () => {
      const r = fakeRunner({ "account show alpha-main --json": ok(JSON.stringify([alpha(SIX_HOURS + 1)])) });
      expect(await start(r, { CLAUDE_CONFIG_DIR: alphaDir })).toBe("");
    });

    it("adds nothing for a profile account, without calling agent-shim", async () => {
      const r = fakeRunner({});
      expect(await start(r, { CLAUDE_CONFIG_DIR: join(root, "cfgA") })).toBe("");
      expect(r.calls.filter((c) => c[0] === "account")).toEqual([]);
    });
  });
});
