import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { instructions, TOPICS } from "../src/commands/instructions.js";

describe("instructions", () => {
  it("lists every topic when none is given", () => {
    const out = instructions(undefined);
    expect(out.exitCode).toBe(0);
    for (const t of TOPICS) expect(out.lines.some((l) => l.includes(t.name) && l.includes(t.summary))).toBe(true);
  });

  it("prints a topic's body", () => {
    expect(instructions("resume")).toEqual({ lines: TOPICS.find((t) => t.name === "resume")!.body, exitCode: 0 });
  });

  it("fails on an unknown topic and names the valid ones", () => {
    const out = instructions("nope");
    expect(out.exitCode).toBe(1);
    expect(out.lines[0]).toContain("resume, new-mac");
  });

  // Guides drift when commands are renamed: every `laneswap <cmd> [<sub>]` they mention must exist.
  it("only mentions commands that exist", () => {
    const program = buildProgram();
    const names = new Map(program.commands.map((c) => [c.name(), new Set(c.commands.map((s) => s.name()))]));
    for (const t of TOPICS) {
      for (const line of t.body) {
        for (const m of line.matchAll(/laneswap ([a-z-]+)(?: ([a-z-]+))?/g)) {
          const [, cmd, sub] = m;
          expect(names.has(cmd!), `${t.name}: laneswap ${cmd}`).toBe(true);
          const subs = names.get(cmd!)!;
          if (subs.size > 0) expect(subs.has(sub!), `${t.name}: laneswap ${cmd} ${sub}`).toBe(true);
        }
      }
    }
  });
});
