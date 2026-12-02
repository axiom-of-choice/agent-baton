import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CompileError } from "../src/compile/validate.js";
import { loadInput } from "../src/manifest/load.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "load");

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// Builds a home with a config pointing at itself and the given lane files.
function tmpHome(lanes: Record<string, string>): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-load-"));
  tmpDirs.push(home);
  fs.writeFileSync(path.join(home, "config.yaml"), "source: .\nlanesDir: lanes\n");
  fs.mkdirSync(path.join(home, "lanes"));
  for (const [name, body] of Object.entries(lanes)) {
    fs.writeFileSync(path.join(home, "lanes", name), body);
  }
  return home;
}

describe("loadInput", () => {
  it("loads config, lanes, mcp file and laneFiles from the fixture", () => {
    const out = loadInput({ configPath: path.join(FIXTURE, "config.yaml"), home: FIXTURE, device: "laptop" });
    expect(out.config.source).toBe(".");
    expect(out.lanes.map((c) => c.lane)).toEqual(["alpha"]);
    expect(out.laneFiles).toEqual({ alpha: "alpha.yaml" });
    const mcpFile = path.join(FIXTURE, "mcp", "alpha.mcp.json");
    expect(Object.keys(out.mcpFiles)).toEqual([mcpFile]);
    expect(Object.keys(out.mcpFiles[mcpFile]!.mcpServers)).toEqual(["notes", "search"]);
  });

  it("lists only skill folders that contain SKILL.md", () => {
    const out = loadInput({ configPath: path.join(FIXTURE, "config.yaml"), home: FIXTURE, device: "laptop" });
    expect(out.skillsAvailable).toEqual(["a", "b"]);
  });

  it("throws CompileError with the file path when YAML is broken", () => {
    const home = tmpHome({ "broken.yaml": "lane: [unclosed\n" });
    const broken = path.join(home, "lanes", "broken.yaml");
    let caught: unknown;
    try {
      loadInput({ configPath: path.join(home, "config.yaml"), home, device: "laptop" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CompileError);
    expect((caught as CompileError).problems[0]).toContain(`${broken}:`);
  });

  it("throws CompileError with the file path when a lane fails the schema", () => {
    const home = tmpHome({ "alpha.yaml": "lane: Alpha\ndirs: [~/alpha]\naccounts: []\n" });
    const file = path.join(home, "lanes", "alpha.yaml");
    expect(() => loadInput({ configPath: path.join(home, "config.yaml"), home, device: "laptop" })).toThrow(
      new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  });

  it("rejects two lane files that declare the same lane name", () => {
    const body = "lane: alpha\ndirs: [~/alpha]\naccounts:\n  - subscription: alpha\n";
    const home = tmpHome({ "alpha.yaml": body, "alpha-2.yaml": body });
    expect(() => loadInput({ configPath: path.join(home, "config.yaml"), home, device: "laptop" })).toThrow(
      'lane "alpha" is defined in alpha-2.yaml and alpha.yaml',
    );
  });

  it('tells the user to rename "client:" to "lane:" in a manifest', () => {
    const home = tmpHome({ "alpha.yaml": "client: alpha\ndirs: [~/alpha]\naccounts:\n  - subscription: alpha\n" });
    expect(() => loadInput({ configPath: path.join(home, "config.yaml"), home, device: "laptop" })).toThrow(
      'rename "client:" to "lane:"',
    );
  });

  it('tells the user to rename "clientsDir" to "lanesDir" in the config', () => {
    const home = tmpHome({});
    fs.writeFileSync(path.join(home, "config.yaml"), "source: .\nclientsDir: clients\n");
    expect(() => loadInput({ configPath: path.join(home, "config.yaml"), home, device: "laptop" })).toThrow(
      'rename "clientsDir" to "lanesDir"',
    );
  });
});
