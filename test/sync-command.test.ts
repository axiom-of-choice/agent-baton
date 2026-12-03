import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { which } from "../src/commands/run.js";
import { resolveConfigPath, runCommand } from "../src/commands/sync.js";
import { fakeRunner, type RunResult } from "../src/shim/runner.js";

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
const identities = (names: string[]) =>
  ok(JSON.stringify(names.map((name) => ({ name, active: false, id: name, directory: "/x", allowAmbientCredential: false }))));

function shimScript(present: string[]): Record<string, RunResult> {
  return {
    "identity list --json": identities(present),
    "profile list --json": ok("[]"),
    "rule list --json": ok("[]"),
    "pool list --json": ok("[]"),
  };
}

const homes: string[] = [];

// home/config.yaml points source at home/src; lanes go in home/src/lanes.
function makeHome(
  lanes: Record<string, { identities: string[]; dir: string; instructions?: string[]; devices?: string }>,
  mkdirs = true,
): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-sync-"));
  homes.push(home);
  fs.mkdirSync(path.join(home, "src", "lanes"), { recursive: true });
  fs.mkdirSync(path.join(home, "src", "skills"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "config.yaml"),
    "source: ~/src\nlanesDir: lanes\nskillsDir: skills\nstateDir: ~/state\n",
  );
  for (const [name, c] of Object.entries(lanes)) {
    if (mkdirs) fs.mkdirSync(c.dir.replace(/^~/, home), { recursive: true });
    const instr = c.instructions?.length ? `instructions:\n${c.instructions.map((i) => `  - ${i}`).join("\n")}\n` : "";
    const yaml =
      `lane: ${name}\ndirs:\n  - ${c.dir}\n${c.devices ?? ""}${instr}accounts:\n` +
      c.identities.map((i) => `  - subscription: ${i}`).join("\n") +
      "\n";
    fs.writeFileSync(path.join(home, "src", "lanes", `${name}.yaml`), yaml);
  }
  return home;
}

afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

describe("resolveConfigPath", () => {
  it("prefers the flag, then LANESWAP_CONFIG, then the default", () => {
    expect(resolveConfigPath("/a.yaml", { LANESWAP_CONFIG: "/b.yaml" }, "/h")).toBe("/a.yaml");
    expect(resolveConfigPath(undefined, { LANESWAP_CONFIG: "/b.yaml" }, "/h")).toBe("/b.yaml");
    expect(resolveConfigPath(undefined, {}, "/h")).toBe(path.join("/h", ".config", "laneswap", "config.yaml"));
  });

  it("tells the user to rename BATON_CONFIG when only the old variable is set", () => {
    expect(() => resolveConfigPath(undefined, { BATON_CONFIG: "/b.yaml" }, "/h")).toThrow(
      "rename BATON_CONFIG to LANESWAP_CONFIG",
    );
    expect(resolveConfigPath(undefined, { BATON_CONFIG: "/b.yaml", LANESWAP_CONFIG: "/c.yaml" }, "/h")).toBe("/c.yaml");
    expect(resolveConfigPath("/a.yaml", { BATON_CONFIG: "/b.yaml" }, "/h")).toBe("/a.yaml");
  });

  it("tells the user to move ~/.config/baton when only the old config exists", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-migrate-"));
    homes.push(home);
    fs.mkdirSync(path.join(home, ".config", "baton"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "baton", "config.yaml"), "");
    expect(() => resolveConfigPath(undefined, {}, home)).toThrow("move ~/.config/baton to ~/.config/laneswap");
    fs.mkdirSync(path.join(home, ".config", "laneswap"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "laneswap", "config.yaml"), "");
    expect(resolveConfigPath(undefined, {}, home)).toBe(path.join(home, ".config", "laneswap", "config.yaml"));
  });
});

