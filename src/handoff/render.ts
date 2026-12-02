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
