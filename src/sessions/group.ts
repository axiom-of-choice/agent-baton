import path from "node:path";
import type { Listed } from "./list.js";

export function tilde(p: string, home: string): string {
  return p === home ? "~" : p.startsWith(`${home}${path.sep}`) ? `~${p.slice(home.length)}` : p;
}

export type FolderGroup = { folder: string | undefined; current: boolean; sessions: Listed[] };

/** True when `folder` is `dir` or sits below it. */
export function inFolder(folder: string, dir: string): boolean {
  const rel = path.relative(dir, folder);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const time = (l: Listed): number => {
  const t = new Date(l.lastTimestamp ?? "").getTime();
  return Number.isNaN(t) ? 0 : t;
};

/**
 * One group per last folder. The folder `here` first, then its subfolders and then the rest, each
 * of those two by newest session, then sessions with no folder. Each group keeps the order of `list`.
 */
export function groupByFolder(list: Listed[], here: string | undefined): FolderGroup[] {
  const byFolder = new Map<string | undefined, Listed[]>();
  for (const l of list) {
    const group = byFolder.get(l.lastCwd);
    if (group) group.push(l);
    else byFolder.set(l.lastCwd, [l]);
  }
  const groups = [...byFolder].map(([folder, sessions]) => ({
    folder,
    current: folder !== undefined && here !== undefined && inFolder(folder, here),
    sessions,
    newest: Math.max(...sessions.map(time)),
  }));
  const rank = (g: { folder: string | undefined; current: boolean }): number =>
    g.folder === undefined ? 3 : g.folder === here ? 0 : g.current ? 1 : 2;
  groups.sort((a, b) => rank(a) - rank(b) || (rank(a) === 3 ? 0 : b.newest - a.newest));
  return groups.map(({ folder, current, sessions }) => ({ folder, current, sessions }));
}

export function groupHeader(g: FolderGroup, home: string): string {
  const name = g.folder === undefined ? "?" : tilde(g.folder, home);
  const worktree = g.folder?.split(path.sep).join("/").includes("/.claude/worktrees/") ? " (worktree)" : "";
  const moved = g.sessions[0]?.cwdExists === false ? " (moved)" : "";
  return `── ${name}${worktree}${moved}${g.current ? " (current)" : ""} ──`;
}
