import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { laneAdd } from "../src/commands/lane-add.js";
import { LaneSchema } from "../src/manifest/schema.js";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

function makeHome(): { home: string; cfg: string; lanesDir: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-lane-add-"));
  homes.push(home);
  const cfg = path.join(home, "config.yaml");
  fs.writeFileSync(cfg, "source: ~/src\nlanesDir: lanes\n");
  return { home, cfg, lanesDir: path.join(home, "src", "lanes") };
}

const base = { dirs: ["~/proj"], agents: [] as string[], subscriptions: ["alpha-main"], profiles: [] as string[] };

describe("lane add", () => {
  it("writes a manifest that passes LaneSchema", () => {
    const { home, cfg, lanesDir } = makeHome();
    const out = laneAdd({ configPath: cfg, home, name: "alpha", ...base, agents: ["claude", "codex"], profiles: ["~/.claude-old"] });
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("laneswap login");
    expect(out.lines.join("\n")).toContain("laneswap sync");
    const lane = LaneSchema.parse(YAML.parse(fs.readFileSync(path.join(lanesDir, "alpha.yaml"), "utf8")));
    expect(lane).toMatchObject({
      lane: "alpha",
      dirs: ["~/proj"],
      agents: ["claude", "codex"],
      accounts: [{ subscription: "alpha-main" }, { profile: "~/.claude-old" }],
    });
  });

  it("rejects an invalid name without writing", () => {
    const { home, cfg, lanesDir } = makeHome();
    const out = laneAdd({ configPath: cfg, home, name: "Bad Name", ...base });
    expect(out.exitCode).toBe(1);
    expect(fs.existsSync(lanesDir)).toBe(false);
  });

  it("never overwrites an existing lane", () => {
    const { home, cfg, lanesDir } = makeHome();
    fs.mkdirSync(lanesDir, { recursive: true });
    fs.writeFileSync(path.join(lanesDir, "alpha.yaml"), "keep");
    expect(laneAdd({ configPath: cfg, home, name: "alpha", ...base })).toEqual({ lines: ["[error] lane alpha already exists"], exitCode: 1 });
    expect(fs.readFileSync(path.join(lanesDir, "alpha.yaml"), "utf8")).toBe("keep");
  });

  it("needs an account", () => {
    const { home, cfg } = makeHome();
    expect(laneAdd({ configPath: cfg, home, name: "alpha", ...base, subscriptions: [] }).exitCode).toBe(1);
  });

  it("needs a folder", () => {
    const { home, cfg } = makeHome();
    expect(laneAdd({ configPath: cfg, home, name: "alpha", ...base, dirs: [] }).exitCode).toBe(1);
  });

  it("rejects an unknown agent", () => {
    const { home, cfg, lanesDir } = makeHome();
    expect(laneAdd({ configPath: cfg, home, name: "alpha", ...base, agents: ["gemini"] }).exitCode).toBe(1);
    expect(fs.existsSync(lanesDir)).toBe(false);
  });
});
