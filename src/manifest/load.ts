import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { CompileError } from "../compile/validate.js";
import type { CompileInput, McpServer } from "../compile/types.js";
import { resolvePath } from "../paths.js";
import { LaneSchema, ConfigSchema, RENAMED_KEYS, renamedKeyProblems } from "./schema.js";

export type LoadedInput = CompileInput & { laneFiles: Record<string, string> };

function readYaml<T>(file: string, schema: z.ZodType<T>, renames: Readonly<Record<string, string>>, suffix = ""): T {
  let raw: unknown;
  try {
    raw = parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new CompileError([`${file}: ${(err as Error).message}`]);
  }
  const renamed = renamedKeyProblems(raw, renames, suffix);
  if (renamed.length > 0) throw new CompileError(renamed.map((p) => `${file}: ${p}`));
  const res = schema.safeParse(raw);
  if (!res.success) throw new CompileError([`${file}: ${z.prettifyError(res.error)}`]);
  return res.data;
}

function listYamlFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith(".yaml")).sort();
  } catch (err) {
    throw new CompileError([`${dir}: ${(err as Error).message}`]);
  }
}

function listSkills(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => fs.existsSync(path.join(dir, n, "SKILL.md")))
    .sort();
}

function readMcp(file: string): { mcpServers: Record<string, McpServer> } {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new CompileError([`${file}: ${(err as Error).message}`]);
  }
  const servers = (raw as { mcpServers?: unknown } | null)?.mcpServers;
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) {
    throw new CompileError([`${file}: mcpServers must be an object`]);
  }
  return { mcpServers: servers as Record<string, McpServer> };
}

export function loadInput(opts: { configPath: string; home: string; device: string }): LoadedInput {
  const { home } = opts;
  const config = readYaml(opts.configPath, ConfigSchema, RENAMED_KEYS.config);
  const source = resolvePath(config.source, { home, source: home });
  const ctx = { home, source };
  const lanesDir = resolvePath(config.lanesDir, ctx);
  const skillsDir = resolvePath(config.skillsDir, ctx);

  const lanes: LoadedInput["lanes"] = [];
  const laneFiles: Record<string, string> = {};
  for (const file of listYamlFiles(lanesDir)) {
    const lane = readYaml(path.join(lanesDir, file), LaneSchema, RENAMED_KEYS.lane, ":");
    if (Object.hasOwn(laneFiles, lane.lane)) {
      throw new CompileError([
        `lane "${lane.lane}" is defined in ${laneFiles[lane.lane]} and ${file}`,
      ]);
    }
    laneFiles[lane.lane] = file;
    lanes.push(lane);
  }

  const mcpFiles: CompileInput["mcpFiles"] = {};
  for (const c of lanes) {
    if (!c.mcp) continue;
    const file = resolvePath(c.mcp.file, ctx);
    if (Object.hasOwn(mcpFiles, file) || !fs.existsSync(file)) continue;
    mcpFiles[file] = readMcp(file);
  }

  // Codex has no @import, so its AGENTS.md inlines the files; only its lanes need the text.
  const instructionFiles: CompileInput["instructionFiles"] = {};
  for (const c of lanes) {
    if (!c.agents.includes("codex")) continue;
    for (const p of c.instructions) {
      const file = resolvePath(p, ctx);
      if (Object.hasOwn(instructionFiles, file) || !fs.existsSync(file)) continue;
      try {
        instructionFiles[file] = fs.readFileSync(file, "utf8");
      } catch (err) {
        throw new CompileError([`${file}: ${(err as Error).message}`]);
      }
    }
  }

  return {
    config,
    lanes,
    home,
    device: opts.device,
    skillsAvailable: listSkills(skillsDir),
    mcpFiles,
    instructionFiles,
    laneFiles,
  };
}
