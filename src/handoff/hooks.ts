import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import type { ResolvedClient } from "../compile/types.js";
import { resolveClient } from "../launch/resolve.js";
import { ConfigSchema } from "../manifest/schema.js";
import { canonicalPath, resolvePath } from "../paths.js";
import type { Runner } from "../shim/runner.js";
import { renderStopped } from "./render.js";
import { findStoppedSessions, type StoppedSession } from "./transcripts.js";

export type HookIo = {
  stdin: () => Promise<string>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  home: string;
  now: () => Date;
  configPath: string;
  makeRunner: (bin: string) => Runner;
};

export async function readProcessStdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === "ENOENT";

// Identity name -> directory, from agent-shim. Throws on any failure.
async function identityDirectories(io: HookIo, bin: string): Promise<Map<string, string>> {
  const res = await io.makeRunner(bin).run(["identity", "list", "--json"]);
  if (res.code !== 0) throw new Error(`identity list --json: ${res.stderr}`);
  const data: unknown = JSON.parse(res.stdout);
  if (!Array.isArray(data)) throw new Error("identity list --json: not an array");
  const out = new Map<string, string>();
  for (const i of data) {
    if (typeof i?.name === "string" && typeof i?.directory === "string") out.set(i.name, i.directory);
  }
  return out;
}

// Stopped sessions of the folder's client, newest first. Missing config or clients.json means none.
export async function stoppedForFolder(
  io: HookIo,
  cwdIn: string,
  excludeSessionId?: string,
): Promise<StoppedSession[]> {
  let config: ReturnType<typeof ConfigSchema.parse>;
  try {
    const parsed = ConfigSchema.safeParse(parse(fs.readFileSync(io.configPath, "utf8")));
    if (!parsed.success) throw new Error(`invalid config ${io.configPath}: ${parsed.error.message}`);
    config = parsed.data;
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }

  const source = resolvePath(config.source, { home: io.home, source: io.home });
  const root = resolvePath(config.stateDir, { home: io.home, source });
  let clients: ResolvedClient[];
  try {
    clients = JSON.parse(fs.readFileSync(path.join(root, "clients.json"), "utf8")) as ResolvedClient[];
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }

  const cwd = canonicalPath(cwdIn);
  const client = resolveClient(cwd, clients.map((c) => ({ ...c, dirs: c.dirs.map(canonicalPath) })));
  if (!client) return [];

  const configDirs: string[] = [];
  for (const a of client.accounts) if (a.kind === "profile") configDirs.push(a.configDir);
  if (client.accounts.some((a) => a.kind === "subscription")) {
    try {
      const dirs = await identityDirectories(io, config.agentShimBin);
      for (const a of client.accounts) {
        const dir = a.kind === "subscription" ? dirs.get(a.identity) : undefined;
        if (dir) configDirs.push(dir);
      }
    } catch (err) {
      io.stderr(`baton handoff: subscription transcripts skipped: ${msg(err)}\n`);
    }
  }

  return findStoppedSessions({
    cwd,
    configDirs,
    nowMs: io.now().getTime(),
    excludeSessionId,
  });
}

// SessionStart hook: stdout becomes session context. Never throws.
export async function handoffRead(io: HookIo): Promise<void> {
  try {
    const payload = JSON.parse(await io.stdin());
    if (typeof payload.cwd !== "string" || payload.cwd === "") throw new Error("payload has no cwd");
    const text = renderStopped(await stoppedForFolder(io, payload.cwd, payload.session_id));
    if (text) io.stdout(`${text}\n`);
  } catch (err) {
    io.stderr(`baton handoff read: ${msg(err)}\n`);
  }
}
