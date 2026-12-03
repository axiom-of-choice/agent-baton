import { appendFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectDirName } from "../src/handoff/transcripts.js";
import { accountNames, deviceLabel, inWorktree, listSessions, readLaunches, recordLaunch } from "../src/sessions/list.js";
import type { SummaryCache } from "../src/sessions/summary-cache.js";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "laneswap-list-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const line = (o: object) => JSON.stringify(o);
function session(root: string, slug: string, id: string, o: { owner?: string; ts: string; cwd?: string }): string {
  const dir = path.join(root, slug);
  mkdirSync(dir, { recursive: true });
  const rows = [];
  if (o.owner) rows.push(line({ type: "session-owner", accountUuid: o.owner, sessionId: id }));
  rows.push(line({ type: "user", timestamp: o.ts, cwd: o.cwd ?? tmp, message: { content: `hello ${id}` } }));
  const file = path.join(dir, `${id}.jsonl`);
  writeFileSync(file, rows.join("\n"));
  return file;
}
const base = { names: new Map([["uuid-bravo", "bravo"]]), profileOf: () => undefined };

describe("accountNames", () => {
  it("maps accountUuid to identity name and ignores unreadable dirs", () => {
    mkdirSync(path.join(tmp, "bravo"));
    writeFileSync(path.join(tmp, "bravo", ".claude.json"), line({ oauthAccount: { accountUuid: "u1" } }));
    mkdirSync(path.join(tmp, "bad"));
    writeFileSync(path.join(tmp, "bad", ".claude.json"), "{nope");
    const names = accountNames(new Map([["bravo", path.join(tmp, "bravo")], ["bad", path.join(tmp, "bad")], ["none", path.join(tmp, "none")]]));
    expect([...names]).toEqual([["u1", "bravo"]]);
  });
});