describe("missing identities (T2.6)", () => {
  const lanes = {
    alpha: { identities: ["alpha"], dir: "~/alpha" },
    other: { identities: ["other"], dir: "~/other" },
  };

  it("sync: prints [missing], runs no ops for that pool, still runs other lanes", async () => {
    const home = makeHome(lanes);
    const runner = fakeRunner(shimScript(["other"]));
    const out = await runCommand({ mode: "sync", configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner });

    expect(out.lines).toContain(
      '[missing] identity alpha: run "laneswap login alpha"',
    );
    expect(runner.calls.some((c) => c.includes("laneswap-alpha"))).toBe(false);
    expect(runner.calls.some((c) => c.includes("@alpha"))).toBe(false);
    expect(runner.calls).toContainEqual(["pool", "add", "laneswap-other", "--identity", "other", "--preference", "listed", "--resume-on-limit"]);
    expect(out.exitCode).toBe(0);
  });

  it("check: exits 1 when an identity is missing and makes no mutating call", async () => {
    const home = makeHome(lanes);
    const runner = fakeRunner(shimScript(["other"]));
    const out = await runCommand({ mode: "check", configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner });

    expect(out.lines.some((l) => l.startsWith("[missing] identity alpha:"))).toBe(true);
    expect(out.lines.some((l) => l.startsWith("[drift] agent-shim pool add laneswap-other"))).toBe(true);
    expect(runner.calls.every((c) => c.at(-1) === "--json")).toBe(true);
    expect(out.exitCode).toBe(1);
  });

  it("identity list failing: no shim ops run and exit 1", async () => {
    const home = makeHome(lanes);
    const runner = fakeRunner({ "identity list --json": { code: 1, stdout: "", stderr: "boom" } });
    const out = await runCommand({ mode: "sync", configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner });

    expect(out.lines).toContain("[error] identity list --json: boom");
    expect(runner.calls.some((c) => c[0] === "pool" || c[0] === "profile" || c[0] === "rule")).toBe(false);
    expect(out.exitCode).toBe(1);
  });
});

describe("no subscription accounts", () => {
  it("sync skips agent-shim entirely when only profile accounts exist", async () => {
    const home = makeHome({});
    fs.mkdirSync(path.join(home, "src", "lanes"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "src", "lanes", "api.yaml"),
      `lane: api\ndirs:\n  - ~/api\naccounts:\n  - profile: ~/api-profile\n`,
    );
    const runner = fakeRunner({ "identity list --json": { code: 127, stdout: "", stderr: "spawn agent-shim ENOENT" } });
    const out = await runCommand({ mode: "sync", configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner });

    expect(out.lines.some((l) => l.startsWith("[error]"))).toBe(false);
    expect(runner.calls).toEqual([]);
    expect(out.exitCode).toBe(0);
  });
});

