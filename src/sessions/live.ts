import fs from "node:fs";
import path from "node:path";

// job is set for a background session (kind "bg"); `claude stop` and `claude attach` take it.
export type LiveSession = { pid: number; cwd?: string; job?: string };

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Claude writes <configDir>/sessions/<pid>.json for each running process; files of dead pids stay behind.
// Identity dirs symlink to the same folder, so folders are deduped by realpath.
export function liveSessions(dirs: string[], isAlive: (pid: number) => boolean = pidAlive): Map<string, LiveSession> {
  const out = new Map<string, LiveSession>();
  const seen = new Set<string>();
  for (const d of dirs) {
    const folder = path.join(d, "sessions");
    let real: string;
    let names: string[];
    try {
      real = fs.realpathSync(folder);
      names = fs.readdirSync(real);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    for (const n of names) {
      if (!n.endsWith(".json")) continue;
      try {
        const e = JSON.parse(fs.readFileSync(path.join(real, n), "utf8"));
        if (!Number.isInteger(e?.pid) || typeof e.sessionId !== "string" || e.sessionId === "") continue;
        if (!isAlive(e.pid)) continue;
        out.set(e.sessionId, {
          pid: e.pid,
          ...(typeof e.cwd === "string" ? { cwd: e.cwd } : {}),
          ...(e.kind === "bg" && typeof e.jobId === "string" && e.jobId !== "" ? { job: e.jobId } : {}),
        });
      } catch {
        // broken file
      }
    }
  }
  return out;
}
