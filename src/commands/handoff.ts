import fs from "node:fs";
import path from "node:path";
import {
  type HandoffNote,
  pickNote,
  renderNote,
} from "../../plugin/baton/scripts/lib.mjs";

// Notes are written by plugin/baton/scripts/handoff-write.mjs, one JSON file per session.
export function readNotes(stateRoot: string): HandoffNote[] {
  const dir = path.join(stateRoot, "handoff");
  if (!fs.existsSync(dir)) return [];
  const notes: HandoffNote[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const note = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (note && typeof note === "object") notes.push(note as HandoffNote);
    } catch {
      // Unreadable note: skipped, as handoff-read.mjs does.
    }
  }
  return notes;
}

export function listLines(notes: HandoffNote[]): string[] {
  return [...notes]
    .sort((a, b) => b.at.localeCompare(a.at))
    .map((n) => `${n.at}  ${n.cwd}  ${n.identity ?? n.configDir ?? "unknown"}  ${n.consumed === true ? "consumed" : "pending"}`);
}

export function showNote(
  notes: HandoffNote[],
  cwd: string,
  nowMs: number,
): { lines: string[]; exitCode: number } {
  const note = pickNote(notes, cwd, nowMs);
  if (!note) return { lines: [`no pending handoff for ${cwd}`], exitCode: 1 };
  return { lines: [renderNote(note)], exitCode: 0 };
}