describe("sync and check", () => {
  it("sync writes instruction files and symlinks, and reports them as created", async () => {
    const home = makeHome({
      alpha: { identities: ["alpha"], dir: "~/alpha", instructions: ["~/src/base.md"] },
    });
    const runner = fakeRunner(shimScript(["alpha"]));
    const out = await runCommand({ mode: "sync", configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner });

    const link = path.join(home, "alpha", "CLAUDE.md");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(out.lines).toContain(`[created] ${link}`);
    expect(out.lines.some((l) => l.startsWith("[shim] agent-shim pool add laneswap-alpha"))).toBe(true);
    expect(out.exitCode).toBe(0);
  });

  it("check prints ok and exits 0 when there is nothing to report", async () => {
    const home = makeHome({});
    const cfg = path.join(home, "config.yaml");
    await runCommand({ mode: "sync", configPath: cfg, home, makeRunner: () => fakeRunner({}) });
    const out = await runCommand({ mode: "check", configPath: cfg, home, makeRunner: () => fakeRunner({}) });
    expect(out).toEqual({ lines: ["ok"], exitCode: 0 });
  });

  it("check writes nothing", async () => {
    const home = makeHome({
      alpha: { identities: ["alpha"], dir: "~/alpha", instructions: ["~/src/base.md"] },
    });
    const runner = fakeRunner(shimScript(["alpha"]));
    const out = await runCommand({ mode: "check", configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner });

    expect(fs.existsSync(path.join(home, "alpha", "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(home, "state", "lanes.json"))).toBe(false);
    expect(out.lines.some((l) => l.startsWith("[would create]"))).toBe(true);
    expect(out.lines.some((l) => l.startsWith("[created]"))).toBe(false);
    expect(out.exitCode).toBe(1);
  });

  it("invalid manifests print [invalid] and exit 2 without calling the shim", async () => {
    const home = makeHome({
      alpha: { identities: ["alpha"], dir: "~/alpha" },
      other: { identities: ["alpha"], dir: "~/other" },
    });
    const runner = fakeRunner({});
    const out = await runCommand({ mode: "sync", configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner });

    expect(out.lines.some((l) => l.startsWith('[invalid] identity "alpha" is used by'))).toBe(true);
    expect(out.exitCode).toBe(2);
    expect(runner.calls).toEqual([]);
  });
});

describe("devices and missing folders (T6.5)", () => {
  const devices = "devices:\n  laptop:\n    dirs:\n      - ~/lap\n";
  const one = { alpha: { identities: ["alpha"], dir: "~/alpha", instructions: ["~/src/base.md"], devices } };
  const run = (home: string, mode: "sync" | "check", extra: object = {}) =>
    runCommand({
      mode,
      configPath: path.join(home, "config.yaml"),
      home,
      makeRunner: () => fakeRunner(shimScript(["alpha"])),
      device: "laptop",
      isTTY: false,
      ...extra,
    });
  const lanesJson = (home: string) => JSON.parse(fs.readFileSync(path.join(home, "state", "lanes.json"), "utf8"));

  it("uses the folders of this device and stores them in lanes.json", async () => {
    const home = makeHome(one, false);
    fs.mkdirSync(path.join(home, "lap"));
    const out = await run(home, "sync");
    expect(lanesJson(home)[0].dirs).toEqual([path.join(home, "lap")]);
    expect(fs.lstatSync(path.join(home, "lap", "CLAUDE.md")).isSymbolicLink()).toBe(true);
    expect(out.exitCode).toBe(0);
  });

  it("falls back to dirs on another device", async () => {
    const home = makeHome(one);
    await run(home, "sync", { device: "desktop" });
    expect(lanesJson(home)[0].dirs).toEqual([path.join(home, "alpha")]);
  });

  it("missing folder with y: creates it and links inside", async () => {
    const home = makeHome(one, false);
    const prompts: string[] = [];
    const out = await run(home, "sync", { isTTY: true, ask: async (p: string) => (prompts.push(p), "y") });
    expect(prompts).toEqual([`create ${path.join(home, "lap")} for lane alpha? [y/N] `]);
    expect(out.lines).toContain(`[created dir] ${path.join(home, "lap")}`);
    expect(fs.existsSync(path.join(home, "lap", "CLAUDE.md"))).toBe(true);
  });

  it("missing folder with n: skips it, drops its files, keeps the shim rule", async () => {
    const home = makeHome(one, false);
    const runner = fakeRunner(shimScript(["alpha"]));
    const out = await run(home, "sync", { isTTY: true, ask: async () => "n", makeRunner: () => runner });
    expect(out.lines).toContain(`[skipped] ${path.join(home, "lap")}: does not exist`);
    expect(fs.existsSync(path.join(home, "lap"))).toBe(false);
    expect(runner.calls.some((c) => c.includes("rule") && c.includes(path.join(home, "lap")))).toBe(true);
    expect(out.exitCode).toBe(0);
  });

  it("missing folder without a terminal: skips without asking", async () => {
    const home = makeHome(one, false);
    const ask = async () => {
      throw new Error("must not ask");
    };
    const out = await run(home, "sync", { ask });
    expect(out.lines).toContain(`[skipped] ${path.join(home, "lap")}: does not exist`);
    expect(fs.existsSync(path.join(home, "lap"))).toBe(false);
  });

  it("check reports the missing folder and exits 1", async () => {
    const home = makeHome(one, false);
    const out = await run(home, "check");
    expect(out.lines).toContain(`[missing dir] ${path.join(home, "lap")}`);
    expect(out.exitCode).toBe(1);
    expect(fs.existsSync(path.join(home, "lap"))).toBe(false);
  });

  it("which finds the lane from a device folder through lanes.json, with no device logic", async () => {
    const home = makeHome(one, false);
    fs.mkdirSync(path.join(home, "lap", "app"), { recursive: true });
    await run(home, "sync");
    const out = await which({
      cwd: fs.realpathSync(path.join(home, "lap", "app")),
      home,
      env: { LANESWAP_CONFIG: path.join(home, "config.yaml") },
      agent: "claude",
      accountIndex: 1,
      passthrough: [],
      makeRunner: () => fakeRunner({}),
    });
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("alpha");
  });
});

describe("sync --prune", () => {
  const poolOf = (name: string) => ({ name, identities: ["alpha-main"], preference: "listed", resumeOnLimit: true });
  const staleScript = (): Record<string, RunResult> => ({
    ...shimScript(["alpha-main"]),
    "profile list --json": ok(JSON.stringify([{ name: "laneswap-old" }, { name: "baton-x" }])),
    "rule list --json": ok(
      JSON.stringify([
        { path: "/old/dir", configProfile: "laneswap-old" },
        { path: "/baton/dir", configProfile: "baton-x" },
      ]),
    ),
    "pool list --json": ok(JSON.stringify([poolOf("laneswap-old"), poolOf("baton-pool"), poolOf("laneswap-alpha")])),
  });
  const removals = (calls: string[][]) => calls.filter((c) => c[1] === "remove").map((c) => c.join(" "));
  const request = (home: string, runner: ReturnType<typeof fakeRunner>, mode: "sync" | "check", prune?: boolean) => ({
    mode, prune, configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner, device: "d", isTTY: false,
  });

  it("removes only stale laneswap-* objects: rules, then pool, then profile", async () => {
    const home = makeHome({ alpha: { identities: ["alpha-main"], dir: "~/alpha" } });
    const runner = fakeRunner(staleScript());
    const out = await runCommand(request(home, runner, "sync", true));
    expect(removals(runner.calls)).toEqual(["rule remove /old/dir --yes", "pool remove laneswap-old --yes", "profile remove laneswap-old --yes"]);
    expect(out.lines).toContain("[pruned] agent-shim rule remove /old/dir --yes");
    expect(out.exitCode).toBe(0);
  });

  it("without --prune lists the stale objects and removes nothing", async () => {
    const home = makeHome({ alpha: { identities: ["alpha-main"], dir: "~/alpha" } });
    const runner = fakeRunner(staleScript());
    const out = await runCommand(request(home, runner, "sync"));
    expect(removals(runner.calls)).toEqual([]);
    expect(out.lines).toContain("[stale] pool laneswap-old (run laneswap sync --prune to remove)");
    expect(out.lines).toContain("[stale] rule /old/dir (run laneswap sync --prune to remove)");
    expect(out.lines.join("\n")).not.toContain("baton");
  });

  it("check lists the stale objects and removes nothing", async () => {
    const home = makeHome({ alpha: { identities: ["alpha-main"], dir: "~/alpha" } });
    const runner = fakeRunner(staleScript());
    const out = await runCommand(request(home, runner, "check"));
    expect(out.lines).toContain("[stale] pool laneswap-old");
    expect(out.lines).toContain("[stale] profile laneswap-old");
    expect(removals(runner.calls)).toEqual([]);
  });

  it("does not prune the pool of a lane whose identity is missing", async () => {
    const home = makeHome({ alpha: { identities: ["alpha-main"], dir: "~/alpha" } });
    const runner = fakeRunner({ ...staleScript(), "identity list --json": identities([]) });
    await runCommand(request(home, runner, "sync", true));
    expect(removals(runner.calls).join("\n")).not.toContain("laneswap-alpha");
  });
});
