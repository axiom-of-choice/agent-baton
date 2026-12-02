import { type ChildProcess, type SpawnOptions, spawn as nodeSpawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadLanes } from "../commands/lanes.js";
import { resolveLane } from "../launch/resolve.js";
import { canonicalPath } from "../paths.js";
import { readDeviceCache } from "../sessions/engine.js";
import { accountNames, recordLaunch } from "../sessions/list.js";
import type { Runner } from "../shim/runner.js";
import { readUsage } from "../usage/shim.js";
import { usageLine } from "../usage/warn.js";
import { renderMerged, renderStopped } from "./render.js";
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

// Stopped sessions of the folder's lane, newest first. Missing config or lanes.json means none.
export async function stoppedForFolder(
  io: HookIo,
  cwdIn: string,
  excludeSessionId?: string,
): Promise<StoppedSession[]> {
  const loaded = loadLanes(io.configPath, io.home);
  if (!loaded.ok) {
    if (loaded.kind === "config-missing" || loaded.kind === "lanes-missing") return [];
    throw new Error(loaded.kind === "config-invalid" ? `invalid config ${loaded.path}: ${loaded.detail}` : loaded.detail);
  }
  const { config, lanes } = loaded;

  const cwd = canonicalPath(cwdIn);
  const lane = resolveLane(cwd, lanes.map((c) => ({ ...c, dirs: c.dirs.map(canonicalPath) })));
  if (!lane) return [];

  const configDirs: string[] = [];
  for (const a of lane.accounts) if (a.kind === "profile") configDirs.push(a.configDir);
  if (lane.accounts.some((a) => a.kind === "subscription")) {
    try {
      const dirs = await identityDirectories(io, config.agentShimBin);
      for (const a of lane.accounts) {
        const dir = a.kind === "subscription" ? dirs.get(a.identity) : undefined;
        if (dir) configDirs.push(dir);
      }
    } catch (err) {
      io.stderr(`laneswap handoff: subscription transcripts skipped: ${msg(err)}\n`);
    }
  }

  return findStoppedSessions({
    cwd,
    configDirs,
    nowMs: io.now().getTime(),
    excludeSessionId,
  });
}

