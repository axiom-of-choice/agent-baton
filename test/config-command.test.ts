import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { runConfig } from "../src/commands/config.js";
import { editYaml } from "../src/manifest/edit.js";

let dir: string, cfg: string;

const BASE = "# my config\nsource: /src # where lanes live\nlanesDir: lanes\n";
const BUCKET = "sessions:\n  mode: bucket\n  bucket:\n    endpoint: https://x.example.com\n    name: b\n";

const read = () => readFileSync(cfg, "utf8");
const run = (action: "get" | "set" | "unset" | "path", key?: string, value?: string) =>
  runConfig({ action, configPath: cfg, key, value });

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "laneswap-config-")));
  cfg = path.join(dir, "config.yaml");
  writeFileSync(cfg, BASE);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("editYaml", () => {
  it("writes the edit and keeps comments", () => {
    expect(editYaml(cfg, (doc) => { doc.setIn(["usageWarnAt"], 0.5); return true; })).toBe(true);
    expect(read()).toBe(`${BASE}usageWarnAt: 0.5\n`);
  });

  it("does not write when the edit reports no change", () => {
    expect(editYaml(cfg, () => false)).toBe(false);
    expect(read()).toBe(BASE);
  });

  it("throws on invalid YAML without touching the file", () => {
    writeFileSync(cfg, "a: [\n");
    expect(() => editYaml(cfg, () => true)).toThrow();
    expect(read()).toBe("a: [\n");
  });
});

describe("config path", () => {
  it("prints the path of a regular file", () => {
    expect(run("path")).toEqual({ lines: [cfg], exitCode: 0 });
  });

  it("prints the target of a symlink", () => {
    const link = path.join(dir, "link.yaml");
    symlinkSync(cfg, link);
    expect(runConfig({ action: "path", configPath: link })).toEqual({ lines: [`${link} -> ${cfg}`], exitCode: 0 });
  });

  it("fails when the file is missing", () => {
    const missing = path.join(dir, "none.yaml");
    expect(runConfig({ action: "path", configPath: missing })).toEqual({ lines: [`no config at ${missing}`], exitCode: 1 });
  });
});

describe("config get", () => {
  it("prints a default when the key is absent", () => {
    expect(run("get", "usageWarnAt")).toEqual({ lines: ["0.8"], exitCode: 0 });
  });

  it("prints the value the file sets", () => {
    writeFileSync(cfg, `${BASE}usageWarnAt: 0.5\n`);
    expect(run("get", "usageWarnAt").lines).toEqual(["0.5"]);
  });

  it("prints a nested scalar", () => {
    writeFileSync(cfg, `${BASE}${BUCKET.replace("  mode: bucket\n", "  mode: bucket\n  autoSync: 15m\n")}`);
    expect(run("get", "sessions.autoSync").lines).toEqual(["15m"]);
  });

  it("prints an object as YAML with its defaults", () => {
    writeFileSync(cfg, `${BASE}${BUCKET}`);
    expect(run("get", "sessions.bucket")).toEqual({
      lines: ["endpoint: https://x.example.com", "name: b", "region: auto", "credentialsFile: ~/.config/laneswap/r2-credentials", "keyFile: ~/.config/laneswap/sessions.key"],
      exitCode: 0,
    });
  });

  it("fails on a key the schema does not have", () => {
    expect(run("get", "nope")).toEqual({ lines: ["unknown key nope"], exitCode: 1 });
    expect(run("get", "sessions.nope").lines).toEqual(["unknown key sessions.nope"]);
    expect(run("get", "usageWarnAt.deeper").lines).toEqual(["unknown key usageWarnAt.deeper"]);
  });

  it("fails when a schema key has no value", () => {
    expect(run("get", "sessions.autoSync")).toEqual({ lines: ["sessions.autoSync is not set"], exitCode: 1 });
  });

  it("fails with the zod error when the config is invalid", () => {
    writeFileSync(cfg, `${BASE}usageWarnAt: 2\n`);
    const out = run("get", "usageWarnAt");
    expect(out.exitCode).toBe(1);
    expect(out.lines[0]).toContain("usageWarnAt");
  });
});

