import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { CompileError } from "../compile/validate.js";
import type { CompileInput, McpServer } from "../compile/types.js";
import { resolvePath } from "../paths.js";
import { ClientSchema, ConfigSchema } from "./schema.js";

export type LoadedInput = CompileInput & { clientFiles: Record<string, string> };

function readYaml<T>(file: string, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new CompileError([`${file}: ${(err as Error).message}`]);
  }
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
  const config = readYaml(opts.configPath, ConfigSchema);
  const source = resolvePath(config.source, { home, source: home });
  const ctx = { home, source };
  const clientsDir = resolvePath(config.clientsDir, ctx);
  const skillsDir = resolvePath(config.skillsDir, ctx);

  const clients: LoadedInput["clients"] = [];
  const clientFiles: Record<string, string> = {};
  for (const file of listYamlFiles(clientsDir)) {
    const client = readYaml(path.join(clientsDir, file), ClientSchema);
    if (Object.hasOwn(clientFiles, client.client)) {
      throw new CompileError([
        `client "${client.client}" is defined in ${clientFiles[client.client]} and ${file}`,
      ]);
    }
    clientFiles[client.client] = file;
    clients.push(client);
  }

  const mcpFiles: CompileInput["mcpFiles"] = {};
  for (const c of clients) {
    if (!c.mcp) continue;
    const file = resolvePath(c.mcp.file, ctx);
    if (Object.hasOwn(mcpFiles, file) || !fs.existsSync(file)) continue;
    mcpFiles[file] = readMcp(file);
  }

  return {
    config,
    clients,
    home,
    device: opts.device,
    skillsAvailable: listSkills(skillsDir),
    mcpFiles,
    clientFiles,
  };
}
