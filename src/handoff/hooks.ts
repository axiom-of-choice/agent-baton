import { type ChildProcess, type SpawnOptions, spawn as nodeSpawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { loadClients } from "../commands/clients.js";
import { resolveClient } from "../launch/resolve.js";
import { canonicalPath } from "../paths.js";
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
  // Defaults to the real spawn, this process's execPath and argv[1]; tests inject fakes.
  spawn?: SpawnFn;
  execPath?: string;
  argv1?: string;
};

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => Pick<ChildProcess, "unref">;

export async function readProcessStdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// Identity name -> directory, from agent-shim. Throws on any failure.
export async function identityDirectories(io: Pick<HookIo, "makeRunner">, bin: string): Promise<Map<string, string>> {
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
  const loaded = loadClients(io.configPath, io.home);
  if (!loaded.ok) {
    if (loaded.kind === "config-missing" || loaded.kind === "clients-missing") return [];
    throw new Error(loaded.kind === "config-invalid" ? `invalid config ${loaded.path}: ${loaded.detail}` : loaded.detail);
  }
  const { config, clients } = loaded;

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

// Detached `baton sessions sync` in bucket mode, output appended to sessions-sync.log. Never waits.
export function startBackgroundSessionSync(io: HookIo): void {
  try {
    const loaded = loadClients(io.configPath, io.home);
    if (!loaded.ok) {
      if (loaded.kind !== "config-missing" && loaded.kind !== "clients-missing") {
        io.stderr(`baton handoff read: sessions sync not started: ${loaded.detail}\n`);
      }
      return;
    }
    if (loaded.config.sessions?.mode !== "bucket") return;

    mkdirSync(loaded.stateDir, { recursive: true });
    const fd = openSync(path.join(loaded.stateDir, "sessions-sync.log"), "a");
    try {
      const spawnFn: SpawnFn = io.spawn ?? ((command, args, options) => nodeSpawn(command, args, options));
      const script = io.argv1 ?? process.argv[1];
      if (!script) throw new Error("no script path to run");
      const child = spawnFn(io.execPath ?? process.execPath, [script, "sessions", "sync", "--quiet"], {
        detached: true,
        stdio: ["ignore", fd, fd],
      });
      child.unref();
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    io.stderr(`baton handoff read: sessions sync not started: ${msg(err)}\n`);
  }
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
  startBackgroundSessionSync(io);
}
