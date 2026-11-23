#!/usr/bin/env node
// StopFailure hook: saves a handoff note when the session stops on a rate limit.
// Always exits 0 so a failing hook never breaks the session.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { noteFromStopFailure, stateDir } from "./lib.mjs";

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function main() {
  const payload = JSON.parse(await readStdin());
  if (payload.error !== "rate_limit") return;
  if (typeof payload.session_id !== "string" || payload.session_id === "") {
    throw new Error("payload has no session_id");
  }
  const note = noteFromStopFailure(payload, process.env, new Date().toISOString());
  const dir = join(stateDir(process.env, homedir()), "handoff");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${note.sessionId}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(note, null, 2)}\n`);
  renameSync(tmp, file);
}

try {
  await main();
} catch (err) {
  process.stderr.write(
    `baton handoff-write: ${err instanceof Error ? err.message : String(err)}\n`,
  );
}
