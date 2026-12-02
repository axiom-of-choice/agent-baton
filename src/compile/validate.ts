import path from "node:path";
import { resolvePath } from "../paths.js";
import type { Lane } from "../manifest/schema.js";
import type { CompileInput } from "./types.js";

export class CompileError extends Error {
  constructor(public problems: string[]) {
    super(problems.join("\n"));
    this.name = "CompileError";
  }
}

export function laneDirs(c: Lane, device: string): string[] {
  return c.devices?.[device]?.dirs ?? c.dirs;
}

export type ValidateInput = CompileInput & { laneFiles?: Record<string, string> };

function overlaps(a: string, b: string): boolean {
  if (a === b) return true;
  return a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

export function validate(input: ValidateInput): void {
  const { config, home, device, skillsAvailable, mcpFiles, instructionFiles, laneFiles } = input;
  const ctx = { home, source: resolvePath(config.source, { home, source: home }) };
  const lanes = [...input.lanes].sort((a, b) => a.lane.localeCompare(b.lane));
  const problems: string[] = [];

  for (const c of lanes) {
    if (c.skills !== "all") {
      for (const s of c.skills) {
        if (!skillsAvailable.includes(s)) {
          problems.push(`lane "${c.lane}": skill "${s}" not found in skillsDir`);
        }
      }
    }
    if (c.mcp) {
      const file = resolvePath(c.mcp.file, ctx);
      const loaded = mcpFiles[file];
      if (!loaded) {
        problems.push(`lane "${c.lane}": mcp file ${file} not loaded`);
      } else if (c.mcp.approve !== "all") {
        for (const s of c.mcp.approve) {
          if (!(s in loaded.mcpServers)) {
            problems.push(`lane "${c.lane}": mcp approve "${s}" not in ${file}`);
          }
        }
      }
    }
    if (c.agents.includes("codex")) {
      for (const p of c.instructions) {
        const file = resolvePath(p, ctx);
        if (!Object.hasOwn(instructionFiles, file)) problems.push(`lane "${c.lane}": instructions file ${file} not found`);
      }
    }
    const fileName = laneFiles?.[c.lane];
    if (fileName !== undefined && fileName !== `${c.lane}.yaml`) {
      problems.push(`lane "${c.lane}": file name must be ${c.lane}.yaml`);
    }
  }

  for (let i = 0; i < lanes.length; i++) {
    for (let j = i + 1; j < lanes.length; j++) {
      const c1 = lanes[i]!;
      const c2 = lanes[j]!;
      for (const d1 of laneDirs(c1, device).map((d) => resolvePath(d, ctx))) {
        if (laneDirs(c2, device).some((d2) => overlaps(d1, resolvePath(d2, ctx)))) {
          problems.push(`dir "${d1}" is claimed by "${c1.lane}" and "${c2.lane}"`);
        }
      }
    }
  }

  const owners = new Map<string, string>();
  const reported = new Set<string>();
  for (const c of lanes) {
    for (const a of c.accounts) {
      if (!("subscription" in a)) continue;
      const first = owners.get(a.subscription);
      if (first === undefined) owners.set(a.subscription, c.lane);
      else if (first !== c.lane && !reported.has(a.subscription)) {
        reported.add(a.subscription);
        problems.push(
          `identity "${a.subscription}" is used by "${first}" and "${c.lane}"; v1 allows one lane per account`,
        );
      }
    }
  }

  if (problems.length > 0) throw new CompileError(problems);
}
