import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand } from "../src/commands/sync.js";
import { fakeRunner } from "../src/shim/runner.js";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

function makeHome(instructionBytes: number): string {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-codex-sync-")));
  homes.push(home);
  fs.mkdirSync(path.join(home, "src", "lanes"), { recursive: true });
  fs.mkdirSync(path.join(home, "proj"));
  fs.writeFileSync(path.join(home, "src", "big.md"), "x".repeat(instructionBytes));
  fs.writeFileSync(path.join(home, "config.yaml"), "source: ~/src\nlanesDir: lanes\nstateDir: ~/state\n");
  fs.writeFileSync(
    path.join(home, "src", "lanes", "alpha.yaml"),
    "lane: alpha\ndirs:\n  - ~/proj\ninstructions:\n  - big.md\naccounts:\n  - profile: ~/cfg\nagents: [codex]\n",
  );
  return home;
}

const sync = (home: string) =>
  runCommand({ mode: "sync", configPath: path.join(home, "config.yaml"), home, makeRunner: () => fakeRunner({}), device: "d", isTTY: false });

describe("sync with a codex lane", () => {
  it("prints the size warning", async () => {
    const out = await sync(makeHome(40 * 1024));
    expect(out.lines.some((l) => l.startsWith("[warn] codex: lane alpha: AGENTS.md is 41 KiB, Codex reads 32 KiB"))).toBe(true);
    expect(out.exitCode).toBe(0);
  });

  it("reports nothing on the second run", async () => {
    const home = makeHome(10);
    const first = await sync(home);
    expect(first.lines.some((l) => l.startsWith("[created]") && l.endsWith("config.toml"))).toBe(true);
    expect(await sync(home)).toEqual({ lines: [], exitCode: 0 });
  });
});
