import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  autoSyncCheck,
  bucketCheck,
  codexCheck,
  doctor,
  driftCheck,
  type DoctorRequest,
  identitiesCheck,
  lanesFileCheck,
  legacyCheck,
  loadCheck,
  PLUGIN,
  pluginCheck,
  secretFilesCheck,
  shimCheck,
  staleCheck,
} from "../src/commands/doctor.js";
import { runCommand } from "../src/commands/sync.js";
import { ConfigSchema } from "../src/manifest/schema.js";
import { memoryStore } from "../src/sessions/store.js";
import { fakeRunner, type RunResult } from "../src/shim/runner.js";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const bad = (stderr = "boom"): RunResult => ({ code: 1, stdout: "", stderr });
const list = (names: string[]) => ok(JSON.stringify(names.map((name) => ({ name }))));

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const BUCKET = "sessions:\n  mode: bucket\n  bucket:\n    endpoint: https://r2.example.com\n    name: my-bucket\n";

type Fixture = { home: string; cfg: string; state: string };

// home/config.yaml, one lane "alpha" (claude + codex, subscription alpha-main) and one "beta" (a profile).
function makeHome(opts: { extraConfig?: string; lanes?: boolean } = {}): Fixture {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-doctor-")));
  homes.push(home);
  const cfg = path.join(home, "config.yaml");
  const state = path.join(home, "state");
  fs.mkdirSync(path.join(home, "src", "lanes"), { recursive: true });
  fs.mkdirSync(path.join(home, "alpha"), { recursive: true });
  fs.mkdirSync(path.join(home, "beta"), { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(cfg, `source: ~/src\nlanesDir: lanes\nstateDir: ~/state\n${opts.extraConfig ?? ""}`);
  fs.writeFileSync(
    path.join(home, "src", "lanes", "alpha.yaml"),
    "lane: alpha\ndirs:\n  - ~/alpha\naccounts:\n  - subscription: alpha-main\nagents: [claude, codex]\n",
  );
  fs.writeFileSync(path.join(home, "src", "lanes", "beta.yaml"), "lane: beta\ndirs:\n  - ~/beta\naccounts:\n  - profile: ~/cfg-beta\n");
  if (opts.lanes !== false) fs.writeFileSync(path.join(state, "lanes.json"), "[]");
  return { home, cfg, state };
}

const loadOf = (f: Fixture) => {
  const r = loadCheck({ configPath: f.cfg, home: f.home, env: {}, device: "mac" });
  if (!r.loaded) throw new Error("fixture did not load");
  return r.loaded;
};

const request = (f: Fixture, runner = fakeRunner({}), over: Partial<DoctorRequest> = {}): DoctorRequest => ({
  configPath: f.cfg,
  home: f.home,
  env: { CLAUDE_CONFIG_DIR: path.join(f.home, ".claude") },
  makeRunner: () => runner,
  platform: "darwin",
  uid: 501,
  device: "mac",
  ...over,
});

const put = (file: string, text: string, mode = 0o600) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
  fs.chmodSync(file, mode);
};

describe("loadCheck", () => {
  it("is ok when the config and lanes load", () => {
    const f = makeHome();
    expect(loadCheck({ configPath: f.cfg, home: f.home, env: {}, device: "mac" }).check).toMatchObject({ level: "ok", name: "config" });
  });
  it("fails when the config file is missing", () => {
    const f = makeHome();
    const r = loadCheck({ configPath: path.join(f.home, "nope.yaml"), home: f.home, env: {}, device: "mac" });
    expect(r.check.level).toBe("fail");
    expect(r.loaded).toBeUndefined();
  });
});

describe("lanesFileCheck", () => {
  it("is ok when lanes.json exists", () => {
    expect(lanesFileCheck(makeHome().state).level).toBe("ok");
  });
  it("fails and says to run sync when it is missing", () => {
    const c = lanesFileCheck(makeHome({ lanes: false }).state);
    expect(c.level).toBe("fail");
    expect(c.detail).toContain("run laneswap sync");
  });
});

describe("shimCheck", () => {
  it("is ok when --version answers", async () => {
    const c = await shimCheck(fakeRunner({ "--version": ok("14.20.1\n") }), "agent-shim");
    expect(c).toEqual({ level: "ok", name: "agent-shim", detail: "agent-shim 14.20.1" });
  });
  it("fails when it does not", async () => {
    expect((await shimCheck(fakeRunner({ "--version": bad() }), "agent-shim")).level).toBe("fail");
  });
});

describe("driftCheck", () => {
  it("warns with the number of pending changes", async () => {
    const f = makeHome();
    const c = await driftCheck(request(f));
    expect(c.level).toBe("warn");
    expect(c.detail).toMatch(/^\d+ pending changes/);
  });
  it("is ok when nothing would change", async () => {
    const f = makeHome();
    fs.rmSync(path.join(f.home, "src", "lanes", "alpha.yaml"));
    await runCommand({ mode: "sync", configPath: f.cfg, home: f.home, makeRunner: () => fakeRunner({}), device: "mac", isTTY: false, ask: async () => "" });
    expect((await driftCheck(request(f))).level).toBe("ok");
  });
});

describe("staleCheck and legacyCheck", () => {
  it("warns about stale laneswap-* objects", async () => {
    const plan = loadOf(makeHome()).plan;
    const runner = fakeRunner({ "profile list --json": list(["laneswap-old"]), "rule list --json": ok("[]"), "pool list --json": ok("[]") });
    const c = await staleCheck(plan, runner);
    expect(c.level).toBe("warn");
    expect(c.detail).toContain("profile laneswap-old");
  });
  it("is ok with none", async () => {
    const plan = loadOf(makeHome()).plan;
    const runner = fakeRunner({ "profile list --json": ok("[]"), "rule list --json": ok("[]"), "pool list --json": ok("[]") });
    expect((await staleCheck(plan, runner)).level).toBe("ok");
  });
  it("warns about baton-* pools and profiles with the removal command", async () => {
    const runner = fakeRunner({ "pool list --json": list(["baton-alpha", "laneswap-alpha"]), "profile list --json": list(["baton-x"]) });
    const c = await legacyCheck(runner, "agent-shim");
    expect(c.level).toBe("warn");
    expect(c.detail).toBe("agent-shim pool remove baton-alpha --yes; agent-shim profile remove baton-x --yes");
  });
  it("is ok without baton-* objects", async () => {
    const runner = fakeRunner({ "pool list --json": list(["laneswap-alpha"]), "profile list --json": ok("[]") });
    expect((await legacyCheck(runner, "agent-shim")).level).toBe("ok");
  });
});

describe("identitiesCheck", () => {
  it("is ok when every subscription identity exists", async () => {
    const plan = loadOf(makeHome()).plan;
    expect((await identitiesCheck(plan, fakeRunner({ "identity list --json": list(["alpha-main"]) }))).level).toBe("ok");
  });
  it("fails with the login command when one is missing", async () => {
    const plan = loadOf(makeHome()).plan;
    const c = await identitiesCheck(plan, fakeRunner({ "identity list --json": list([]) }));
    expect(c.level).toBe("fail");
    expect(c.detail).toContain("alpha-main");
    expect(c.detail).toContain("run laneswap login");
  });
});

describe("codexCheck", () => {
  it("warns when a codex lane has no auth.json", () => {
    const c = codexCheck(loadOf(makeHome()).plan);
    expect(c.level).toBe("warn");
    expect(c.detail).toBe("alpha: laneswap login --agent codex --lane alpha");
  });
  it("is ok when auth.json exists", () => {
    const f = makeHome();
    put(path.join(f.state, "codex", "alpha", "auth.json"), "SECRET-TOKEN");
    expect(codexCheck(loadOf(f).plan).level).toBe("ok");
  });
});

describe("secretFilesCheck", () => {
  const files = (f: Fixture) => [path.join(f.home, ".config", "laneswap", "sessions.key"), path.join(f.home, ".config", "laneswap", "r2-credentials")];
  it("is ok for both files with mode 600", () => {
    const f = makeHome({ extraConfig: BUCKET });
    for (const p of files(f)) put(p, "x");
    const l = loadOf(f);
    expect(secretFilesCheck(l.config, f.home, l.source).level).toBe("ok");
  });
  it("fails for a missing file and for a wrong mode", () => {
    const f = makeHome({ extraConfig: BUCKET });
    put(files(f)[0]!, "x", 0o644);
    const l = loadOf(f);
    const c = secretFilesCheck(l.config, f.home, l.source);
    expect(c.level).toBe("fail");
    expect(c.detail).toContain("sessions.key has mode 644");
    expect(c.detail).toContain("r2-credentials is missing");
  });
  it("is ok outside bucket mode", () => {
    const f = makeHome();
    const l = loadOf(f);
    expect(secretFilesCheck(l.config, f.home, l.source).level).toBe("ok");
  });
});

describe("bucketCheck", () => {
  const CREDS = "R2_ACCESS_KEY_ID=AKIDEXAMPLE\nR2_SECRET_ACCESS_KEY=s3cr3t-value\n";
  const setup = () => {
    const f = makeHome({ extraConfig: BUCKET });
    put(path.join(f.home, ".config", "laneswap", "r2-credentials"), CREDS);
    return { f, l: loadOf(f) };
  };
  it("is ok when the format object is readable and supported", async () => {
    const { f, l } = setup();
    const c = await bucketCheck(request(f, undefined, { makeStore: () => memoryStore() }), l.config, l.source, true);
    expect(c.level).toBe("ok");
  });
  it("fails on an unsupported format", async () => {
    const { f, l } = setup();
    const store = memoryStore();
    await store.put("_format", new TextEncoder().encode('{"format":99}'), {});
    const c = await bucketCheck(request(f, undefined, { makeStore: () => store }), l.config, l.source, true);
    expect(c.level).toBe("fail");
    expect(c.detail).toContain("format 99");
  });
  it("fails with only the error type and message, never the credentials", async () => {
    const { f, l } = setup();
    const boom = {
      ...memoryStore(),
      get: async (): Promise<never> => {
        throw new TypeError("fetch failed https://AKIDEXAMPLE:s3cr3t-value@r2.example.com/x");
      },
    };
    const c = await bucketCheck(request(f, undefined, { makeStore: () => boom }), l.config, l.source, true);
    expect(c.level).toBe("fail");
    expect(c.detail).toContain("TypeError: fetch failed");
    expect(c.detail).not.toContain("s3cr3t-value");
    expect(c.detail).not.toContain("AKIDEXAMPLE");
  });
  it("is skipped with --offline and never builds a store", async () => {
    const { f, l } = setup();
    const makeStore = () => {
      throw new Error("must not run");
    };
    const c = await bucketCheck(request(f, undefined, { offline: true, makeStore }), l.config, l.source, true);
    expect(c).toMatchObject({ level: "ok", detail: "skipped (--offline)" });
  });
});

describe("autoSyncCheck", () => {
  const base = { source: "s", lanesDir: "l" };
  const cfg = (autoSync: string | undefined) => ConfigSchema.parse(autoSync ? { ...base, sessions: { mode: "syncthing", autoSync } } : base);
  const plist = (f: Fixture, minutes: number) =>
    put(path.join(f.home, "Library", "LaunchAgents", "app.laneswap.sessions-sync.plist"), `<key>StartInterval</key>\n<integer>${minutes * 60}</integer>`);
  const loaded = { "print gui/501/app.laneswap.sessions-sync": ok() };
  it("is ok when not set", async () => {
    expect((await autoSyncCheck(request(makeHome()), cfg(undefined))).level).toBe("ok");
  });
  it("is ok when installed with the interval and loaded", async () => {
    const f = makeHome();
    plist(f, 15);
    expect((await autoSyncCheck(request(f, fakeRunner(loaded)), cfg("15m"))).level).toBe("ok");
  });
  it("warns when not installed", async () => {
    const c = await autoSyncCheck(request(makeHome(), fakeRunner(loaded)), cfg("15m"));
    expect(c.level).toBe("warn");
    expect(c.detail).toContain("not installed");
  });
  it("warns on another interval and when not loaded", async () => {
    const f = makeHome();
    plist(f, 30);
    const c = await autoSyncCheck(request(f, fakeRunner({ "print gui/501/app.laneswap.sessions-sync": bad() })), cfg("15m"));
    expect(c.level).toBe("warn");
    expect(c.detail).toContain("every 30 minutes, config says 15m");
    expect(c.detail).toContain("not loaded");
  });
});

describe("pluginCheck", () => {
  const list = (f: Fixture) => path.join(f.home, ".claude", "plugins", "installed_plugins.json");
  it("is ok when the plugin is listed", () => {
    const f = makeHome();
    put(list(f), JSON.stringify({ version: 2, plugins: { [PLUGIN]: [{}] } }));
    expect(pluginCheck({}, f.home).level).toBe("ok");
  });
  it("warns when it is not listed", () => {
    const f = makeHome();
    put(list(f), JSON.stringify({ version: 2, plugins: {} }));
    expect(pluginCheck({}, f.home).detail).toContain("claude plugin install");
  });
  it("warns unknown when the list cannot be read, and honours CLAUDE_CONFIG_DIR", () => {
    const f = makeHome();
    expect(pluginCheck({}, f.home)).toMatchObject({ level: "warn", detail: expect.stringContaining("unknown") });
    const other = path.join(f.home, "other");
    put(path.join(other, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { [PLUGIN]: [] } }));
    expect(pluginCheck({ CLAUDE_CONFIG_DIR: other }, f.home).level).toBe("ok");
  });
});