describe("listSessions", () => {
  it("lists a root reached through two paths once, newest first", () => {
    const root = path.join(tmp, "claude", "projects");
    session(root, "-a", "s1", { owner: "uuid-bravo", ts: "2026-11-20T10:00:00Z" });
    session(root, "-b", "s2", { owner: "uuid-bravo", ts: "2026-11-22T10:00:00Z" });
    symlinkSync(path.join(tmp, "claude"), path.join(tmp, "alias"));
    const out = listSessions({ ...base, roots: [root, path.join(tmp, "alias", "projects")] });
    expect(out.map((s) => s.sessionId)).toEqual(["s2", "s1"]);
  });

  it("counts a symlinked transcript once, and keeps the real file", () => {
    const root = path.join(tmp, "projects");
    const real = session(root, "-old", "s1", { owner: "uuid-bravo", ts: "2026-11-20T10:00:00Z" });
    mkdirSync(path.join(root, "-new"));
    symlinkSync(real, path.join(root, "-new", "s1.jsonl"));
    const out = listSessions({ ...base, roots: [root] });
    expect(out).toHaveLength(1);
    expect(out[0]?.file).toBe(real);
  });

  it("lists a hard-linked transcript once, under the slug of its last folder", () => {
    const root = path.join(tmp, "projects");
    const cwd = path.join(tmp, "new-name");
    const slug = projectDirName(cwd);
    const first = session(root, "-aaa", "s1", { ts: "2026-11-20T10:00:00Z", cwd });
    mkdirSync(path.join(root, slug));
    const home = path.join(root, slug, "s1.jsonl");
    linkSync(first, home);
    const out = listSessions({ ...base, roots: [root] });
    expect(out).toHaveLength(1);
    expect(out[0]?.file).toBe(home);
  });

  it("falls back to the first 8 chars of an unknown account uuid", () => {
    const root = path.join(tmp, "projects");
    session(root, "-a", "s1", { owner: "abcdef1234567890", ts: "2026-11-20T10:00:00Z" });
    expect(listSessions({ ...base, roots: [root] })[0]?.account).toBe("abcdef12");
  });

  it("uses the profile name when there is no session-owner, and ? without one", () => {
    const root = path.join(tmp, "gcp", "projects");
    session(root, "-a", "s1", { ts: "2026-11-20T10:00:00Z" });
    expect(listSessions({ ...base, roots: [root], profileOf: () => "~/.claude-gcp" })[0]?.account).toBe("~/.claude-gcp");
    expect(listSessions({ ...base, roots: [root] })[0]?.account).toBe("?");
  });

  it("skips files older than sinceMs and roots that do not exist", () => {
    const root = path.join(tmp, "projects");
    const old = session(root, "-a", "old", { owner: "uuid-bravo", ts: "2026-11-01T10:00:00Z" });
    utimesSync(old, Date.parse("2026-11-01") / 1000, Date.parse("2026-11-01") / 1000);
    session(root, "-a", "new", { owner: "uuid-bravo", ts: "2026-11-22T10:00:00Z" });
    const out = listSessions({ ...base, roots: [root, path.join(tmp, "missing")], sinceMs: Date.parse("2026-11-15") });
    expect(out.map((s) => s.sessionId)).toEqual(["new"]);
  });

  it("filters on the last message, not on a refreshed mtime", () => {
    const root = path.join(tmp, "projects");
    session(root, "-a", "old", { ts: "2026-10-01T10:00:00Z" });
    session(root, "-a", "new", { ts: "2026-11-22T10:00:00Z" });
    const out = listSessions({ ...base, roots: [root], sinceMs: Date.parse("2026-11-15") });
    expect(out.map((s) => s.sessionId)).toEqual(["new"]);
  });

  it("drops a session with no timestamp and no folder", () => {
    const root = path.join(tmp, "projects");
    mkdirSync(path.join(root, "-a"), { recursive: true });
    writeFileSync(path.join(root, "-a", "empty.jsonl"), line({ type: "ai-title", aiTitle: "Empty" }));
    session(root, "-a", "ok", { ts: "2026-11-22T10:00:00Z" });
    expect(listSessions({ ...base, roots: [root] }).map((s) => s.sessionId)).toEqual(["ok"]);
  });

  it("flags a missing folder", () => {
    const root = path.join(tmp, "projects");
    session(root, "-a", "s1", { ts: "2026-11-20T10:00:00Z", cwd: path.join(tmp, "gone") });
    expect(listSessions({ ...base, roots: [root] })[0]?.cwdExists).toBe(false);
  });

  it("keeps only the newest copy of a session id written into several worktree folders", () => {
    const root = path.join(tmp, "projects");
    const repo = path.join(tmp, "repo");
    const wt = path.join(repo, ".claude", "worktrees", "feature-x");
    session(root, projectDirName(repo), "s1", { ts: "2026-11-20T10:00:00Z", cwd: repo });
    const newest = session(root, projectDirName(wt), "s1", { ts: "2026-11-22T10:00:00Z", cwd: wt });
    session(root, "-other-worktree", "s1", { ts: "2026-11-21T10:00:00Z", cwd: wt });
    const out = listSessions({ ...base, roots: [root] });
    expect(out).toHaveLength(1);
    expect(out[0]?.file).toBe(newest);
    expect(out[0]?.lastCwd).toBe(wt);
  });

  it.each([
    ["older", "2026-11-26T01:00:00Z", "2026-12-02T21:00:00Z"],
    ["equal", "2026-12-02T21:00:00Z", "2026-12-02T21:00:00Z"],
  ])("prefers the copy outside a subagent worktree when it is %s", (_name, repoTs, agentTs) => {
    const root = path.join(tmp, "projects");
    const repo = path.join(tmp, "repo");
    const agent = path.join(repo, ".claude", "worktrees", "agent-abc");
    session(root, projectDirName(agent), "s1", { ts: agentTs, cwd: agent });
    session(root, projectDirName(repo), "s1", { ts: repoTs, cwd: repo });
    const out = listSessions({ ...base, roots: [root] });
    expect(out).toHaveLength(1);
    expect(out[0]?.lastCwd).toBe(repo);
    expect(inWorktree(out[0]!)).toBe(false);
  });

  it("lets a recorded launch win over the owner", () => {
    const root = path.join(tmp, "projects");
    session(root, "-a", "s1", { owner: "uuid-bravo", ts: "2026-11-20T10:00:00Z" });
    const launches = new Map([["s1", { account: "personal", at: "2026-11-21T00:00:00Z" }]]);
    expect(listSessions({ ...base, roots: [root], launches })[0]?.account).toBe("personal");
  });
});

describe("folder", () => {
  it.each([
    ["a subagent worktree", path.join("repo", ".claude", "worktrees", "agent-abc")],
    ["a subfolder", path.join("repo", "sub")],
  ])("is the transcript's folder when the last cd went into %s", (_name, rel) => {
    const root = path.join(tmp, "projects");
    const repo = path.join(tmp, "repo");
    const moved = path.join(tmp, rel);
    const file = session(root, projectDirName(repo), "s1", { ts: "2026-12-03T10:00:00Z", cwd: repo });
    appendFileSync(file, `\n${line({ type: "system", timestamp: "2026-12-03T11:00:00Z", cwd: moved })}`);
    const out = listSessions({ ...base, roots: [root] });
    expect(out[0]?.folder).toBe(repo);
    expect(out[0]?.lastCwd).toBe(moved);
    expect(inWorktree(out[0]!)).toBe(false);
  });
});

