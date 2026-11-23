import path from "node:path";
import { resolvePath } from "../paths.js";
import type { Client } from "../manifest/schema.js";
import type { CompileInput } from "./types.js";

export class CompileError extends Error {
  constructor(public problems: string[]) {
    super(problems.join("\n"));
    this.name = "CompileError";
  }
}

export function clientDirs(c: Client, device: string): string[] {
  return c.devices?.[device]?.dirs ?? c.dirs;
}

export type ValidateInput = CompileInput & { clientFiles?: Record<string, string> };

function overlaps(a: string, b: string): boolean {
  if (a === b) return true;
  return a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

export function validate(input: ValidateInput): void {
  const { config, home, device, skillsAvailable, mcpFiles, clientFiles } = input;
  const ctx = { home, source: resolvePath(config.source, { home, source: home }) };
  const clients = [...input.clients].sort((a, b) => a.client.localeCompare(b.client));
  const problems: string[] = [];

  for (const c of clients) {
    if (c.skills !== "all") {
      for (const s of c.skills) {
        if (!skillsAvailable.includes(s)) {
          problems.push(`client "${c.client}": skill "${s}" not found in skillsDir`);
        }
      }
    }
    if (c.mcp) {
      const file = resolvePath(c.mcp.file, ctx);
      const loaded = mcpFiles[file];
      if (!loaded) {
        problems.push(`client "${c.client}": mcp file ${file} not loaded`);
      } else if (c.mcp.approve !== "all") {
        for (const s of c.mcp.approve) {
          if (!(s in loaded.mcpServers)) {
            problems.push(`client "${c.client}": mcp approve "${s}" not in ${file}`);
          }
        }
      }
    }
    const fileName = clientFiles?.[c.client];
    if (fileName !== undefined && fileName !== `${c.client}.yaml`) {
      problems.push(`client "${c.client}": file name must be ${c.client}.yaml`);
    }
  }

  for (let i = 0; i < clients.length; i++) {
    for (let j = i + 1; j < clients.length; j++) {
      const c1 = clients[i]!;
      const c2 = clients[j]!;
      for (const d1 of clientDirs(c1, device).map((d) => resolvePath(d, ctx))) {
        if (clientDirs(c2, device).some((d2) => overlaps(d1, resolvePath(d2, ctx)))) {
          problems.push(`dir "${d1}" is claimed by "${c1.client}" and "${c2.client}"`);
        }
      }
    }
  }

  const owners = new Map<string, string>();
  const reported = new Set<string>();
  for (const c of clients) {
    for (const a of c.accounts) {
      if (!("subscription" in a)) continue;
      const first = owners.get(a.subscription);
      if (first === undefined) owners.set(a.subscription, c.client);
      else if (first !== c.client && !reported.has(a.subscription)) {
        reported.add(a.subscription);
        problems.push(
          `identity "${a.subscription}" is used by "${first}" and "${c.client}"; v1 allows one client per account`,
        );
      }
    }
  }

  if (problems.length > 0) throw new CompileError(problems);
}
