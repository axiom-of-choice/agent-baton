import fs from "node:fs";
import path from "node:path";
import { identityDirectories } from "../handoff/hooks.js";
import { projectDirName } from "../handoff/transcripts.js";
import { resolveClient } from "../launch/resolve.js";
import { canonicalPath } from "../paths.js";
import type { Runner } from "../shim/runner.js";
import { loadClients } from "./clients.js";

export type ImportRequest = {
  cwd: string;
  home: string;
  configPath: string;
  from: string;
  client?: string;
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

export async function importSessions(req: ImportRequest): Promise<ImportResult> {
  const loaded = loadClients(req.configPath, req.home);
  if (!loaded.ok) return fail(`baton import-sessions: ${loaded.kind}: ${loaded.detail}`);
  const { config, clients } = loaded;

  const client = req.client
    ? clients.find((c) => c.client === req.client)
    : resolveClient(canonicalPath(req.cwd), clients.map((c) => ({ ...c, dirs: c.dirs.map(canonicalPath) })));
  if (!client) {
    return fail(req.client ? `baton import-sessions: unknown client ${req.client}` : `baton import-sessions: no client owns ${req.cwd}`);
  }

  let dest: string | undefined;
  const first = client.accounts[0];
  if (first?.kind === "subscription") {
    try {
      dest = (await identityDirectories(req, config.agentShimBin)).get(first.identity);
    } catch (err) {
      return fail(`baton import-sessions: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (dest) dest = path.join(dest, "projects");
  } else {
    const profile = client.accounts.find((a) => a.kind === "profile");
    if (profile?.kind === "profile") dest = path.join(profile.configDir, "projects");
  }
  if (!dest) return fail(`baton import-sessions: no destination account for client ${client.client}`);

  const srcProjects = path.join(req.from, "projects");
  let folders: string[];
  try {
    folders = fs.readdirSync(srcProjects).sort();
  } catch {
    return fail(`baton import-sessions: cannot read ${srcProjects}`);
  }

  const dirs = [...new Set(client.dirs.map(canonicalPath))];
  const slugs = [...new Set(client.dirs.flatMap((d) => [d, canonicalPath(d)]).map(projectDirName))];
  const counts = { copied: 0, same: 0, conflict: 0, skipped: 0 };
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
    // A folder named exactly after a client dir is that dir, so it needs no session to confirm it.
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
        if (fs.readFileSync(src).equals(fs.readFileSync(target))) {
          counts.same++;
          lines.push(`[same] ${label}`);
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
      lines.push(`[copied] ${label}`);
    }
    const memoryPath = exactDir ?? projectCwd;
    if (memoryPath && hasFiles(path.join(srcDir, "memory"))) {
      memory.push(`[memory] run: claude-share-memory ${memoryPath}`);
    }
  }

  const verb = req.dryRun ? "would copy" : "copied";
  lines.push(
    `${verb} ${counts.copied}, same ${counts.same}, conflict ${counts.conflict}, skipped ${counts.skipped} (client ${client.client}, to ${dest})`,
  );
  lines.push(...memory);
  return { lines, exitCode: 0 };
}
