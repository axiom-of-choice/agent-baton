import fs from "node:fs";
import path from "node:path";
import { identityDirectories } from "../handoff/hooks.js";
import { projectDirName } from "../handoff/transcripts.js";
import { resolveLane } from "../launch/resolve.js";
import { canonicalPath } from "../paths.js";
import type { Runner } from "../shim/runner.js";
import { loadLanes } from "./lanes.js";

export type ImportRequest = {
  cwd: string;
  home: string;
  configPath: string;
  from: string;
  lane?: string;
  dryRun: boolean;
  makeRunner: (bin: string) => Runner;
};

export type ImportResult = { lines: string[]; exitCode: number };

const fail = (line: string): ImportResult => ({ lines: [line], exitCode: 1 });

// First `cwd` field in a transcript, canonical. Some first lines have none.
function firstCwd(file: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  for (const line of text.split("\n")) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry?.cwd === "string" && entry.cwd !== "") return canonicalPath(entry.cwd);
  }
  return undefined;
}

const inside = (cwd: string, dir: string): boolean => cwd === dir || cwd.startsWith(dir.endsWith("/") ? dir : dir + "/");

const hasFiles = (dir: string): boolean => {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
};

// A session's `<id>/` folder (subagents, tool results) sits next to `<id>.jsonl`. Existing files stay.
function copySessionFolder(srcDir: string, destDir: string, jsonlName: string): void {
  const id = jsonlName.slice(0, -".jsonl".length);
  const from = path.join(srcDir, id);
  if (!fs.existsSync(from) || !fs.statSync(from).isDirectory()) return;
  fs.cpSync(from, path.join(destDir, id), { recursive: true, force: false, errorOnExist: false });
}

export async function importSessions(req: ImportRequest): Promise<ImportResult> {
  const loaded = loadLanes(req.configPath, req.home);
  if (!loaded.ok) return fail(`laneswap import-sessions: ${loaded.kind}: ${loaded.detail}`);
  const { config, lanes } = loaded;

  const lane = req.lane
    ? lanes.find((c) => c.lane === req.lane)
    : resolveLane(canonicalPath(req.cwd), lanes.map((c) => ({ ...c, dirs: c.dirs.map(canonicalPath) })));
  if (!lane) {
    return fail(req.lane ? `laneswap import-sessions: unknown lane ${req.lane}` : `laneswap import-sessions: no lane owns ${req.cwd}`);
  }

  let dest: string | undefined;
  const first = lane.accounts[0];
  if (first?.kind === "subscription") {
    try {
      dest = (await identityDirectories(req, config.agentShimBin)).get(first.identity);
    } catch (err) {
      return fail(`laneswap import-sessions: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (dest) dest = path.join(dest, "projects");
  } else {
    const profile = lane.accounts.find((a) => a.kind === "profile");
    if (profile?.kind === "profile") dest = path.join(profile.configDir, "projects");
  }
  if (!dest) return fail(`laneswap import-sessions: no destination account for lane ${lane.lane}`);

  const srcProjects = path.join(req.from, "projects");
  let folders: string[];
  try {
    folders = fs.readdirSync(srcProjects).sort();
  } catch {
    return fail(`laneswap import-sessions: cannot read ${srcProjects}`);
  }

  const dirs = [...new Set(lane.dirs.map(canonicalPath))];
  const slugs = [...new Set(lane.dirs.flatMap((d) => [d, canonicalPath(d)]).map(projectDirName))];
  const counts = { copied: 0, updated: 0, same: 0, conflict: 0, skipped: 0 };
  const lines: string[] = [];
  const memory: string[] = [];

  for (const folder of folders) {
    if (!slugs.some((s) => folder === s || folder.startsWith(s + "-"))) continue;
    const srcDir = path.join(srcProjects, folder);
    let names: string[];
    try {
      names = fs.readdirSync(srcDir).filter((n) => n.endsWith(".jsonl")).sort();
    } catch {
      continue;
    }
    // A folder named exactly after a lane dir is that dir, so it needs no session to confirm it.
    const exactDir = dirs.find((d) => projectDirName(d) === folder);
    let projectCwd: string | undefined;
    for (const name of names) {
      const src = path.join(srcDir, name);
      const cwd = firstCwd(src);
      if (!cwd || !dirs.some((d) => inside(cwd, d))) {
        counts.skipped++;
        continue;
      }
      projectCwd ??= cwd;
      const target = path.join(dest, folder, name);
      const label = `${folder}/${name}`;
      if (fs.existsSync(target)) {
        const srcBytes = fs.readFileSync(src);
        const targetBytes = fs.readFileSync(target);
        if (srcBytes.equals(targetBytes)) {
          counts.same++;
          lines.push(`[same] ${label}`);
          continue;
        }
        // A legacy transcript that kept growing: one file is the other plus more lines.
        if (srcBytes.subarray(0, targetBytes.length).equals(targetBytes)) {
          counts.updated++;
          if (req.dryRun) {
            lines.push(`[would update] ${label}`);
            continue;
          }
          fs.copyFileSync(src, target);
          copySessionFolder(srcDir, path.join(dest, folder), name);
          lines.push(`[updated] ${label}`);
        } else if (targetBytes.subarray(0, srcBytes.length).equals(srcBytes)) {
          counts.same++;
          lines.push(`[newer here] ${label}`);
        } else {
          counts.conflict++;
          lines.push(`[conflict] ${label}`);
        }
        continue;
      }
      counts.copied++;
      if (req.dryRun) {
        lines.push(`[would copy] ${label}`);
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(src, target, fs.constants.COPYFILE_EXCL);
      copySessionFolder(srcDir, path.join(dest, folder), name);
      lines.push(`[copied] ${label}`);
    }
    const memoryPath = exactDir ?? projectCwd;
    if (memoryPath && hasFiles(path.join(srcDir, "memory"))) {
      memory.push(`[memory] run: claude-share-memory ${memoryPath}`);
    }
  }

  const [copyVerb, updateVerb] = req.dryRun ? ["would copy", "would update"] : ["copied", "updated"];
  lines.push(
    `${copyVerb} ${counts.copied}, ${updateVerb} ${counts.updated}, same ${counts.same}, conflict ${counts.conflict}, skipped ${counts.skipped} (lane ${lane.lane}, to ${dest})`,
  );
  lines.push(...memory);
  return { lines, exitCode: 0 };
}
