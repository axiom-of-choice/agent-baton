import fs from "node:fs";
import path from "node:path";
import type { ResolvedLane } from "../compile/types.js";
import { resolveLane } from "../launch/resolve.js";
import { canonicalPath } from "../paths.js";
import { runAutoSync } from "../sessions/autosync.js";
import type { Runner } from "../shim/runner.js";
import { listAccounts } from "./account.js";
import type { Out } from "./handoff-note.js";
import { loadLanes } from "./lanes.js";
import { describeAccount, type LaunchRequest, prepareLaunch } from "./run.js";
import { resolveConfigPath } from "./sync.js";

const LOG_NAME = "sessions-sync.log";
const STATE_NAME = "sessions-state.json";
// The log is only read from its end; a failed sync writes a few lines at most.
const TAIL_BYTES = 64 * 1024;

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const pad2 = (n: number): string => String(n).padStart(2, "0");
const localTime = (d: Date): string =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === "ENOENT";

// Last `count` non-empty lines of a file, reading at most TAIL_BYTES from its end.
function tailLines(file: string, count: number): string[] {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let lines = buf.toString("utf8").split("\n");
    if (start > 0) lines = lines.slice(1); // the first line may be cut
    return lines.filter((l) => l !== "").slice(-count);
  } finally {
    fs.closeSync(fd);
  }
}

export type SessionsLogRequest = { configPath: string; home: string; lines: number };

// `laneswap sessions log`: the end of the log the auto-sync LaunchAgent writes.
export function sessionsLog(req: SessionsLogRequest): Out {
  const loaded = loadLanes(req.configPath, req.home);
  if (!loaded.ok && loaded.kind === "config-invalid") return { lines: [`[invalid] ${loaded.path}: ${loaded.detail}`], exitCode: 2 };
  if (!loaded.ok && loaded.kind !== "lanes-missing" && loaded.kind !== "lanes-unreadable") {
    return { lines: [`cannot read ${loaded.path}: ${loaded.detail}`], exitCode: 1 };
  }
  // A missing lanes.json still sits in the state folder, which is where the log lives.
  const stateDir = loaded.ok ? loaded.stateDir : path.dirname(loaded.path);
  const file = path.join(stateDir, LOG_NAME);
  try {
    return { lines: tailLines(file, req.lines), exitCode: 0 };
  } catch (err) {
    if (isMissing(err)) return { lines: [`no sync log yet at ${file}`], exitCode: 0 };
    return { lines: [`cannot read ${file}: ${msg(err)}`], exitCode: 1 };
  }
}

export type StatusRequest = {
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  configPath?: string;
  makeRunner: (bin: string) => Runner;
  platform: NodeJS.Platform;
  uid: number;
};

// Runs one part of the report; a failure becomes `unknown (<reason>)` and the others go on.
async function part(label: string, fn: () => Promise<string> | string): Promise<string> {
  try {
    return `${label}: ${await fn()}`;
  } catch (err) {
    return `${label}: unknown (${msg(err).split("\n")[0]})`;
  }
}

type Owner = { lane: ResolvedLane } | { none: true } | { error: string };