describe("inWorktree", () => {
  it("matches folders under .claude/worktrees only", () => {
    expect(inWorktree({ folder: "/r/app/.claude/worktrees/agent-1" })).toBe(true);
    expect(inWorktree({ folder: "/r/app/.claude/worktrees/feature-x" })).toBe(false);
    expect(inWorktree({ folder: "/r/app" })).toBe(false);
    expect(inWorktree({ folder: undefined })).toBe(false);
  });
});

describe("launch log", () => {
  it("appends, last line per session wins, broken lines are ignored", () => {
    const file = path.join(tmp, "state", "launches.jsonl");
    recordLaunch(file, { sessionId: "s1", account: "a", at: "t1" });
    writeFileSync(file, "garbage\n", { flag: "a" });
    recordLaunch(file, { sessionId: "s1", account: "b", at: "t2" });
    recordLaunch(file, { sessionId: "s2", account: "c", at: "t3" });
    const m = readLaunches(file);
    expect(m.get("s1")).toEqual({ account: "b", at: "t2" });
    expect(m.get("s2")).toEqual({ account: "c", at: "t3" });
  });

  it("returns an empty map when the file is missing", () => {
    expect(readLaunches(path.join(tmp, "nope")).size).toBe(0);
  });
});

describe("deviceLabel", () => {
  it("says local for this Mac and the name for another one", () => {
    expect(deviceLabel("mac-a", "mac-a", "mac-a")).toBe("local");
    expect(deviceLabel("mac-b", "mac-b", "mac-a")).toBe("mac-b");
  });

  it("shows origin→last only when they differ", () => {
    expect(deviceLabel("mac-b", "mac-a", "mac-a")).toBe("mac-b→local");
    expect(deviceLabel("mac-a", "mac-b", "mac-a")).toBe("local→mac-b");
  });

  it("shows ? for unknown, and keeps a known writer next to an unknown origin", () => {
    expect(deviceLabel(null, null, "mac-a")).toBe("?");
    expect(deviceLabel(undefined, undefined, "mac-a")).toBe("?");
    expect(deviceLabel(null, "mac-b", "mac-a")).toBe("?→mac-b");
    expect(deviceLabel("mac-b", null, "mac-a")).toBe("mac-b");
  });
});

describe("listSessions summary cache", () => {
  const withTitle = (id: string, title: string): string =>
    [
      line({ type: "user", timestamp: "2026-11-20T10:00:00Z", cwd: tmp, message: { content: `hello ${id}` } }),
      line({ aiTitle: title }),
    ].join("\n");

  it("reuses a summary while size and mtime match, and rereads when the size changes", () => {
    const root = path.join(tmp, "projects");
    const file = session(root, "-a", "s1", { ts: "2026-11-20T10:00:00Z" });
    writeFileSync(file, withTitle("s1", "AAAA"));
    const cache: SummaryCache = new Map();
    expect(listSessions({ ...base, roots: [root], cache })[0]?.title).toBe("AAAA");

    // Whole-second mtime, so restoring it is exact.
    const fixed = new Date("2026-11-20T10:00:00Z");
    utimesSync(file, fixed, fixed);
    listSessions({ ...base, roots: [root], cache });
    writeFileSync(file, withTitle("s1", "BBBB"));
    utimesSync(file, fixed, fixed);
    expect(listSessions({ ...base, roots: [root], cache })[0]?.title).toBe("AAAA");

    writeFileSync(file, withTitle("s1", "CCCCCC"));
    utimesSync(file, fixed, fixed);
    expect(listSessions({ ...base, roots: [root], cache })[0]?.title).toBe("CCCCCC");
  });

  it("does not let the home-file remap change the cached summary", () => {
    const root = path.join(tmp, "projects");
    const real = session(root, "-old", "s1", { ts: "2026-11-20T10:00:00Z" });
    mkdirSync(path.join(root, "-new"));
    symlinkSync(real, path.join(root, "-new", "s1.jsonl"));
    const cache: SummaryCache = new Map();
    listSessions({ ...base, roots: [root], cache });
    expect(cache.get(real)?.summary.file).toBe(real);
  });

  it("drops a deleted file from the cache", () => {
    const root = path.join(tmp, "projects");
    const keep = session(root, "-a", "s1", { ts: "2026-11-20T10:00:00Z" });
    const gone = session(root, "-b", "s2", { ts: "2026-11-21T10:00:00Z" });
    const cache: SummaryCache = new Map();
    listSessions({ ...base, roots: [root], cache });
    expect([...cache.keys()].sort()).toEqual([keep, gone].sort());
    rmSync(gone);
    listSessions({ ...base, roots: [root], cache });
    expect([...cache.keys()]).toEqual([keep]);
  });
});