// Detached `laneswap sessions sync` in bucket mode, output appended to sessions-sync.log. Never waits.
export function startBackgroundSessionSync(io: HookIo): void {
  try {
    const loaded = loadLanes(io.configPath, io.home);
    if (!loaded.ok) {
      if (loaded.kind !== "config-missing" && loaded.kind !== "lanes-missing") {
        io.stderr(`laneswap handoff read: sessions sync not started: ${loaded.detail}\n`);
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
      const child = spawnFn(io.execPath ?? process.execPath, [script, "sessions", "sync", "--quiet", "--timestamp"], {
        detached: true,
        stdio: ["ignore", fd, fd],
      });
      child.unref();
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    io.stderr(`laneswap handoff read: sessions sync not started: ${msg(err)}\n`);
  }
}

// Identity name -> directory read straight from ~/.agent-shim/identities. `agent-shim identity list`
// takes about 210ms, too slow for a SessionStart hook.
function identityDirsOnDisk(home: string): Map<string, string> {
  const root = path.join(home, ".agent-shim", "identities");
  const out = new Map<string, string>();
  for (const name of readdirSync(root)) out.set(name, path.join(root, name));
  return out;
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

function loginUuid(file: string): string | undefined {
  try {
    const uuid = JSON.parse(readFileSync(file, "utf8"))?.oauthAccount?.accountUuid;
    return typeof uuid === "string" && uuid !== "" ? uuid : undefined;
  } catch {
    return undefined;
  }
}

// Which account started this session: the identity whose dir is CLAUDE_CONFIG_DIR, else the identity
// that owns the login in that dir (plain `claude` keeps it in ~/.claude.json), else the dir itself.
export function currentAccount(io: Pick<HookIo, "env" | "home">): string {
  const dir = io.env.CLAUDE_CONFIG_DIR || path.join(io.home, ".claude");
  let identities = new Map<string, string>();
  try {
    identities = identityDirsOnDisk(io.home);
  } catch {
    // no agent-shim identities
  }
  const realDir = real(dir);
  for (const [name, d] of identities) if (real(d) === realDir) return name;

  let uuid = loginUuid(path.join(dir, ".claude.json"));
  if (uuid === undefined && realDir === real(path.join(io.home, ".claude"))) {
    uuid = loginUuid(path.join(io.home, ".claude.json"));
  }
  const name = uuid === undefined ? undefined : accountNames(identities).get(uuid);
  if (name !== undefined) return name;
  return dir === io.home ? "~" : dir.startsWith(`${io.home}${path.sep}`) ? `~${dir.slice(io.home.length)}` : dir;
}

// The agent-shim identity of this session, or undefined for a profile or an unknown login.
export function currentIdentity(io: Pick<HookIo, "env" | "home">): string | undefined {
  const name = currentAccount(io);
  try {
    return identityDirsOnDisk(io.home).has(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

// Stored usage of the session's identity, no network. Null without an identity or a config.
async function sessionUsageLine(io: HookIo): Promise<string | null> {
  const identity = currentIdentity(io);
  if (identity === undefined) return null;
  const loaded = loadLanes(io.configPath, io.home);
  if (!loaded.ok) return null;
  const [usage] = await readUsage(io.makeRunner(loaded.config.agentShimBin), { identity });
  return usage ? usageLine(usage, io.now().getTime()) : null;
}

// Appends {sessionId, account, at, source} to launches.jsonl. Errors are swallowed.
function recordSessionAccount(io: HookIo, payload: any): void {
  try {
    if (typeof payload?.session_id !== "string" || payload.session_id === "") return;
    const loaded = loadLanes(io.configPath, io.home);
    if (!loaded.ok) return;
    recordLaunch(path.join(loaded.stateDir, "launches.jsonl"), {
      sessionId: payload.session_id,
      account: currentAccount(io),
      at: io.now().toISOString(),
      ...(typeof payload.source === "string" ? { source: payload.source } : {}),
    });
  } catch {
    // never fail the session over bookkeeping
  }
}

// Says once per merge that a resumed session was merged. The mark file maps session id to `merged.at`.
function mergeNotice(io: HookIo, payload: any): string | null {
  if (payload?.source !== "resume" || typeof payload.session_id !== "string" || payload.session_id === "") return null;
  const id: string = payload.session_id;
  const loaded = loadLanes(io.configPath, io.home);
  if (!loaded.ok) return null;
  // Cache rels are <profile>/<slug>/<id>.jsonl.
  const merged = [...readDeviceCache(loaded.stateDir)]
    .filter(([rel]) => rel.split("/").length === 3 && rel.endsWith(`/${id}.jsonl`))
    .map(([, info]) => info.merged)
    .find((m) => m !== undefined);
  if (merged === undefined) return null;
  const file = path.join(loaded.stateDir, "merge-notices.json");
  let marks: Record<string, string> = {};
  try {
    const v: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (v && typeof v === "object") marks = v as Record<string, string>;
  } catch {
    // no marks yet, or unreadable: treat as empty
  }
  if (marks[id] === merged.at) return null;
  writeFileSync(file, JSON.stringify({ ...marks, [id]: merged.at }, null, 2));
  return renderMerged(merged, id);
}

// SessionStart hook: stdout becomes session context. Never throws.
export async function handoffRead(io: HookIo): Promise<void> {
  try {
    const payload = JSON.parse(await io.stdin());
    recordSessionAccount(io, payload);
    if (typeof payload.cwd !== "string" || payload.cwd === "") throw new Error("payload has no cwd");
    const text = renderStopped(await stoppedForFolder(io, payload.cwd, payload.session_id));
    if (text) io.stdout(`${text}\n`);
    const notice = mergeNotice(io, payload);
    if (notice) io.stdout(`${notice}\n`);
  } catch (err) {
    io.stderr(`laneswap handoff read: ${msg(err)}\n`);
  }
  try {
    const line = await sessionUsageLine(io);
    if (line) io.stdout(`${line}\n`);
  } catch (err) {
    io.stderr(`laneswap handoff read: usage line skipped: ${msg(err)}\n`);
  }
  startBackgroundSessionSync(io);
}
