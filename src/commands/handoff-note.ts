import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ResolvedLane } from "../compile/types.js";
import type { Config } from "../manifest/schema.js";
import { captureGit, lastExchange, renderNote, writeNote } from "../handoff/note.js";
import { identityDirectories } from "../handoff/hooks.js";
import { projectDirName } from "../handoff/transcripts.js";
import { resolveLane } from "../launch/resolve.js";
import { canonicalPath } from "../paths.js";
import type { Runner } from "../shim/runner.js";
import { loadLanes } from "./lanes.js";
import { resolveConfigPath } from "./sync.js";

export type Out = { lines: string[]; exitCode: number };

export type FolderLane = { ok: true; cwd: string; config: Config; stateDir: string; lane: ResolvedLane } | ({ ok: false } & Out);

// The lane that owns `cwdIn`, or the message and exit code to print when there is none.
export function laneForFolder(o: { cwd: string; home: string; env: NodeJS.ProcessEnv; configPath?: string }): FolderLane {
  const loaded = loadLanes(resolveConfigPath(o.configPath, o.env, o.home), o.home);
  if (!loaded.ok) {
    if (loaded.kind === "config-invalid") return { ok: false, lines: [`[invalid] ${loaded.path}: ${loaded.detail}`], exitCode: 2 };
    if (loaded.kind === "lanes-missing") return { ok: false, lines: ['run "laneswap sync" first'], exitCode: 1 };
    return { ok: false, lines: [`cannot read ${loaded.path}: ${loaded.detail}`], exitCode: 1 };
  }
  const cwd = fs.realpathSync(o.cwd);
  const lane = resolveLane(cwd, loaded.lanes.map((l) => ({ ...l, dirs: l.dirs.map(canonicalPath) })));
  if (!lane) return { ok: false, lines: [`no lane for ${cwd}`], exitCode: 1 };
  return { ok: true, cwd, config: loaded.config, stateDir: loaded.stateDir, lane };
}

type Candidate = { configDir: string; account: string };

// Every config folder that can hold the lane's Claude transcripts, with a label for the note.
async function laneConfigDirs(lane: ResolvedLane, config: Config, makeRunner: (bin: string) => Runner): Promise<Candidate[]> {
  const out: Candidate[] = [];
  let identities = new Map<string, string>();
  if (lane.accounts.some((a) => a.kind === "subscription")) {
    identities = await identityDirectories({ makeRunner }, config.agentShimBin);
  }
  for (const a of lane.accounts) {
    if (a.kind === "profile") out.push({ configDir: a.configDir, account: `profile ${a.configDir}` });
    else {
      const dir = identities.get(a.identity);
      if (dir) out.push({ configDir: dir, account: `subscription ${a.identity}` });
    }
  }
  return out;
}

function newestTranscript(candidates: Candidate[], cwd: string): { file: string; account: string } | undefined {
  let best: { file: string; account: string; mtimeMs: number } | undefined;
  for (const c of candidates) {
    const dir = path.join(c.configDir, "projects", projectDirName(cwd));
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.filter((n) => n.endsWith(".jsonl"))) {
      const file = path.join(dir, name);
      const { mtimeMs } = fs.statSync(file);
      if (!best || mtimeMs > best.mtimeMs) best = { file, account: c.account, mtimeMs };
    }
  }
  return best;
}

function gitRunner(cwd: string): (args: string[]) => string | null {
  return (args) => {
    const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout.replace(/\n$/, "") : null;
  };
}

export type HandoffNoteRequest = {
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  configPath?: string;
  reason: "limit" | "manual";
  noteFile?: string;
  makeRunner: (bin: string) => Runner;
  now: () => Date;
};

export async function handoffNote(req: HandoffNoteRequest): Promise<Out> {
  const found = laneForFolder(req);
  if (!found.ok) return { lines: found.lines, exitCode: found.exitCode };
  const { cwd, config, stateDir, lane } = found;

  try {
    const agentNote = req.noteFile ? fs.readFileSync(path.resolve(req.cwd, req.noteFile), "utf8") : undefined;
    const transcript = newestTranscript(await laneConfigDirs(lane, config, req.makeRunner), cwd);
    const exchange = transcript ? lastExchange(fs.readFileSync(transcript.file, "utf8").split("\n")) : {};
    const time = req.now();
    const markdown = renderNote({
      lane: lane.lane,
      account: transcript?.account ?? "not found",
      fromAgent: "claude",
      reason: req.reason,
      time,
      folder: cwd,
      agentNote,
      ...exchange,
      git: captureGit(gitRunner(cwd)),
    });
    const written = writeNote(stateDir, lane.lane, markdown, time);
    const lines = [`[written] ${written.path}`];
    if (written.redacted > 0) lines.push(`[redacted] ${written.redacted}`);
    return { lines, exitCode: 0 };
  } catch (err) {
    return { lines: [(err as Error).message], exitCode: 1 };
  }
}
