import fs from "node:fs";
import path from "node:path";
import { projectDirName } from "../handoff/transcripts.js";
import type { Merged } from "./engine.js";
import type { SummaryCache } from "./summary-cache.js";
import { type SessionSummary, summarize } from "./summary.js";

export type AccountNames = Map<string, string>; // accountUuid -> agent-shim identity name

export function accountNames(identityDirs: Map<string, string>): AccountNames {
  const out: AccountNames = new Map();
  for (const [name, dir] of identityDirs) {
    try {
      const uuid = JSON.parse(fs.readFileSync(path.join(dir, ".claude.json"), "utf8"))?.oauthAccount?.accountUuid;
      if (typeof uuid === "string" && uuid !== "") out.set(uuid, name);
    } catch {
      // identity without a readable .claude.json
    }
  }
  return out;
}

export type Launch = { account: string; at: string };

export function readLaunches(file: string): Map<string, Launch> {
  const out = new Map<string, Launch>();
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    try {
      const e = JSON.parse(line);
      if (typeof e?.sessionId === "string" && typeof e.account === "string" && typeof e.at === "string") {
        out.set(e.sessionId, { account: e.account, at: e.at });
      }
    } catch {
      // broken line
    }
  }
  return out;
}

export function recordLaunch(file: string, l: { sessionId: string; account: string; at: string; source?: string }): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(l)}\n`);
}

// device: Mac that first uploaded the session; lastDevice: Mac that last wrote it; null when unknown.
export type Listed = SessionSummary & {
  // The cwd whose projects slug holds the transcript: where Claude finds the session. lastCwd only says where the last cd left it.
  folder: string | undefined;
  account: string;
  cwdExists: boolean;
  openPid?: number;
  openCwd?: string;
  openJob?: string;
  device?: string | null;
  lastDevice?: string | null;
  merged?: Merged;
  local?: boolean;
};

/** `local` for this Mac, the device name otherwise, `?` when unknown; `origin→last` when they differ. */
export function deviceLabel(device: string | null | undefined, lastDevice: string | null | undefined, thisDevice: string): string {
  const name = (d: string | null | undefined): string => (d == null ? "?" : d === thisDevice ? "local" : d);
  const origin = name(device);
  return lastDevice != null && lastDevice !== device ? `${origin}→${name(lastDevice)}` : origin;
}

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

// Subagent worktrees live under <repo>/.claude/worktrees/agent-<hex> and would flood the list.
// Worktrees the user named sit in the same folder and stay listed.
export const inWorktree = (l: Pick<Listed, "folder">): boolean =>
  l.folder !== undefined && l.folder.split(path.sep).join("/").includes("/.claude/worktrees/agent-");

export function listSessions(o: {
  roots: string[];
  names: AccountNames;
  profileOf: (root: string) => string | undefined;
  sinceMs?: number;
  launches?: Map<string, Launch>;
  // Updated in place: a summary is reused when size and mtime match; files not seen this pass are dropped.
  cache?: SummaryCache;
  // Called with the number of groups finished so far, before each group and once more at the end.
  onProgress?: (done: number, total: number) => void;
}): Listed[] {
  // Several identities share one projects folder, so roots are deduped by realpath.
  const roots = new Map<string, string>();
  for (const root of o.roots) {
    try {
      const real = fs.realpathSync(root);
      if (!roots.has(real)) roots.set(real, root);
    } catch {
      // root does not exist
    }
  }

  const candidates: { file: string; root: string; link: boolean }[] = [];
  for (const [real, root] of roots) {
    let slugs: string[];
    try {
      slugs = fs.readdirSync(real);
    } catch {
      continue;
    }
    for (const slug of slugs) {
      const dir = path.join(real, slug);
      if (!isDir(dir)) continue;
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        if (!n.endsWith(".jsonl")) continue;
        const file = path.join(dir, n);
        candidates.push({ file, root, link: fs.lstatSync(file).isSymbolicLink() });
      }
    }
  }
  // Real files first, so a symlink to one of them is the duplicate.
  candidates.sort((a, b) => Number(a.link) - Number(b.link));

  // A hard-linked transcript (a renamed folder) shows up in two slug dirs: one entry per (dev, ino).
  const groups = new Map<string, typeof candidates>();
  for (const c of candidates) {
    try {
      const st = fs.statSync(c.file);
      const key = `${st.dev}:${st.ino}`;
      const g = groups.get(key);
      if (g) g.push(c);
      else groups.set(key, [c]);
    } catch {
      // unreadable or dangling link
    }
  }

  const out: Listed[] = [];
  const visited = new Set<string>();
  let done = 0;
  for (const [, group] of groups) {
    o.onProgress?.(done++, groups.size);
    const c = group[0]!;
    let s: SessionSummary;
    try {
      // mtime is never older than the last line, so it is only a cheap pre-skip; import and sync refresh it.
      const { size, mtimeMs } = fs.statSync(c.file);
      if (o.sinceMs !== undefined && mtimeMs < o.sinceMs) continue;
      visited.add(c.file);
      const hit = o.cache?.get(c.file);
      if (hit && hit.size === size && hit.mtimeMs === mtimeMs) {
        s = { ...hit.summary, file: c.file };
      } else {
        s = summarize(c.file, fs.readFileSync(c.file, "utf8"));
        o.cache?.set(c.file, { size, mtimeMs, summary: s });
        s = { ...s };
      }
    } catch {
      continue;
    }
    // Nothing to resume from: no timestamp and no folder.
    if (s.lastTimestamp === undefined && s.lastCwd === undefined) continue;
    if (o.sinceMs !== undefined && !((Date.parse(s.lastTimestamp ?? "") || 0) >= o.sinceMs)) continue;
    let folder = s.lastCwd;
    for (const c of [...s.cwds].reverse()) {
      const slug = projectDirName(c);
      const home = group.find((g) => path.basename(path.dirname(g.file)) === slug);
      if (home) {
        s.file = home.file;
        folder = c;
        break;
      }
    }
    const launched = o.launches?.get(s.sessionId)?.account;
    const account =
      launched ??
      (s.owner !== undefined ? (o.names.get(s.owner) ?? s.owner.slice(0, 8)) : (o.profileOf(c.root) ?? "?"));
    out.push({ ...s, folder, account, cwdExists: folder !== undefined && isDir(folder) });
  }
  o.onProgress?.(groups.size, groups.size);
  if (o.cache) {
    for (const k of [...o.cache.keys()]) if (!visited.has(k)) o.cache.delete(k);
  }
  const ts = (l: Listed): number => Date.parse(l.lastTimestamp ?? "") || 0;
  // Claude copies the whole transcript into the slug of every worktree a session enters, so one
  // id can have several separate files. A copy outside a subagent worktree beats one inside it
  // (those are filtered out later and would hide the session); otherwise the one written last wins.
  const newest = new Map<string, Listed>();
  for (const l of out) {
    const cur = newest.get(l.sessionId);
    if (cur === undefined || (inWorktree(cur) && !inWorktree(l)) || (inWorktree(cur) === inWorktree(l) && ts(l) > ts(cur))) {
      newest.set(l.sessionId, l);
    }
  }
  return [...newest.values()].sort((a, b) => ts(b) - ts(a));
}
