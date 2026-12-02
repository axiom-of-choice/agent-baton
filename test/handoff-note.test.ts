import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { captureGit, lastExchange, renderNote, writeNote, type GitState } from "../src/handoff/note.js";
import { projectDirName } from "../src/handoff/transcripts.js";

const NOW = new Date("2026-12-02T10:20:30.000Z");
const FAKE_KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE";

const user = (content: unknown, extra: object = {}): string =>
  JSON.stringify({ type: "user", message: { role: "user", content }, ...extra });
const assistant = (text: string): string =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

describe("captureGit", () => {
  const fake = (answers: Record<string, string | null>) => (args: string[]) => answers[args.join(" ")] ?? null;

  it("reports a non-repository", () => {
    expect(captureGit(fake({}))).toEqual({ isRepo: false });
  });

  it("collects status, stat, commits and branch", () => {
    const git = captureGit(
      fake({
        "rev-parse --is-inside-work-tree": "true",
        "branch --show-current": "feat/x",
        "status --short": " M a.ts",
        "diff --stat HEAD": " a.ts | 2 +-",
        "log --oneline -8": "abc1234 first",
        "diff HEAD": "diff --git a/a.ts b/a.ts\n+one\n",
      }),
    );
    expect(git).toEqual({
      isRepo: true,
      branch: "feat/x",
      status: " M a.ts",
      diffStat: " a.ts | 2 +-",
      recentCommits: "abc1234 first",
      diff: "diff --git a/a.ts b/a.ts\n+one\n",
    });
  });

  it("falls back to the short commit on a detached HEAD", () => {
    const git = captureGit(
      fake({ "rev-parse --is-inside-work-tree": "true", "branch --show-current": "", "rev-parse --short HEAD": "abc1234" }),
    );
    expect(git).toMatchObject({ isRepo: true, branch: "abc1234" });
  });

  it("cuts each file of the diff to the limit and says so", () => {
    const big = `diff --git a/big.ts b/big.ts\n${"+x\n".repeat(100)}`;
    const small = "diff --git a/small.ts b/small.ts\n+y\n";
    const git = captureGit(fake({ "rev-parse --is-inside-work-tree": "true", "diff HEAD": big + small }), 50);
    if (!git.isRepo) throw new Error("expected a repo");
    expect(git.diff).toContain("diff --git a/small.ts b/small.ts\n+y\n");
    expect(git.diff).toContain("... [truncated, run git diff HEAD]");
    expect(git.diff).not.toContain("+x\n".repeat(30));
  });
});

describe("lastExchange", () => {
  it("takes the last user text and last assistant text, skipping tool results and meta messages", () => {
    const lines = [
      user("first task"),
      assistant("first answer"),
      user("fix the login bug"),
      assistant("looking at it"),
      user([{ type: "tool_result", tool_use_id: "t1", content: "output" }]),
      user("caveat: injected", { isMeta: true }),
      "not json",
      assistant("login bug fixed in auth.ts"),
    ];
    expect(lastExchange(lines)).toEqual({ task: "fix the login bug", lastAssistant: "login bug fixed in auth.ts" });
  });

  it("returns nothing for an empty transcript", () => {
    expect(lastExchange([])).toEqual({});
  });
});

