import fs from "node:fs";
import path from "node:path";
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

export function recordLaunch(file: string, l: { sessionId: string; account: string; at: string }): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(l)}\n`);
}

export type Listed = SessionSummary & { account: string; cwdExists: boolean; root: string };

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export function listSessions(o: {
  roots: string[];
  names: AccountNames;
  profileOf: (root: string) => string | undefined;
  sinceMs?: number;
  launches?: Map<string, Launch>;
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

  const seen = new Set<string>();
  const out: Listed[] = [];
  for (const c of candidates) {
    let real: string;
    let mtimeMs: number;
    let text: string;
    try {
      real = fs.realpathSync(c.file);
      if (seen.has(real)) continue;
      mtimeMs = fs.statSync(c.file).mtimeMs;
      if (o.sinceMs !== undefined && mtimeMs < o.sinceMs) continue;
      text = fs.readFileSync(c.file, "utf8");
    } catch {
      continue;
    }
    seen.add(real);
    const s = summarize(c.file, text);
    const launched = o.launches?.get(s.sessionId)?.account;
    const account =
      launched ??
      (s.owner !== undefined ? (o.names.get(s.owner) ?? s.owner.slice(0, 8)) : (o.profileOf(c.root) ?? "?"));
    out.push({ ...s, account, cwdExists: s.lastCwd !== undefined && isDir(s.lastCwd), root: c.root });
  }
  const ts = (l: Listed): number => Date.parse(l.lastTimestamp ?? "") || 0;
  return out.sort((a, b) => ts(b) - ts(a));
}
