import { describe, expect, it } from "vitest";
import { groupByFolder, groupHeader } from "../src/sessions/group.js";
import type { Listed } from "../src/sessions/list.js";

function s(id: string, lastCwd: string | undefined, lastTimestamp: string, cwdExists = true): Listed {
  return {
    sessionId: id,
    file: `/t/${id}.jsonl`,
    cwds: lastCwd === undefined ? [] : [lastCwd],
    lastCwd,
    folder: lastCwd,
    title: undefined,
    firstUserText: undefined,
    lastTimestamp,
    owner: undefined,
    stopped: null,
    account: "a",
    cwdExists,
  };
}

const ids = (list: Listed[]): string[] => list.map((l) => l.sessionId);

describe("groupByFolder", () => {
  it("puts the current folder first even when its sessions are older", () => {
    const groups = groupByFolder([s("new", "/w/b", "2026-01-03T00:00:00Z"), s("old", "/w/a", "2026-01-01T00:00:00Z")], "/w/a");
    expect(groups.map((g) => g.folder)).toEqual(["/w/a", "/w/b"]);
    expect(groups.map((g) => g.current)).toEqual([true, false]);
  });

  it("orders the other groups by their newest session, newest first", () => {
    const groups = groupByFolder(
      [s("1", "/w/x", "2026-01-01T00:00:00Z"), s("2", "/w/y", "2026-01-05T00:00:00Z"), s("3", "/w/z", "2026-01-03T00:00:00Z"), s("4", "/w/x", "2026-01-04T00:00:00Z")],
      "/elsewhere",
    );
    expect(groups.map((g) => g.folder)).toEqual(["/w/y", "/w/x", "/w/z"]);
  });

  it("keeps the input order inside a group", () => {
    const groups = groupByFolder([s("1", "/w/a", "2026-01-05T00:00:00Z"), s("2", "/w/b", "2026-01-04T00:00:00Z"), s("3", "/w/a", "2026-01-01T00:00:00Z")], undefined);
    expect(ids(groups[0]!.sessions)).toEqual(["1", "3"]);
  });

  it("puts sessions with no folder last, even when they are the newest", () => {
    const list = [s("none", undefined, "2026-01-09T00:00:00Z"), s("a", "/w/a", "2026-01-01T00:00:00Z")];
    expect(groupByFolder(list, "/w/a").map((g) => g.folder)).toEqual(["/w/a", undefined]);
    expect(groupByFolder(list, undefined).map((g) => g.folder)).toEqual(["/w/a", undefined]);
  });

  it("counts a subfolder of here as current, and a sibling with the same prefix as not", () => {
    const groups = groupByFolder([s("1", "/w/app2", "2026-01-02T00:00:00Z"), s("2", "/w/app/src", "2026-01-01T00:00:00Z")], "/w/app");
    expect(groups.map((g) => [g.folder, g.current])).toEqual([["/w/app/src", true], ["/w/app2", false]]);
  });

  it("puts the exact here group before subfolder groups, even when a subfolder is newer", () => {
    const groups = groupByFolder([s("1", "/w/app/src", "2026-01-09T00:00:00Z"), s("2", "/w/app", "2026-01-01T00:00:00Z"), s("3", "/w/other", "2026-01-10T00:00:00Z")], "/w/app");
    expect(groups.map((g) => g.folder)).toEqual(["/w/app", "/w/app/src", "/w/other"]);
  });

  it("orders several subfolder groups by newest session", () => {
    const groups = groupByFolder(
      [s("1", "/w/app/a", "2026-01-01T00:00:00Z"), s("2", "/w/app/b", "2026-01-05T00:00:00Z"), s("3", "/w/app/c", "2026-01-03T00:00:00Z")],
      "/w/app",
    );
    expect(groups.map((g) => g.folder)).toEqual(["/w/app/b", "/w/app/c", "/w/app/a"]);
  });

  it("returns no groups for an empty list", () => {
    expect(groupByFolder([], "/w")).toEqual([]);
  });
});

describe("groupHeader", () => {
  const group = (folder: string | undefined, current: boolean, cwdExists = true) => ({ folder, current, sessions: [s("1", folder, "2026-01-01T00:00:00Z", cwdExists)] });

  it("shows the folder with ~ for home", () => {
    expect(groupHeader(group("/h/proj", false), "/h")).toBe("── ~/proj ──");
  });

  it("marks a moved folder and the current one", () => {
    expect(groupHeader(group("/h/gone", false, false), "/h")).toBe("── ~/gone (moved) ──");
    expect(groupHeader(group("/h/proj", true), "/h")).toBe("── ~/proj (current) ──");
    expect(groupHeader(group("/h/gone", true, false), "/h")).toBe("── ~/gone (moved) (current) ──");
  });

  it("tags a worktree folder, before (moved) and (current)", () => {
    const wt = "/h/proj/.claude/worktrees/agent-1";
    expect(groupHeader(group(wt, true), "/h")).toBe("── ~/proj/.claude/worktrees/agent-1 (worktree) (current) ──");
    expect(groupHeader(group(wt, true, false), "/h")).toBe("── ~/proj/.claude/worktrees/agent-1 (worktree) (moved) (current) ──");
    expect(groupHeader(group(wt, false), "/h")).toBe("── ~/proj/.claude/worktrees/agent-1 (worktree) ──");
  });

  it("does not tag a plain folder", () => {
    expect(groupHeader(group("/h/proj/worktrees/x", false), "/h")).toBe("── ~/proj/worktrees/x ──");
  });

  it("shows ? when there is no folder", () => {
    expect(groupHeader(group(undefined, false), "/h")).toBe("── ? ──");
  });
});
