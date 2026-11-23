import fs from "node:fs";
import path from "node:path";
import { generateKey } from "../sessions/crypto.js";
import { deviceName } from "../device.js";
import { eligible, type Root, syncRoots } from "../sessions/engine.js";
import { readCredentials, s3Store, type Store } from "../sessions/store.js";
import { canonicalPath, resolvePath } from "../paths.js";
import { loadClients } from "./clients.js";
import { resolveConfigPath } from "./sync.js";

export type StoreOptions = {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
};

export type SessionsRequest = {
  sub: "init" | "sync" | "status";
  home: string;
  env: NodeJS.ProcessEnv;
  configPath?: string;
  dryRun?: boolean;
  quiet?: boolean;
  makeStore?: (o: StoreOptions) => Store;
  now?: () => Date;
};

export type SessionsResult = { lines: string[]; exitCode: number };

const fail = (line: string): SessionsResult => ({ lines: [line], exitCode: 1 });
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ~/.claude/projects plus each profile account's projects folder; deduped by realpath, existing only.
function collectRoots(home: string, clients: { accounts: { kind: string; configDir?: string }[] }[]): Root[] {
  const dirs = [path.join(home, ".claude")];
  for (const c of clients) {
    for (const a of c.accounts) if (a.kind === "profile" && a.configDir) dirs.push(a.configDir);
  }
  const seen = new Set<string>();
  const roots: Root[] = [];
  for (const d of dirs) {
    const projects = path.join(d, "projects");
    if (!fs.existsSync(projects)) continue;
    const dir = canonicalPath(projects);
    if (seen.has(dir)) continue;
    seen.add(dir);
    roots.push({ profile: path.basename(d), dir });
  }
  return roots;
}

function countLocal(dir: string, base = ""): number {
  let n = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(dir, base), { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const within = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) n += countLocal(dir, within);
    else if (e.isFile() && eligible(within)) n++;
  }
  return n;
}

function readKey(file: string): string {
  const mode = fs.statSync(file).mode & 0o777;
  if (mode !== 0o600) throw new Error(`${file} must have permissions 600, found ${mode.toString(8)}`);
  return fs.readFileSync(file, "utf8").trim();
}

export async function runSessions(req: SessionsRequest): Promise<SessionsResult> {
  const configPath = resolveConfigPath(req.configPath, req.env, req.home);
  const loaded = loadClients(configPath, req.home);
  if (!loaded.ok) return fail(`${loaded.kind}: ${loaded.path}: ${loaded.detail.split("\n")[0]}`);
  const { config, stateDir, clients } = loaded;
  const sessions = config.sessions;
  const mode = sessions?.mode ?? "bucket";
  const source = resolvePath(config.source, { home: req.home, source: req.home });
  const ctx = { home: req.home, source };
  const stateFile = path.join(stateDir, "sessions-state.json");

  if (req.sub === "sync" && mode === "syncthing") {
    return { lines: ["sessions mode is syncthing; nothing to do"], exitCode: 0 };
  }

  const bucket = sessions?.bucket;
  const roots = collectRoots(req.home, clients);

  if (req.sub === "status") {
    const lines = [`mode: ${mode}`];
    if (roots.length === 0) lines.push("roots: none");
    for (const r of roots) lines.push(`root: ${r.profile} ${r.dir} (${countLocal(r.dir)} local files)`);
    if (mode === "bucket") {
      let synced = 0;
      let last = "never";
      try {
        synced = Object.keys(JSON.parse(fs.readFileSync(stateFile, "utf8")) as object).length;
        last = fs.statSync(stateFile).mtime.toISOString();
      } catch {
        // no state yet
      }
      lines.push(`in manifest: ${synced}`, `last sync: ${last}`);
    }
    return { lines, exitCode: 0 };
  }

  if (!bucket) return fail("sessions.bucket is missing in the config; set it to use bucket mode");
  const keyFile = resolvePath(bucket.keyFile, ctx);

  if (req.sub === "init") {
    if (fs.existsSync(keyFile)) return { lines: [`key already exists: ${keyFile}`], exitCode: 0 };
    try {
      fs.mkdirSync(path.dirname(keyFile), { recursive: true });
      fs.writeFileSync(keyFile, `${await generateKey()}\n`, { mode: 0o600, flag: "wx" });
      fs.chmodSync(keyFile, 0o600);
    } catch (err) {
      return fail(`cannot write ${keyFile}: ${msg(err)}`);
    }
    return {
      lines: [keyFile, "copy this file to the other Mac; without it the bucket cannot be read"],
      exitCode: 0,
    };
  }

  let key: string;
  try {
    key = readKey(keyFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return fail(`no key file at ${keyFile}; run baton sessions init`);
    }
    return fail(`cannot read key file: ${msg(err)}`);
  }
  const credentialsFile = resolvePath(bucket.credentialsFile, ctx);
  let creds: { accessKeyId: string; secretAccessKey: string };
  try {
    creds = readCredentials(credentialsFile);
  } catch (err) {
    return fail(`cannot read credentials file: ${msg(err)}`);
  }
  const makeStore = req.makeStore ?? ((o: StoreOptions) => s3Store(o));
  const store = makeStore({
    endpoint: bucket.endpoint,
    bucket: bucket.name,
    region: bucket.region,
    ...creds,
  });

  let actions;
  try {
    actions = await syncRoots({
      roots,
      store,
      key,
      device: deviceName(req.env),
      stateFile,
      dryRun: req.dryRun === true,
      nowIso: (req.now ?? (() => new Date()))().toISOString(),
    });
  } catch (err) {
    return fail(`sync failed: ${msg(err)}`);
  }

  const lines: string[] = [];
  const counts = { upload: 0, download: 0, conflict: 0, same: 0 };
  for (const a of actions) {
    counts[a.kind]++;
    if (a.kind === "same") continue;
    if (a.kind === "conflict") lines.push(`[conflict] ${a.rel} -> ${a.savedAs}`);
    else if (!req.quiet) lines.push(`[${a.kind}] ${a.rel}`);
  }
  if (!req.quiet) {
    lines.push(
      `${req.dryRun ? "dry run: " : ""}${counts.upload} uploaded, ${counts.download} downloaded, ${counts.conflict} conflicts, ${counts.same} unchanged`,
    );
  }
  return { lines, exitCode: 0 };
}
