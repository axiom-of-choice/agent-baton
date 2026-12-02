import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { login, type Spawner } from "../src/commands/login.js";
import { fakeRunner } from "../src/shim/runner.js";

type Call = { kind: "capture" | "interactive"; cmd: string; args: string[]; env: Record<string, string> };

function fakeSpawner(opts: { signedOut?: string[]; failLogin?: string[] } = {}): Spawner & { calls: Call[] } {
  const calls: Call[] = [];
  const lane = (env: Record<string, string>) => path.basename(env.CODEX_HOME ?? "");
  return {
    calls,
    async capture(cmd, args, env) {
      calls.push({ kind: "capture", cmd, args, env });
      return { code: opts.signedOut?.includes(lane(env)) ? 1 : 0, stdout: "", stderr: "" };
    },
    async interactive(cmd, args, env) {
      calls.push({ kind: "interactive", cmd, args, env });
      return opts.failLogin?.includes(lane(env)) ? 1 : 0;
    },
  };
}

const homes: string[] = [];
function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-codex-login-"));
  homes.push(home);
  fs.mkdirSync(path.join(home, "src", "lanes"), { recursive: true });
  fs.mkdirSync(path.join(home, "proj"), { recursive: true });
  fs.mkdirSync(path.join(home, "proj2"), { recursive: true });
  fs.writeFileSync(path.join(home, "config.yaml"), "source: ~/src\nlanesDir: lanes\nstateDir: ~/state\n");
  const lane = (name: string, dir: string, agents: string) =>
    fs.writeFileSync(
      path.join(home, "src", "lanes", `${name}.yaml`),
      `lane: ${name}\ndirs:\n  - ~/${dir}\naccounts:\n  - profile: ~/cfg-${name}\nagents: ${agents}\n`,
    );
  lane("alpha", "proj", "[claude, codex]");
  lane("beta", "proj2", "[claude]");
  return home;
}
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const run = (home: string, spawner: Spawner, extra: { agent?: "claude" | "codex"; lane?: string; account?: string } = {}) =>
  login({ configPath: path.join(home, "config.yaml"), home, makeRunner: () => fakeRunner({}), spawner, log: () => {}, ...extra });

describe("login --agent codex", () => {
  it("reports a signed-in lane without logging in", async () => {
    const home = makeHome();
    const sp = fakeSpawner();
    const out = await run(home, sp, { agent: "codex" });
    expect(out).toEqual({ lines: ["[ok] codex alpha signed in"], exitCode: 0 });
    expect(sp.calls).toEqual([
      { kind: "capture", cmd: "codex", args: ["login", "status"], env: { CODEX_HOME: path.join(home, "state", "codex", "alpha") } },
    ]);
  });

  it("runs the interactive login for a lane that is signed out", async () => {
    const home = makeHome();
    const sp = fakeSpawner({ signedOut: ["alpha"] });
    const out = await run(home, sp, { agent: "codex" });
    expect(out).toEqual({ lines: ["[signed in] codex alpha"], exitCode: 0 });
    expect(sp.calls[1]).toEqual({
      kind: "interactive",
      cmd: "codex",
      args: ["login"],
      env: { CODEX_HOME: path.join(home, "state", "codex", "alpha") },
    });
  });

  it("reports a failing login and exits 1", async () => {
    const home = makeHome();
    const out = await run(home, fakeSpawner({ signedOut: ["alpha"], failLogin: ["alpha"] }), { agent: "codex" });
    expect(out).toEqual({ lines: ["[error] codex alpha: exit 1"], exitCode: 1 });
  });

  it("rejects a lane that does not enable codex", async () => {
    const out = await run(makeHome(), fakeSpawner(), { agent: "codex", lane: "beta" });
    expect(out.exitCode).toBe(1);
    expect(out.lines[0]).toContain('lane "beta" does not enable codex');
  });

  it("without --agent also signs in codex lanes after the existing accounts", async () => {
    const home = makeHome();
    const out = await run(home, fakeSpawner());
    expect(out.lines).toEqual([
      `[ok] profile ${path.join(home, "cfg-alpha")} signed in`,
      `[ok] profile ${path.join(home, "cfg-beta")} signed in`,
      "[ok] codex alpha signed in",
    ]);
  });

  it("--agent claude skips codex", async () => {
    const sp = fakeSpawner();
    await run(makeHome(), sp, { agent: "claude" });
    expect(sp.calls.some((c) => c.cmd === "codex")).toBe(false);
  });
});
