import type { Merged } from "../sessions/engine.js";
import type { StoppedSession } from "./transcripts.js";

// Empty string when there is nothing to say. No trailing newline; the caller adds it.
export function renderStopped(s: StoppedSession[]): string {
  if (s.length === 0) return "";
  const lines = [`laneswap handoff: ${s.length} earlier session(s) in this folder stopped on a usage limit.`];
  for (const x of s) {
    lines.push(`- ${x.at} on ${x.configDir}: ${x.lastMessage}`);
    lines.push(`  transcript: ${x.transcriptPath}`);
  }
  lines.push("Read a transcript if you need its context before continuing.");
  return lines.join("\n");
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

// One line, no trailing newline. `at` is shown in local time.
export function renderMerged(m: Merged, sessionId: string): string {
  const d = new Date(m.at);
  const when = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return `laneswap: this session was merged on ${when} because it diverged between Macs (${m.device} merged it). It has ${m.branches} branches and Claude continues the most recent one. To continue another: laneswap sessions switch ${sessionId}`;
}