describe("renderNote", () => {
  const git: GitState = {
    isRepo: true,
    branch: "feat/x",
    status: " M a.ts",
    diffStat: " a.ts | 2 +-",
    recentCommits: "abc1234 first",
    diff: "diff --git a/a.ts b/a.ts\n+one\n",
  };
  const base = {
    lane: "acme",
    account: "subscription acme-main",
    fromAgent: "claude" as const,
    reason: "limit" as const,
    time: NOW,
    folder: "/work/acme",
    task: "fix the login bug\nand add a test",
    lastAssistant: "login bug fixed",
    git,
  };
  const titles = (md: string): string[] => md.split("\n").filter((l) => l.startsWith("#"));

  it("writes the sections in order, with the agent note", () => {
    const md = renderNote({ ...base, agentNote: "remember the flaky test" });
    expect(titles(md)).toEqual([
      "# Handoff: fix the login bug",
      "## Metadata",
      "## Note from the agent",
      "## Task",
      "## Last assistant message",
      "## Git",
      "### Status",
      "### Diff stat",
      "### Recent commits",
      "### Uncommitted diff",
      "## Instructions for the next agent",
    ]);
    expect(md).toContain("- lane: acme");
    expect(md).toContain("- reason: limit");
    expect(md).toContain("- folder: /work/acme");
    expect(md).toContain("## Git\n\nBranch: feat/x\n\n### Status");
    expect(md).toContain("remember the flaky test");
    expect(md).toContain("fix the login bug\nand add a test");
  });

  it("leaves out the agent note section when there is none", () => {
    expect(titles(renderNote(base))).not.toContain("## Note from the agent");
  });

  it("cuts the title to 80 characters", () => {
    const md = renderNote({ ...base, task: "x".repeat(200) });
    expect(md.split("\n")[0]).toBe(`# Handoff: ${"x".repeat(80)}`);
  });

  it("says so when there is no repository or no transcript", () => {
    const md = renderNote({ ...base, task: undefined, lastAssistant: undefined, git: { isRepo: false } });
    expect(md).toContain("not a git repository");
    expect(md).toMatch(/## Task\n\nnot found/);
    expect(titles(md)).not.toContain("### Status");
  });

  it("uses a longer fence when the diff contains one", () => {
    const md = renderNote({ ...base, git: { ...git, diff: "```\ninner\n```" } });
    expect(md).toContain("````\n```\ninner\n```\n````");
  });
});

describe("writeNote", () => {
  let state: string;
  beforeEach(() => {
    state = realpathSync(mkdtempSync(join(tmpdir(), "laneswap-note-")));
  });
  afterEach(() => rmSync(state, { recursive: true, force: true }));

  it("writes a timestamped file and HANDOFF-latest.md with owner-only permissions", () => {
    const r = writeNote(state, "acme", "# hello\n", NOW);
    expect(r.path).toBe(join(state, "handoffs", "acme", "HANDOFF-20261202-102030.md"));
    expect(r.latest).toBe(join(state, "handoffs", "acme", "HANDOFF-latest.md"));
    expect(readFileSync(r.path, "utf8")).toBe("# hello\n");
    expect(readFileSync(r.latest, "utf8")).toBe("# hello\n");
    expect(statSync(r.path).mode & 0o777).toBe(0o600);
    expect(statSync(r.latest).mode & 0o777).toBe(0o600);
    expect(statSync(join(state, "handoffs", "acme")).mode & 0o777).toBe(0o700);
  });

  it("redacts secrets before writing and reports how many", () => {
    const r = writeNote(state, "acme", `key ${FAKE_KEY}\nDB_PASSWORD=hunter2\n`, NOW);
    const text = readFileSync(r.path, "utf8");
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain("hunter2");
    expect(r.redacted).toBe(2);
  });
});

describe("laneswap handoff", () => {
  let root: string;
  let proj: string;
  let cfgA: string;
  let cfgB: string;
  let state: string;
  let logs: string[];
  let errs: string[];
  let savedExitCode: typeof process.exitCode;

  const handoff = (cwd: string, ...extra: string[]) =>
    buildProgram({
      cwd,
      home: root,
      env: { LANESWAP_CONFIG: join(root, "config.yaml") },
      stdin: async () => "",
    }).parseAsync(["node", "laneswap", "handoff", ...extra]);

  const transcript = (cfg: string, name: string, lines: string[], mtimeSec: number): void => {
    const dir = join(cfg, "projects", projectDirName(proj));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, lines.join("\n") + "\n");
    utimesSync(file, mtimeSec, mtimeSec);
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "laneswap-handoff-")));
    proj = join(root, "proj");
    cfgA = join(root, "cfgA");
    cfgB = join(root, "cfgB");
    state = join(root, "state");
    mkdirSync(proj);
    mkdirSync(state);
    writeFileSync(join(root, "config.yaml"), `source: ${root}\nlanesDir: lanes\nstateDir: ${state}\n`);
    writeFileSync(
      join(state, "lanes.json"),
      JSON.stringify([
        {
          lane: "acme",
          dirs: [proj],
          accounts: [
            { kind: "profile", configDir: cfgA },
            { kind: "profile", configDir: cfgB },
          ],
          agents: ["claude"],
        },
      ]),
    );
    logs = [];
    errs = [];
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => errs.push(a.join(" ")));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = savedExitCode;
    rmSync(root, { recursive: true, force: true });
  });

  it("writes the note from the newest transcript across the lane's accounts", async () => {
    transcript(cfgA, "old.jsonl", [user("old task"), assistant("old answer")], 1_000);
    transcript(cfgB, "new.jsonl", [user("port the parser"), assistant(`done, key was ${FAKE_KEY}`)], 2_000);

    await handoff(proj, "--reason", "limit");

    expect(errs).toEqual([]);
    expect(logs[0]).toMatch(/^\[written\] .*handoffs\/acme\/HANDOFF-\d{8}-\d{6}\.md$/);
    expect(logs[1]).toBe("[redacted] 1");
    const note = readFileSync(join(state, "handoffs", "acme", "HANDOFF-latest.md"), "utf8");
    expect(note).toContain("# Handoff: port the parser");
    expect(note).toContain("- reason: limit");
    expect(note).toContain(`- account: profile ${cfgB}`);
    expect(note).not.toContain("old task");
    expect(note).not.toContain(FAKE_KEY);
    expect(note).toContain("not a git repository");
  });

  it("includes the --note file", async () => {
    transcript(cfgA, "s.jsonl", [user("task"), assistant("ok")], 1_000);
    writeFileSync(join(root, "mine.md"), "mind the flaky test\n");

    await handoff(proj, "--note", join(root, "mine.md"));

    const note = readFileSync(join(state, "handoffs", "acme", "HANDOFF-latest.md"), "utf8");
    expect(note).toContain("## Note from the agent");
    expect(note).toContain("mind the flaky test");
    expect(note).toContain("- reason: manual");
  });

  it("writes the note even without a transcript", async () => {
    await handoff(proj);

    const note = readFileSync(join(state, "handoffs", "acme", "HANDOFF-latest.md"), "utf8");
    expect(note).toMatch(/## Task\n\nnot found/);
    expect(process.exitCode).toBe(0);
  });

  it("exits 1 when no lane owns the folder", async () => {
    await handoff(root);

    expect(errs).toEqual([`no lane for ${root}`]);
    expect(process.exitCode).toBe(1);
  });

  it("keeps `handoff show` working", async () => {
    await handoff(root, "show");

    expect(errs).toEqual([`no stopped sessions for ${root}`]);
  });
});
