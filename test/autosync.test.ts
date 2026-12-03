import { spawnSync } from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { ConfigSchema } from "../src/manifest/schema.js";
import { autoSyncWarning, LABEL, launchAgentPlist, plistMinutes, plistPath, runAutoSync } from "../src/sessions/autosync.js";
import { fakeRunner, type RunResult } from "../src/shim/runner.js";

let home: string, state: string, cfg: string;
const UID = 501;
const DOMAIN = `gui/${UID}/${LABEL}`;

const put = (p: string, s: string) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, s);
};

function writeConfig(sessions: string) {
  put(cfg, `source: ${home}\nlanesDir: lanes\nstateDir: ${state}\n${sessions}`);
  put(path.join(state, "lanes.json"), "[]");
}
const bucket = (extra = "") =>
  `sessions:\n  mode: bucket\n${extra}  bucket:\n    endpoint: https://x.example.com\n    name: b\n`;

const opts = { label: LABEL, nodePath: "/n/node", cliPath: "/c/cli.js", minutes: 15, logPath: "/s/sessions-sync.log" };

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "laneswap-autosync-")));
  state = path.join(home, "state");
  cfg = path.join(home, "config.yaml");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("launchAgentPlist", () => {
  it("writes the label, command, interval and log paths", () => {
    expect(launchAgentPlist(opts)).toBe(
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>app.laneswap.sessions-sync</string>
  <key>ProgramArguments</key>
  <array>
    <string>/n/node</string>
    <string>/c/cli.js</string>
    <string>sessions</string>
    <string>sync</string>
    <string>--quiet</string>
    <string>--timestamp</string>
  </array>
  <key>StartInterval</key>
  <integer>900</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  <string>/s/sessions-sync.log</string>
  <key>StandardErrorPath</key>
  <string>/s/sessions-sync.log</string>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
</dict>
</plist>
`,
    );
  });

  it("adds LANESWAP_CONFIG only when a config path is given", () => {
    const xml = launchAgentPlist({ ...opts, configPath: "/c/my&config.yaml" });
    expect(xml).toContain(
      "  </array>\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>LANESWAP_CONFIG</key>\n    <string>/c/my&amp;config.yaml</string>\n  </dict>\n  <key>StartInterval</key>",
    );
    expect(launchAgentPlist(opts)).not.toContain("EnvironmentVariables");
  });

  it("escapes XML characters in paths", () => {
    const xml = launchAgentPlist({ ...opts, logPath: "/s/a&b<c>.log" });
    expect(xml).toContain("<string>/s/a&amp;b&lt;c&gt;.log</string>");
  });

  it("passes plutil -lint when plutil exists", () => {
    const file = path.join(home, "x.plist");
    writeFileSync(file, launchAgentPlist(opts));
    const r = spawnSync("plutil", ["-lint", file], { encoding: "utf8" });
    if (r.error) return;
    expect(r.status).toBe(0);
  });

  it("reads the interval back", () => {
    expect(plistMinutes(launchAgentPlist({ ...opts, minutes: 7 }))).toBe(7);
    expect(plistMinutes("garbage")).toBeUndefined();
  });
});

describe("sessions.autoSync schema", () => {
  const parse = (v: unknown) =>
    ConfigSchema.safeParse({ source: "s", lanesDir: "l", sessions: { mode: "syncthing", autoSync: v } }).success;
  it("accepts minutes and rejects anything else", () => {
    for (const v of ["1m", "15m", "120m"]) expect(parse(v)).toBe(true);
    for (const v of ["0m", "15", "15s", "m", "015m", "1.5m", ""]) expect(parse(v)).toBe(false);
  });
});

describe("auto-sync", () => {
  type Req = Parameters<typeof runAutoSync>[0];
  const build = (action: Req["action"], over: Partial<Req> = {}) => {
    const launchctl = fakeRunner({});
    const request: Req = {
      action,
      home,
      env: {},
      configPath: cfg,
      platform: "darwin",
      uid: UID,
      nodePath: "/n/node",
      cliPath: "/c/cli.js",
      launchctl,
      ...over,
    };
    return { launchctl, run: () => runAutoSync(request) };
  };
  const plist = () => plistPath(home);

  it("install fails off macOS", async () => {
    writeConfig(bucket("  autoSync: 15m\n"));
    const t = build("install", { platform: "linux" });
    expect(await t.run()).toEqual({ lines: ["auto-sync is only available on macOS"], exitCode: 1 });
    expect(t.launchctl.calls).toEqual([]);
  });

  it("install fails without sessions.autoSync", async () => {
    writeConfig(bucket());
    const t = build("install");
    expect(await t.run()).toEqual({ lines: ["pass --every <minutes>m (for example --every 15m)"], exitCode: 1 });
    expect(existsSync(plist())).toBe(false);
    expect(t.launchctl.calls).toEqual([]);
  });

  it("install fails in syncthing mode", async () => {
    writeConfig("sessions:\n  mode: syncthing\n  autoSync: 15m\n");
    const t = build("install");
    expect(await t.run()).toEqual({ lines: ["auto-sync needs sessions.mode bucket"], exitCode: 1 });
    expect(t.launchctl.calls).toEqual([]);
  });

  it("install writes the plist, then calls bootout and bootstrap with exact arguments", async () => {
    writeConfig(bucket("  autoSync: 15m\n"));
    const t = build("install");
    expect(await t.run()).toEqual({
      lines: [`[installed] every 15 minutes, log: ${path.join(state, "sessions-sync.log")}`],
      exitCode: 0,
    });
    expect(t.launchctl.calls).toEqual([["bootout", DOMAIN], ["bootstrap", `gui/${UID}`, plist()]]);
    expect(readFileSync(plist(), "utf8")).toBe(
      launchAgentPlist({ ...opts, logPath: path.join(state, "sessions-sync.log"), configPath: cfg }),
    );
  });

  it("install ignores a failing bootout, and fails when bootstrap fails", async () => {
    writeConfig(bucket("  autoSync: 15m\n"));
    const launchctl = fakeRunner({
      [`bootout ${DOMAIN}`]: { code: 3, stdout: "", stderr: "not loaded" },
      [`bootstrap gui/${UID} ${plist()}`]: { code: 5, stdout: "", stderr: "Input/output error" },
    } satisfies Record<string, RunResult>);
    expect(await build("install", { launchctl }).run()).toEqual({
      lines: ["launchctl bootstrap failed: Input/output error"],
      exitCode: 1,
    });
  });

  it("install leaves the config out of the plist when it is the default path", async () => {
    const def = path.join(home, ".config", "laneswap", "config.yaml");
    writeConfig(bucket("  autoSync: 15m\n"));
    put(def, readFileSync(cfg, "utf8"));
    await build("install", { configPath: def }).run();
    expect(readFileSync(plist(), "utf8")).not.toContain("LANESWAP_CONFIG");
  });

  it("install writes a non-default config path into the plist", async () => {
    writeConfig(bucket("  autoSync: 15m\n"));
    await build("install").run();
    const text = readFileSync(plist(), "utf8");
    expect(text).toContain(`<key>LANESWAP_CONFIG</key>\n    <string>${cfg}</string>`);
    expect(text).toBe(launchAgentPlist({ ...opts, logPath: path.join(state, "sessions-sync.log"), configPath: cfg }));
  });

  it("install replaces a plist with other content", async () => {
    writeConfig(bucket("  autoSync: 30m\n"));
    put(plist(), "old");
    await build("install").run();
    expect(plistMinutes(readFileSync(plist(), "utf8"))).toBe(30);
  });

  describe("--every", () => {
    const commented = `# my config\nsource: ${"HOME"}\nlanesDir: lanes\nsessions:\n  # how it syncs\n  mode: bucket # keep\n  bucket:\n    endpoint: https://x.example.com\n    name: b\n`;
    const writeCommented = (file: string) => {
      put(file, commented.replace("HOME", home).replace("lanesDir: lanes\n", `lanesDir: lanes\nstateDir: ${state}\n`));
      put(path.join(state, "lanes.json"), "[]");
    };

    it("writes sessions.autoSync, keeps comments, then installs", async () => {
      writeCommented(cfg);
      const t = build("install", { every: "20m" });
      const res = await t.run();
      expect(res.exitCode).toBe(0);
      expect(res.lines[0]).toContain("every 20 minutes");
      const text = readFileSync(cfg, "utf8");
      expect(text).toContain("autoSync: 20m");
      for (const c of ["# my config", "# how it syncs", "mode: bucket # keep"]) expect(text).toContain(c);
      expect(plistMinutes(readFileSync(plist(), "utf8"))).toBe(20);
    });

    it("replaces an existing value", async () => {
      writeConfig(bucket("  autoSync: 15m\n"));
      await build("install", { every: "30m" }).run();
      expect(readFileSync(cfg, "utf8")).toContain("autoSync: 30m");
      expect(readFileSync(cfg, "utf8")).not.toContain("15m");
    });

    it("restores the file when the result is not a valid config", async () => {
      put(cfg, `source: ${home}\nlanesDir: lanes\nstateDir: ${state}\n`);
      put(path.join(state, "lanes.json"), "[]");
      const before = readFileSync(cfg, "utf8");
      const t = build("install", { every: "15m" });
      const res = await t.run();
      // No sessions.bucket, so the default bucket mode cannot load; nothing is left behind.
      expect(res.exitCode).toBe(1);
      expect(res.lines[0]).toMatch(/^config-invalid/);
      expect(readFileSync(cfg, "utf8")).toBe(before);
      expect(t.launchctl.calls).toEqual([]);
    });

    it("keeps a symlinked config a symlink and changes its target", async () => {
      const target = path.join(home, "vault", "config.yaml");
      writeCommented(target);
      rmSync(cfg, { force: true });
      mkdirSync(path.dirname(cfg), { recursive: true });
      symlinkSync(target, cfg);
      const res = await build("install", { every: "15m" }).run();
      expect(res.exitCode).toBe(0);
      expect(lstatSync(cfg).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toContain("autoSync: 15m");
    });

    it.each(["0m", "15", "15s", "", "015m"])("rejects %j without writing or calling launchctl", async (every) => {
      writeCommented(cfg);
      const before = readFileSync(cfg, "utf8");
      const t = build("install", { every });
      const res = await t.run();
      expect(res.exitCode).toBe(1);
      expect(res.lines[0]).toContain("--every must be minutes like 15m");
      expect(readFileSync(cfg, "utf8")).toBe(before);
      expect(t.launchctl.calls).toEqual([]);
      expect(existsSync(plist())).toBe(false);
    });

    it("does not write the config when the mode is not bucket", async () => {
      writeConfig("sessions:\n  mode: syncthing\n");
      const before = readFileSync(cfg, "utf8");
      const res = await build("install", { every: "15m" }).run();
      expect(res).toEqual({ lines: ["auto-sync needs sessions.mode bucket"], exitCode: 1 });
      expect(readFileSync(cfg, "utf8")).toBe(before);
    });

    it("uninstall removes the key, keeps comments, and says the config is shared", async () => {
      writeCommented(cfg);
      await build("install", { every: "15m" }).run();
      const res = await build("uninstall").run();
      expect(res.lines).toEqual([
        "[removed]",
        `removed sessions.autoSync from ${cfg} (the config is shared by every Mac that uses it)`,
      ]);
      const text = readFileSync(cfg, "utf8");
      expect(text).not.toContain("autoSync");
      expect(text).toContain("# how it syncs");
      expect(existsSync(plist())).toBe(false);
    });

    it("uninstall removes the key even when no LaunchAgent is installed, and stays quiet without a key", async () => {
      writeConfig(bucket("  autoSync: 15m\n"));
      expect((await build("uninstall").run()).lines[0]).toBe("not installed");
      expect(readFileSync(cfg, "utf8")).not.toContain("autoSync");
      expect(await build("uninstall").run()).toEqual({ lines: ["not installed"], exitCode: 0 });
    });
  });

  it("uninstall without an install says so and exits 0", async () => {
    const t = build("uninstall");
    expect(await t.run()).toEqual({ lines: ["not installed"], exitCode: 0 });
    expect(t.launchctl.calls).toEqual([]);
  });

  it("uninstall boots out and deletes the plist", async () => {
    put(plist(), launchAgentPlist(opts));
    const t = build("uninstall");
    expect(await t.run()).toEqual({ lines: ["[removed]"], exitCode: 0 });
    expect(t.launchctl.calls).toEqual([["bootout", DOMAIN]]);
    expect(existsSync(plist())).toBe(false);
  });

  it("status reports not installed and not loaded", async () => {
    const launchctl = fakeRunner({ [`print ${DOMAIN}`]: { code: 113, stdout: "", stderr: "" } });
    expect(await build("status", { launchctl }).run()).toEqual({ lines: ["not installed", "not loaded"], exitCode: 0 });
  });

  it("status reports the interval and loaded", async () => {
    put(plist(), launchAgentPlist({ ...opts, minutes: 20 }));
    const t = build("status");
    expect(await t.run()).toEqual({ lines: ["installed, every 20 minutes", "loaded"], exitCode: 0 });
    expect(t.launchctl.calls).toEqual([["print", DOMAIN]]);
  });
});

describe("autoSyncWarning", () => {
  const warn = (platform: NodeJS.Platform = "darwin") => autoSyncWarning({ configPath: cfg, home, platform });
  const text = "[warn] sessions.autoSync is set: run laneswap sessions auto-sync install";

  it("warns when autoSync is set and nothing is installed", () => {
    writeConfig(bucket("  autoSync: 15m\n"));
    expect(warn()).toBe(text);
  });

  it("warns when the installed interval differs", () => {
    writeConfig(bucket("  autoSync: 15m\n"));
    put(plistPath(home), launchAgentPlist({ ...opts, minutes: 10 }));
    expect(warn()).toBe(text);
  });

  it("is silent when the interval matches, off macOS, without autoSync and without a config", () => {
    writeConfig(bucket("  autoSync: 15m\n"));
    put(plistPath(home), launchAgentPlist({ ...opts, minutes: 15 }));
    expect(warn()).toBeUndefined();
    rmSync(plistPath(home));
    expect(warn("linux")).toBeUndefined();
    writeConfig(bucket());
    expect(warn()).toBeUndefined();
    rmSync(cfg);
    expect(warn()).toBeUndefined();
  });
});

describe("cli", () => {
  let out: string;
  const program = (over: Partial<Parameters<typeof buildProgram>[0]> = {}) =>
    buildProgram({
      cwd: home,
      home,
      env: { LANESWAP_CONFIG: cfg, LANESWAP_DEVICE: "mac-a" },
      stdin: async () => "",
      spawn: () => {
        throw new Error("unexpected spawn");
      },
      makeRunner: () => fakeRunner({}),
      ...over,
    });
  beforeEach(() => {
    out = "";
    vi.spyOn(console, "log").mockImplementation((...a) => void (out += `${a.join(" ")}\n`));
    vi.spyOn(console, "error").mockImplementation((...a) => void (out += `${a.join(" ")}\n`));
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("auto-sync install goes through the injected launchctl", async () => {
    writeConfig(bucket("  autoSync: 15m\n"));
    const cli = path.join(home, "cli.js");
    writeFileSync(cli, "");
    const launchctl = fakeRunner({});
    const bins: string[] = [];
    await program({
      makeRunner: (bin) => (bins.push(bin), launchctl),
      platform: "darwin",
      uid: UID,
      execPath: "/n/node",
      argv1: cli,
    }).parseAsync(["node", "laneswap", "sessions", "auto-sync", "install"]);
    expect(bins).toEqual(["launchctl"]);
    expect(launchctl.calls.map((c) => c[0])).toEqual(["bootout", "bootstrap"]);
    expect(out).toContain("[installed] every 15 minutes");
    expect(readFileSync(plistPath(home), "utf8")).toContain(`<string>${cli}</string>`);
  });

  it("laneswap sync prints the autoSync warning, and check does not", async () => {
    writeConfig(bucket("  autoSync: 15m\n"));
    put(path.join(home, "lanes", "x.yaml"), `lane: x\ndirs:\n  - ${home}\naccounts:\n  - profile: ${home}/p\n`);
    mkdirSync(path.join(home, "skills"), { recursive: true });
    await program({ platform: "darwin" }).parseAsync(["node", "laneswap", "check"]);
    expect(out).not.toContain("sessions.autoSync");
    await program({ platform: "darwin" }).parseAsync(["node", "laneswap", "sync"]);
    expect(out).toContain("[warn] sessions.autoSync is set: run laneswap sessions auto-sync install");
  });
});

describe("sessions sync-detached", () => {
  type Spawned = { command: string; args: string[]; options: SpawnOptions; unref: ReturnType<typeof vi.fn> };
  let spawned: Spawned[];
  const spawn = (command: string, args: string[], options: SpawnOptions) => {
    const unref = vi.fn();
    spawned.push({ command, args, options, unref });
    return { unref } as never;
  };
  const detached = () =>
    buildProgram({
      cwd: home,
      home,
      env: { LANESWAP_CONFIG: cfg },
      stdin: async () => "",
      spawn,
      makeRunner: () => fakeRunner({}),
      execPath: "/n/node",
      argv1: "/c/cli.js",
    }).parseAsync(["node", "laneswap", "sessions", "sync-detached"]);
  beforeEach(() => {
    spawned = [];
    process.exitCode = undefined;
  });

  it("starts the background sync in bucket mode and returns", async () => {
    writeConfig(bucket());
    await detached();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.command).toBe("/n/node");
    expect(spawned[0]!.args).toEqual(["/c/cli.js", "sessions", "sync", "--quiet", "--timestamp"]);
    expect(spawned[0]!.options.detached).toBe(true);
    expect(spawned[0]!.unref).toHaveBeenCalledTimes(1);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("starts nothing in syncthing mode", async () => {
    writeConfig("sessions:\n  mode: syncthing\n");
    await detached();
    expect(spawned).toEqual([]);
  });

  it("is hidden from help while auto-sync is listed", () => {
    const sessions = buildProgram().commands.find((c) => c.name() === "sessions")!;
    const help = sessions.helpInformation();
    expect(help).not.toContain("sync-detached");
    expect(help).toContain("auto-sync");
  });
});

describe("plugin hooks", () => {
  it("registers SessionEnd with laneswap sessions sync-detached", () => {
    const hooks = JSON.parse(
      readFileSync(new URL("../plugin/laneswap/hooks/hooks.json", import.meta.url), "utf8"),
    ) as { hooks: Record<string, unknown> };
    expect(hooks.hooks.SessionEnd).toEqual([
      { hooks: [{ type: "command", command: "laneswap sessions sync-detached", timeout: 5 }] },
    ]);
  });
});
