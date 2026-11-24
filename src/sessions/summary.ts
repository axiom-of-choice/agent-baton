import path from "node:path";
import { stoppedSession } from "../handoff/transcripts.js";

export type SessionSummary = {
  sessionId: string;
  file: string;
  cwds: string[];
  lastCwd: string | undefined;
  title: string | undefined;
  firstUserText: string | undefined;
  lastTimestamp: string | undefined;
  // accountUuid of the first session-owner: the account that created the session, not the last one to run it.
  owner: string | undefined;
  stopped: { at: string; lastMessage: string } | null;
};

function userText(entry: any): string {
  const content = entry?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("");
}

export function summarize(file: string, text: string): SessionSummary {
  const lines = text.split("\n");
  const cwds: string[] = [];
  let title: string | undefined;
  let firstUserText: string | undefined;
  let lastTimestamp: string | undefined;
  let lastMs = -Infinity;
  let owner: string | undefined;
  let lastCwd: string | undefined;

  for (const line of lines) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e !== "object") continue;
    if (typeof e.cwd === "string" && e.cwd !== "") {
      if (!cwds.includes(e.cwd)) cwds.push(e.cwd);
      lastCwd = e.cwd;
    }
    if (typeof e.aiTitle === "string" && e.aiTitle !== "") title = e.aiTitle;
    if (e.type === "session-owner" && owner === undefined && typeof e.accountUuid === "string") owner = e.accountUuid;
    if (typeof e.timestamp === "string") {
      const ms = Date.parse(e.timestamp);
      if (ms > lastMs) {
        lastMs = ms;
        lastTimestamp = e.timestamp;
      }
    }
    if (firstUserText === undefined && e.type === "user" && e.isMeta !== true) {
      const t = userText(e).trim();
      // Raw markup (<command-message>, <task-notification>, <local-command-...>) is not something the user typed.
      if (t !== "" && !t.startsWith("<")) firstUserText = t.slice(0, 80);
    }
  }

  return {
    sessionId: path.basename(file, ".jsonl"),
    file,
    cwds,
    lastCwd,
    title,
    firstUserText,
    lastTimestamp,
    owner,
    stopped: stoppedSession(lines),
  };
}
