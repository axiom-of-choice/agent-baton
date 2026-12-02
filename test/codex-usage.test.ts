import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { fakeRunner } from "../src/shim/runner.js";
import { codexUsage } from "../src/usage/codex.js";

const line = (timestamp: string, rate_limits: unknown) =>
  JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count", info: null, rate_limits } });
const win = (used_percent: number, window_minutes: number, resets_at: number | null) => ({ used_percent, window_minutes, resets_at });

type Tree = Record<string, string[] | string>;
function fsOver(tree: Tree) {
  return {
    readDir: (p: string): string[] => {
      const v = tree[p];
      if (!Array.isArray(v)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return v;
    },
    readFile: (p: string): string => {
      const v = tree[p];
      if (typeof v !== "string") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return v;
    },
  };
}

const H = "/c";
const S = `${H}/sessions`;

describe("codexUsage", () => {
  it("reads both windows from the latest rate_limits line of the newest rollout", () => {
    const newest = "rollout-2026-12-02T16-45-00-b.jsonl";
    const tree: Tree = {
      [S]: ["2026"],
      [`${S}/2026`]: ["12"],
      [`${S}/2026/12`]: ["01", "02"],
      [`${S}/2026/12/02`]: ["rollout-2026-12-02T10-00-00-a.jsonl", newest],
      [`${S}/2026/12/02/${newest}`]: [
        line("2026-12-02T16:45:01.000Z", { primary: win(10, 300, 1_800_000_000), secondary: null }),
        JSON.stringify({ timestamp: "2026-12-02T16:46:00.000Z", type: "event_msg", payload: { type: "other" } }),
        line("2026-12-02T16:47:00.000Z", { primary: win(42.5, 300, 1_800_000_000), secondary: win(7, 10080, 1_800_500_000) }),
        "",
      ].join("\n"),
    };
    const { readDir, readFile } = fsOver(tree);
    expect(codexUsage(H, readDir, readFile)).toEqual({
      fiveHour: { utilization: 0.425, resetsAt: new Date(1_800_000_000_000).toISOString() },
      sevenDay: { utilization: 0.07, resetsAt: new Date(1_800_500_000_000).toISOString() },
      observedAt: "2026-12-02T16:47:00.000Z",
    });
  });

  it("leaves sevenDay out when secondary is null", () => {
    const f = "rollout-2026-12-02T16-45-00-b.jsonl";
    const { readDir, readFile } = fsOver({
      [S]: ["2026"],
      [`${S}/2026`]: ["12"],
      [`${S}/2026/12`]: ["02"],
      [`${S}/2026/12/02`]: [f],
      [`${S}/2026/12/02/${f}`]: line("2026-12-02T16:45:01.000Z", { primary: win(10, 300, null), secondary: null }),
    });
    expect(codexUsage(H, readDir, readFile)).toEqual({ fiveHour: { utilization: 0.1 }, observedAt: "2026-12-02T16:45:01.000Z" });
  });

  it("maps a lone 10080-minute primary window to sevenDay", () => {
    const f = "rollout-x.jsonl";
    const { readDir, readFile } = fsOver({
      [S]: ["2026"],
      [`${S}/2026`]: ["12"],
      [`${S}/2026/12`]: ["02"],
      [`${S}/2026/12/02`]: [f],
      [`${S}/2026/12/02/${f}`]: line("t", { primary: win(150, 10080, null), secondary: null }),
    });
    expect(codexUsage(H, readDir, readFile).sevenDay).toEqual({ utilization: 1.5 });
  });

  it("returns an empty object without rollouts or without a sessions folder", () => {
    const none = fsOver({});
    expect(codexUsage(H, none.readDir, none.readFile)).toEqual({});
    const empty = fsOver({ [S]: [] });
    expect(codexUsage(H, empty.readDir, empty.readFile)).toEqual({});
  });

  it("looks only at the two newest day folders", () => {
    const f = "rollout-x.jsonl";
    const { readDir, readFile } = fsOver({
      [S]: ["2026"],
      [`${S}/2026`]: ["11", "12"],
      [`${S}/2026/11`]: ["30"],
      [`${S}/2026/12`]: ["01", "02"],
      [`${S}/2026/12/01`]: [],
      [`${S}/2026/12/02`]: [],
      [`${S}/2026/11/30`]: [f],
      [`${S}/2026/11/30/${f}`]: line("t", { primary: win(1, 300, null), secondary: null }),
    });
    expect(codexUsage(H, readDir, readFile)).toEqual({});
  });
});

describe("laneswap usage with a codex lane", () => {
  let root: string;
  let logs: string[];
  let saved: typeof process.exitCode;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "laneswap-codex-usage-")));
    const state = join(root, "state");
    const home = join(state, "codex", "acme");
    const day = join(home, "sessions", "2026", "12", "02");
    mkdirSync(day, { recursive: true });
    writeFileSync(
      join(day, "rollout-2026-12-02T16-45-00-a.jsonl"),
      line("2026-12-02T16:50:00.000Z", { primary: win(30, 300, 1_800_000_000), secondary: win(5, 10080, 1_800_500_000) }) + "\n",
    );
    writeFileSync(join(root, "config.yaml"), `source: ${root}\nlanesDir: lanes\nstateDir: ${state}\n`);
    writeFileSync(
      join(state, "lanes.json"),
      JSON.stringify([
        { lane: "acme", dirs: [root], accounts: [{ kind: "profile", configDir: join(root, "cfgA") }], agents: ["claude", "codex"], codexHome: home },
        { lane: "other", dirs: [join(root, "o")], accounts: [{ kind: "profile", configDir: join(root, "cfgB") }], agents: ["claude"] },
      ]),
    );
    logs = [];
    saved = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => logs.push(a.join(" ")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = saved;
    rmSync(root, { recursive: true, force: true });
  });

  it("adds an account = codex row after the lane's accounts", async () => {
    await buildProgram({
      cwd: root,
      home: root,
      env: { LANESWAP_CONFIG: join(root, "config.yaml") },
      stdin: async () => "",
      makeRunner: () => fakeRunner({}),
      now: () => new Date("2026-12-02T17:00:00.000Z"),
    }).parseAsync(["node", "laneswap", "usage", "--json"]);
    const rows = JSON.parse(logs[0]!);
    expect(rows.map((r: { lane: string; account: string }) => [r.lane, r.account])).toEqual([
      ["acme", join(root, "cfgA")],
      ["acme", "codex"],
      ["other", join(root, "cfgB")],
    ]);
    expect(rows[1]).toMatchObject({ fiveHour: "30%", sevenDay: "5%", seen: "10m" });
  });
});
