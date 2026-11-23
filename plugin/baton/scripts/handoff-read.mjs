#!/usr/bin/env node
// SessionStart hook: prints the pending handoff note for this folder (stdout becomes
// session context) and marks it consumed so it is shown once.
// Always exits 0 so a failing hook never breaks the session.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pickNote, renderNote, stateDir } from "./lib.mjs";

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

async function main() {
  const payload = JSON.parse(await readStdin());
  const dir = join(stateDir(process.env, homedir()), "handoff");
  if (!existsSync(dir)) return;

  const entries = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    try {
      const note = JSON.parse(readFileSync(file, "utf8"));
      if (note && typeof note === "object") entries.push({ file, note });
    } catch (err) {
      process.stderr.write(`baton handoff-read: skipping ${file}: ${err.message}\n`);
    }
  }

  const picked = pickNote(
    entries.map((entry) => entry.note),
    payload.cwd,
    Date.now(),
  );
  if (!picked) return;

  const { file } = entries.find((entry) => entry.note === picked);
  process.stdout.write(`${renderNote(picked)}\n`);
  writeJsonAtomic(file, { ...picked, consumed: true });
}

try {
  await main();
} catch (err) {
  process.stderr.write(
    `baton handoff-read: ${err instanceof Error ? err.message : String(err)}\n`,
  );
}