describe("doctor", () => {
  it("prints ok, warn and fail lines and exits 1 on a fail", async () => {
    const f = makeHome({ extraConfig: BUCKET });
    put(path.join(f.state, "codex", "alpha", "auth.json"), "tok");
    put(path.join(f.home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ plugins: {} }));
    const runner = fakeRunner({
      "--version": ok("14.20.1\n"),
      "identity list --json": list([]),
      "profile list --json": list(["baton-old"]),
      "rule list --json": ok("[]"),
      "pool list --json": ok("[]"),
    });
    const out = await doctor(request(f, runner, { offline: true }));
    expect(out.exitCode).toBe(1);
    expect(out.lines.map((l) => l.split(":")[0])).toEqual([
      "ok config",
      "ok lanes.json",
      "ok agent-shim",
      "warn drift",
      "ok stale",
      "warn legacy",
      "fail identities",
      "ok codex",
      "fail secret files",
      "ok bucket",
      "ok auto-sync",
      "warn plugin",
    ]);
  });
  it("stops at the config check when it fails, and still checks the plugin", async () => {
    const f = makeHome();
    const out = await doctor(request(f, undefined, { configPath: path.join(f.home, "nope.yaml") }));
    expect(out.exitCode).toBe(1);
    expect(out.lines.map((l) => l.split(":")[0])).toEqual(["fail config", "warn plugin"]);
  });
  it("skips the agent-shim dependent checks when agent-shim does not answer", async () => {
    const f = makeHome();
    const out = await doctor(request(f, fakeRunner({ "--version": bad() }), { offline: true }));
    expect(out.exitCode).toBe(1);
    expect(out.lines.some((l) => l.startsWith("fail agent-shim:"))).toBe(true);
    expect(out.lines.some((l) => l.startsWith("warn agent-shim checks:"))).toBe(true);
    expect(out.lines.some((l) => /^(ok|fail) identities/.test(l))).toBe(false);
  });
});