// `laneswap status`: where this folder stands, one line per fact. Reads only; never launches, asks or writes.
export async function status(req: StatusRequest): Promise<Out> {
  const configPath = resolveConfigPath(req.configPath, req.env, req.home);
  const loaded = loadLanes(configPath, req.home);
  const need = (): Extract<typeof loaded, { ok: true }> => {
    if (!loaded.ok) throw new Error(loaded.kind === "lanes-missing" ? 'run "laneswap sync" first' : `${loaded.kind}: ${loaded.detail}`);
    return loaded;
  };

  let owner: Owner;
  try {
    const cwd = fs.realpathSync(req.cwd);
    const found = resolveLane(cwd, need().lanes.map((c) => ({ ...c, dirs: c.dirs.map(canonicalPath) })));
    owner = found ? { lane: found } : { none: true };
  } catch (err) {
    owner = { error: msg(err) };
  }
  const withLane = async (label: string, fn: (lane: ResolvedLane) => Promise<string> | string): Promise<string | undefined> => {
    if ("none" in owner) return undefined;
    return part(label, () => {
      if ("error" in owner) throw new Error(owner.error);
      return fn(owner.lane);
    });
  };

  const lines: (string | undefined)[] = [];
  lines.push(
    await part("lane", () => {
      if ("error" in owner) throw new Error(owner.error);
      return "none" in owner ? "no lane owns this folder" : `${owner.lane.lane} (agents: ${owner.lane.agents.join(", ")})`;
    }),
  );
  lines.push(
    await withLane("account", async (lane) => {
      const agent = lane.agents.includes("claude") ? "claude" : (lane.agents[0] ?? "claude");
      const launch: LaunchRequest = { ...req, agent, passthrough: [] };
      // Never asks: where `run` would ask, the answer is "would ask".
      let asked: string | undefined;
      const p = await prepareLaunch(launch, async (_lane, d) => {
        asked = d.reason;
        return { stop: { ok: false, lines: [], exitCode: 0 } };
      });
      if (asked !== undefined) return `would ask (${asked})`;
      if (!p.ok) throw new Error(p.lines[0]);
      return `${describeAccount(p.account)} (${agent})`;
    }),
  );
  lines.push(
    await withLane("usage", async (lane) => {
      const out = await listAccounts({ configPath, home: req.home, lane: lane.lane, json: true, makeRunner: req.makeRunner });
      if (out.exitCode !== 0) throw new Error(out.lines[0]);
      const rows = JSON.parse(out.lines[0]!) as { account: string; type: string; fiveHour: string | null; sevenDay: string | null }[];
      return rows
        .map((r) => (r.type === "profile" ? `${r.account} (profile, no usage)` : `${r.account} 5h ${r.fiveHour ?? "-"} 7d ${r.sevenDay ?? "-"}`))
        .join("; ");
    }),
  );
  lines.push(
    await withLane("handoff note", (lane) => {
      const note = path.join(need().stateDir, "handoffs", lane.lane, "HANDOFF-latest.md");
      try {
        return `${note} (${localTime(fs.statSync(note).mtime)})`;
      } catch (err) {
        if (isMissing(err)) return "none";
        throw err;
      }
    }),
  );

  const mode = (): string => need().config.sessions?.mode ?? "bucket";
  lines.push(await part("sessions mode", mode));

  let lastSync: Date | undefined;
  lines.push(
    await part("last sync", () => {
      if (mode() === "syncthing") return "n/a (syncthing mode)";
      try {
        lastSync = fs.statSync(path.join(need().stateDir, STATE_NAME)).mtime;
        return localTime(lastSync);
      } catch (err) {
        if (isMissing(err)) return "never";
        throw err;
      }
    }),
  );

  // Shown only when the newest error/fail line is newer than the last good sync.
  const failure = await part("last sync error", () => {
    const log = path.join(need().stateDir, LOG_NAME);
    let last: string | undefined;
    let logTime: Date;
    try {
      logTime = fs.statSync(log).mtime;
      last = tailLines(log, 200).filter((l) => /error|fail/i.test(l)).at(-1);
    } catch (err) {
      if (isMissing(err)) return "none";
      throw err;
    }
    if (last === undefined) return "none";
    // Lines written with --timestamp start with an ISO time; without one the log's mtime stands in.
    const stamped = /^(\d{4}-\d{2}-\d{2}T\S+)\s/.exec(last);
    const at = stamped ? new Date(stamped[1]!) : logTime;
    return lastSync === undefined || at.getTime() > lastSync.getTime() ? last : "none";
  });
  if (!failure.endsWith(": none")) lines.push(failure);

  lines.push(
    await part("auto-sync", async () => {
      if (req.platform !== "darwin") return "n/a (macOS only)";
      const out = await runAutoSync({
        action: "status",
        home: req.home,
        env: req.env,
        configPath,
        platform: req.platform,
        uid: req.uid,
        nodePath: "",
        cliPath: "",
        launchctl: req.makeRunner("launchctl"),
      });
      return out.lines.join(", ");
    }),
  );
  return { lines: lines.filter((l): l is string => l !== undefined), exitCode: 0 };
}