describe("config set", () => {
  it("parses numbers, booleans and text as YAML scalars and keeps comments", () => {
    expect(run("set", "usageWarnAt", "0.5")).toEqual({ lines: [`set usageWarnAt = 0.5 in ${cfg}`], exitCode: 0 });
    expect(read()).toBe(`${BASE}usageWarnAt: 0.5\n`);
    expect(run("get", "usageWarnAt").lines).toEqual(["0.5"]);

    writeFileSync(cfg, `${BASE}${BUCKET}`);
    expect(run("set", "sessions.autoSync", "15m").exitCode).toBe(0);
    expect(read()).toContain("autoSync: 15m");
    expect(read().startsWith(BASE)).toBe(true);
  });

  it("writes through a symlink and keeps it", () => {
    const real = path.join(dir, "real");
    mkdirSync(real);
    const target = path.join(real, "config.yaml");
    writeFileSync(target, BASE);
    const link = path.join(dir, "link.yaml");
    symlinkSync(target, link);
    expect(runConfig({ action: "set", configPath: link, key: "usageWarnAt", value: "0.9" }).exitCode).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(`${BASE}usageWarnAt: 0.9\n`);
  });

  it("restores the original text and reports the zod error when the value is invalid", () => {
    const out = run("set", "usageWarnAt", "2");
    expect(out.exitCode).toBe(1);
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]).toContain("usageWarnAt");
    expect(read()).toBe(BASE);
  });

  it("rejects a value of the wrong type", () => {
    expect(run("set", "usageWarnAt", "high").exitCode).toBe(1);
    expect(read()).toBe(BASE);
  });

  it("rejects a key the schema does not have", () => {
    expect(run("set", "nope", "1")).toEqual({ lines: ["unknown key nope"], exitCode: 1 });
    expect(read()).toBe(BASE);
  });

  it("rejects a non-scalar value", () => {
    expect(run("set", "usageWarnAt", "[1]").exitCode).toBe(1);
    expect(read()).toBe(BASE);
  });
});

describe("config unset", () => {
  it("removes the key and keeps the rest", () => {
    writeFileSync(cfg, `${BASE}usageWarnAt: 0.5\n`);
    expect(run("unset", "usageWarnAt")).toEqual({ lines: [`unset usageWarnAt in ${cfg}`], exitCode: 0 });
    expect(read()).toBe(BASE);
  });

  it("is a no-op when the key is not set", () => {
    expect(run("unset", "usageWarnAt")).toEqual({ lines: [`usageWarnAt is not set in ${cfg}`], exitCode: 0 });
    expect(read()).toBe(BASE);
  });

  it("restores the original text when removing a required key", () => {
    const out = run("unset", "lanesDir");
    expect(out.exitCode).toBe(1);
    expect(read()).toBe(BASE);
  });

  it("rejects a key the schema does not have", () => {
    expect(run("unset", "nope")).toEqual({ lines: ["unknown key nope"], exitCode: 1 });
  });
});

describe("laneswap config", () => {
  it("is registered with all four subcommands and a --config option on each", () => {
    const config = buildProgram().commands.find((c) => c.name() === "config")!;
    expect(config.commands.map((c) => c.name()).sort()).toEqual(["get", "path", "set", "unset"]);
    for (const sub of config.commands) expect(sub.helpInformation()).toContain("--config <path>");
  });

  it("runs set and get through --config", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await buildProgram({ env: {}, home: dir }).parseAsync(["node", "laneswap", "config", "set", "usageWarnAt", "0.6", "--config", cfg]);
    await buildProgram({ env: {}, home: dir }).parseAsync(["node", "laneswap", "config", "get", "usageWarnAt", "--config", cfg]);
    expect(log).toHaveBeenLastCalledWith("0.6");
    process.exitCode = undefined;
  });
});
