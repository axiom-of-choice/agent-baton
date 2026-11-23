import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

// home/config.yaml points source at home/src; clients go in home/src/clients.
function makeHome(clients: Record<string, { identities: string[]; dir: string; instructions?: string[] }>): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-sync-"));
  homes.push(home);
  fs.mkdirSync(path.join(home, "src", "clients"), { recursive: true });
  fs.mkdirSync(path.join(home, "src", "skills"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "config.yaml"),
    "source: ~/src\nclientsDir: clients\nskillsDir: skills\nstateDir: ~/state\n",
  );
  for (const [name, c] of Object.entries(clients)) {
    const instr = c.instructions?.length ? `instructions:\n${c.instructions.map((i) => `  - ${i}`).join("\n")}\n` : "";
    const yaml =
      `client: ${name}\ndirs:\n  - ${c.dir}\n${instr}accounts:\n` +
      c.identities.map((i) => `  - subscription: ${i}`).join("\n") +
      "\n";
    fs.writeFileSync(path.join(home, "src", "clients", `${name}.yaml`), yaml);
  }
  return home;
}

afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

describe("resolveConfigPath", () => {
  it("prefers the flag, then BATON_CONFIG, then the default", () => {
    expect(resolveConfigPath("/a.yaml", { BATON_CONFIG: "/b.yaml" }, "/h")).toBe("/a.yaml");
    expect(resolveConfigPath(undefined, { BATON_CONFIG: "/b.yaml" }, "/h")).toBe("/b.yaml");
    expect(resolveConfigPath(undefined, {}, "/h")).toBe(path.join("/h", ".config", "baton", "config.yaml"));
  });
});

describe("missing identities (T2.6)", () => {
  const clients = {
    alpha: { identities: ["alpha"], dir: "~/alpha" },
    other: { identities: ["other"], dir: "~/other" },
  };

  it("sync: prints [missing], runs no ops for that pool, still runs other clients", async () => {
    const home = makeHome(clients);
    const runner = fakeRunner(shimScript(["other"]));
    const out = await runCommand({ mode: "sync", configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner });

    expect(out.lines).toContain(
      '[missing] identity alpha: run "agent-shim identity add alpha" then "agent-shim run @alpha" and /login',
    );
    expect(runner.calls.some((c) => c.includes("baton-alpha"))).toBe(false);
    expect(runner.calls.some((c) => c.includes("@alpha"))).toBe(false);
    expect(runner.calls).toContainEqual(["pool", "add", "baton-other", "--identity", "other", "--preference", "listed", "--resume-on-limit"]);
    expect(out.exitCode).toBe(0);
  });

  it("check: exits 1 when an identity is missing and makes no mutating call", async () => {
    const home = makeHome(clients);
    const runner = fakeRunner(shimScript(["other"]));
    const out = await runCommand({ mode: "check", configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner });

    expect(out.lines.some((l) => l.startsWith("[missing] identity alpha:"))).toBe(true);
    expect(out.lines.some((l) => l.startsWith("[drift] agent-shim pool add baton-other"))).toBe(true);
    expect(runner.calls.every((c) => c.at(-1) === "--json")).toBe(true);
    expect(out.exitCode).toBe(1);
  });

  it("identity list failing: no shim ops run and exit 1", async () => {
    const home = makeHome(clients);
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
    fs.mkdirSync(path.join(home, "src", "clients"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "src", "clients", "api.yaml"),
      `client: api\ndirs:\n  - ~/api\naccounts:\n  - profile: ~/api-profile\n`,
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
    expect(out.lines.some((l) => l.startsWith("[shim] agent-shim pool add baton-alpha"))).toBe(true);
    expect(out.exitCode).toBe(0);
  });

  it("check writes nothing", async () => {
    const home = makeHome({
      alpha: { identities: ["alpha"], dir: "~/alpha", instructions: ["~/src/base.md"] },
    });
    const runner = fakeRunner(shimScript(["alpha"]));
    const out = await runCommand({ mode: "check", configPath: path.join(home, "config.yaml"), home, makeRunner: () => runner });

    expect(fs.existsSync(path.join(home, "alpha"))).toBe(false);
    expect(fs.existsSync(path.join(home, "state", "clients.json"))).toBe(false);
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
