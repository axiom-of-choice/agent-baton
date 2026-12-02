import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "./redact.js";
import { entryText } from "./transcripts.js";

export type GitState =
  | { isRepo: false }
  | { isRepo: true; branch: string; status: string; diffStat: string; recentCommits: string; diff: string };

export type GitRun = (args: string[]) => string | null;

export type NoteInput = {
  lane: string;
  account: string;
  fromAgent: "claude";
  reason: "limit" | "manual";
  time: Date;
  folder: string;
  agentNote?: string;
  task?: string;
  lastAssistant?: string;
  git: GitState;
};

const TRUNCATED = "... [truncated, run git diff HEAD]";
const NOT_FOUND = "not found";

function truncateDiff(diff: string, maxChars: number): string {
  return diff
    .split(/^(?=diff --git )/m)
    .map((file) => (file.length > maxChars ? `${file.slice(0, maxChars)}\n${TRUNCATED}\n` : file))
    .join("");
}

export function captureGit(run: GitRun, maxDiffChars = 8000): GitState {
  if (run(["rev-parse", "--is-inside-work-tree"]) !== "true") return { isRepo: false };
  const text = (args: string[]): string => run(args) ?? "";
  return {
    isRepo: true,
    branch: text(["branch", "--show-current"]) || text(["rev-parse", "--short", "HEAD"]),
    status: text(["status", "--short"]),
    diffStat: text(["diff", "--stat", "HEAD"]),
    recentCommits: text(["log", "--oneline", "-8"]),
    diff: truncateDiff(text(["diff", "HEAD"]), maxDiffChars),
  };
}

export function lastExchange(lines: string[]): { task?: string; lastAssistant?: string } {
  const out: { task?: string; lastAssistant?: string } = {};
  for (const line of lines) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.isMeta === true) continue;
    // A user entry that only carries tool results has no text block and is skipped here.
    const text = entryText(entry);
    if (text === "") continue;
    if (entry.type === "user") out.task = text;
    else if (entry.type === "assistant") out.lastAssistant = text;
  }
  return out;
}

// Longer than any backtick run inside, so the content cannot close the block early.
function fenced(content: string): string {
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${content === "" ? "(none)" : content.replace(/\n$/, "")}\n${fence}`;
}

export function renderNote(o: NoteInput): string {
  const title = (o.task ?? "").split("\n")[0]!.slice(0, 80) || "(no task found)";
  const parts = [
    `# Handoff: ${title}`,
    [
      "## Metadata",
      "",
      `- lane: ${o.lane}`,
      `- account: ${o.account}`,
      `- from agent: ${o.fromAgent}`,
      `- reason: ${o.reason}`,
      `- time: ${o.time.toISOString()}`,
      `- folder: ${o.folder}`,
    ].join("\n"),
  ];
  if (o.agentNote) parts.push(`## Note from the agent\n\n${o.agentNote.trim()}`);
  parts.push(`## Task\n\n${o.task ?? NOT_FOUND}`, `## Last assistant message\n\n${o.lastAssistant ?? NOT_FOUND}`);
  if (o.git.isRepo) {
    parts.push(
      [
        "## Git",
        `Branch: ${o.git.branch}`,
        `### Status\n\n${fenced(o.git.status)}`,
        `### Diff stat\n\n${fenced(o.git.diffStat)}`,
        `### Recent commits\n\n${fenced(o.git.recentCommits)}`,
        `### Uncommitted diff\n\n${fenced(o.git.diff)}`,
      ].join("\n\n"),
    );
  } else {
    parts.push("## Git\n\nnot a git repository");
  }
  parts.push(
    "## Instructions for the next agent\n\nRead this whole note. Review the uncommitted diff. Say in one sentence what is left, then continue the work.",
  );
  return parts.join("\n\n") + "\n";
}

function stamp(now: Date): string {
  return now.toISOString().replace(/\.\d+Z$/, "").replace(/[-:]/g, "").replace("T", "-");
}

export function writeNote(
  stateDir: string,
  lane: string,
  markdown: string,
  now: Date,
): { path: string; latest: string; redacted: number } {
  const { text, count } = redactSecrets(markdown);
  const dir = join(stateDir, "handoffs", lane);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, `HANDOFF-${stamp(now)}.md`);
  const latest = join(dir, "HANDOFF-latest.md");
  for (const file of [path, latest]) {
    writeFileSync(file, text, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  return { path, latest, redacted: count };
}
