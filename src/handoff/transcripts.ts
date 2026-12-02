import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type StoppedSession = {
  sessionId: string;
  transcriptPath: string;
  configDir: string;
  at: string;
  lastMessage: string;
};

export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

export function entryText(entry: any): string {
  const content = entry?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("");
}

export function stoppedSession(lines: string[]): { at: string; lastMessage: string } | null {
  let last: any = null;
  for (const line of lines) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry && entry.type === "assistant") last = entry;
  }
  if (!last || last.isApiErrorMessage !== true || last.error !== "rate_limit") return null;
  return { at: String(last.timestamp ?? ""), lastMessage: entryText(last) };
}

export function findStoppedSessions(o: {
  cwd: string;
  configDirs: string[];
  nowMs: number;
  maxAgeMs?: number;
  excludeSessionId?: string;
}): StoppedSession[] {
  const minMs = o.nowMs - (o.maxAgeMs ?? 6 * 3600 * 1000);
  const bySession = new Map<string, StoppedSession>();
  for (const configDir of o.configDirs) {
    const dir = join(configDir, "projects", projectDirName(o.cwd));
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const sessionId = name.slice(0, -".jsonl".length);
      if (sessionId === o.excludeSessionId) continue;
      const transcriptPath = join(dir, name);
      let found: { at: string; lastMessage: string } | null;
      try {
        if (statSync(transcriptPath).mtimeMs < minMs) continue;
        found = stoppedSession(readFileSync(transcriptPath, "utf8").split("\n"));
      } catch {
        continue;
      }
      if (!found) continue;
      const atMs = Date.parse(found.at);
      if (!(atMs >= minMs)) continue;
      const prev = bySession.get(sessionId);
      if (prev && Date.parse(prev.at) >= atMs) continue;
      bySession.set(sessionId, { sessionId, transcriptPath, configDir, ...found });
    }
  }
  return [...bySession.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
