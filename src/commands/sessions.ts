import fs from "node:fs";
import path from "node:path";
import { branchesOf, switchBranch } from "../sessions/merge.js";
import { generateKey } from "../sessions/crypto.js";
import { checkFormat, SUPPORTED_FORMAT } from "../sessions/format.js";
import { deviceName } from "../device.js";
import { backfillDevices, belongsTo, forgetSession, forgottenDir, readDeviceCache, type Action, type Root, scan, syncRoots } from "../sessions/engine.js";
import { realRunner } from "../shim/runner.js";
import { openBucketStore, type Store } from "../sessions/store.js";
import { canonicalPath, resolvePath } from "../paths.js";
import { identityDirectories } from "../handoff/hooks.js";
import type { Runner } from "../shim/runner.js";
import { accountNames, deviceLabel, inWorktree, type Listed, listSessions, readLaunches } from "../sessions/list.js";
import { groupByFolder, groupHeader, tilde } from "../sessions/group.js";
import { loadSummaryCache, saveSummaryCache } from "../sessions/summary-cache.js";
import { liveSessions, pidAlive } from "../sessions/live.js";
import { loadLanes } from "./lanes.js";
import { resolveConfigPath } from "./sync.js";
import { type Spinner, type SpinnerOptions, startSpinner, withSpinner } from "../spinner.js";
import { realIsTTY } from "../terminal.js";

export type StoreOptions = {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
};

export type SessionsRequest = {
  sub: "init" | "sync" | "status" | "syncthing-setup" | "switch" | "list" | "forget" | "backfill-devices";
  home: string;
  env: NodeJS.ProcessEnv;
  configPath?: string;
  dryRun?: boolean;
  quiet?: boolean;
  timestamp?: boolean;
  switch?: boolean;
  sessionId?: string;
  to?: number;
  root?: string;
  makeStore?: (o: StoreOptions) => Store;
  now?: () => Date;
  // list only
  cwd?: string;
  makeRunner?: (bin: string) => Runner;
  days?: number;
  stopped?: boolean;
  here?: boolean;
  json?: boolean;
  all?: boolean;
  isAlive?: (pid: number) => boolean;
  // backfill-devices only
  others?: string;
  // forget only
  yes?: boolean;
  isTTY?: boolean;
  confirm?: (message: string) => Promise<boolean>;
  // sync only: a spinner owned by the caller gets progress but no live lines
  spinner?: Spinner;
  // sync only: streams for the live spinner (tests)
  spinnerOptions?: SpinnerOptions;
};

export type SessionsResult = { lines: string[]; exitCode: number };

/** The report lines of one sync action; none for `same`, `symlink` and `forgotten`, which are only counted. */
function actionLines(a: Action, quiet: boolean | undefined): string[] {
  if (a.kind === "conflict") return [`[conflict] ${a.rel} -> ${a.savedAs}`];
  if (a.kind === "merged") {
    const id = path.posix.basename(a.rel).replace(/\.jsonl$/, "");
    return [
      `[merged] ${a.rel}: ${a.branches} branches; continuing the one from ${hhmm(a.continuing.lastTimestamp)} ("${oneLine(a.continuing.firstUserText, 40)}"); laneswap sessions switch ${id} for another`,
    ];
  }
  if (quiet || (a.kind !== "upload" && a.kind !== "download")) return [];
  return a.kind === "upload" && a.revived ? [`[upload] ${a.rel}`, `[revived] ${a.rel}`] : [`[${a.kind}] ${a.rel}`];
}

const fail = (line: string): SessionsResult => ({ lines: [line], exitCode: 1 });
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ~/.claude/projects plus each profile account's projects folder; deduped by realpath.
// A profile dir that exists without `projects` is included only when `createMissing` (sync),
// flagged `missing`; the caller creates the folder. Otherwise such dirs are skipped.
// `link` is the unresolved projects path, which syncthing-setup replaces with a symlink.
type LocalRoot = Root & { link: string; missing: boolean };
function collectRoots(
  home: string,
  lanes: { accounts: { kind: string; configDir?: string }[] }[],
  createMissing: boolean,
): LocalRoot[] {
  const dirs = [path.join(home, ".claude")];
  for (const c of lanes) {
    for (const a of c.accounts) if (a.kind === "profile" && a.configDir) dirs.push(a.configDir);
  }
  const seen = new Set<string>();
  const roots: LocalRoot[] = [];
  for (const d of dirs) {
    const projects = path.join(d, "projects");
    const missing = !fs.existsSync(projects);
    if (missing && !(createMissing && fs.existsSync(d))) continue;
    const dir = missing ? path.join(canonicalPath(d), "projects") : canonicalPath(projects);
    if (seen.has(dir)) continue;
    seen.add(dir);
    roots.push({ profile: path.basename(d), dir, link: projects, missing });
  }
  return roots;
}

function setupSyncthing(roots: LocalRoot[], folder: string, dryRun: boolean): SessionsResult {
  const plan = roots.map((r) => {
    const dest = path.join(folder, r.profile, "projects");
    const isLink = fs.lstatSync(r.link).isSymbolicLink();
    return { r, dest, isLink, linked: isLink && canonicalPath(r.link) === canonicalPath(dest) };
  });
  // Check every root before moving anything.
  for (const p of plan) {
    if (p.isLink && !p.linked) return fail(`${p.r.link} is a symlink to ${p.r.dir}, not to ${p.dest}; nothing was moved`);
    if (!p.isLink && fs.existsSync(p.dest)) return fail(`${p.dest} already exists; nothing was moved`);
  }
  const lines: string[] = [];
  const done: string[] = [];
  for (const [i, p] of plan.entries()) {
    if (p.linked) {
      lines.push(`ok: ${p.r.link} already linked to ${p.dest}`);
      done.push(p.r.link);
      continue;
    }
    if (dryRun) {
      lines.push(`would move ${p.r.link} to ${p.dest} and link it`);
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(p.dest), { recursive: true });
      fs.renameSync(p.r.link, p.dest);
    } catch (err) {
      const why = (err as NodeJS.ErrnoException).code === "EXDEV"
        ? `${p.r.link} and ${folder} are on different filesystems; move the folder by hand or pick a folder on the same volume`
        : msg(err);
      return partialFailure(`cannot move ${p.r.link}: ${why}`, done, plan.slice(i).map((q) => q.r.link));
    }
    try {
      fs.symlinkSync(p.dest, p.r.link);
    } catch (err) {
      return partialFailure(
        `moved ${p.r.link} to ${p.dest} but cannot link it back: ${msg(err)}; run: ln -s ${p.dest} ${p.r.link}`,
        done,
        plan.slice(i).map((q) => q.r.link),
        true,
      );
    }
    lines.push(`moved ${p.r.link} -> ${p.dest}`);
    done.push(p.r.link);
  }
  if (plan.length === 0) lines.push("roots: none");
  lines.push(`add ${folder} to Syncthing on both Macs`);
  return { lines, exitCode: 0 };
}

function partialFailure(error: string, done: string[], notDone: string[], firstMoved = false): SessionsResult {
  const lines = [error, `done: ${done.length ? done.join(", ") : "none"}`];
  lines.push(`not done: ${notDone.join(", ")}${firstMoved ? " (the first one is moved but not linked)" : ""}`);
  return { lines, exitCode: 1 };
}

const hhmm = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const oneLine = (text: string, max: number): string => text.replace(/\s/g, " ").slice(0, max);

function switchSession(roots: LocalRoot[], id: string, to: number | undefined, only: string | undefined): SessionsResult {
  const found: { profile: string; abs: string }[] = [];
  for (const r of roots) {
    if (only !== undefined && r.profile !== only) continue;
    for (const rel of scan(r.dir)) {
      if (path.posix.basename(rel) === `${id}.jsonl`) found.push({ profile: r.profile, abs: path.join(r.dir, rel) });
    }
  }
  if (found.length === 0) return fail(`no transcript ${id}.jsonl found${only ? ` in root ${only}` : ""}`);
  if (found.length > 1) {
    const profiles = new Set(found.map((f) => f.profile));
    const lines = [`${id}.jsonl found ${found.length} times:`, ...found.map((f) => `  ${f.profile}: ${f.abs}`)];
    lines.push(profiles.size > 1 ? "pass --root <profile> to pick one" : "pick one by hand; the same session id is in two project folders");
    return { lines, exitCode: 1 };
  }
  const file = found[0]!.abs;
  const bytes = new Uint8Array(fs.readFileSync(file));
  const { branches } = branchesOf(bytes);
  if (branches.length < 2) return { lines: [`${id} has one branch`], exitCode: 0 };
  if (to === undefined) {
    const lines = branches.map((b, i) => {
      const last = i === branches.length - 1 ? "  <- claude continues this one" : "";
      return `  ${i + 1}) ${hhmm(b.lastTimestamp)}  "${oneLine(b.firstUserText, 40)}"  (${b.lineCount} lines)${last}`;
    });
    return { lines, exitCode: 0 };
  }
  if (!Number.isInteger(to) || to < 1 || to > branches.length) {
    return fail(`--to ${to} is out of range; ${id} has ${branches.length} branches`);
  }
  const out = switchBranch(bytes, branches[to - 1]!.rootUuid);
  const mode = fs.statSync(file).mode & 0o777;
  const tmp = `${file}.laneswap-tmp-${process.pid}`;
  fs.writeFileSync(tmp, out, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
  return { lines: [`continuing branch ${to}; run laneswap sessions sync to share it`], exitCode: 0 };
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

export { tilde };

const TITLE_MAX = 80;
const TITLE_MIN = 20;
const CURSOR_WIDTH = 2; // the "❯ " the picker prepends

// id8  MM-DD HH:mm  account  device  LIMIT OPEN MERGED  title
// The folder is shown as a group header by the callers.
export function sessionLines(list: Listed[], thisDevice: string, o: { width?: number } = {}): string[] {
  const rows = list.map((l) => {
    const d = new Date(l.lastTimestamp ?? "");
    const when = Number.isNaN(d.getTime())
      ? "--:--"
      : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const marks = [l.stopped ? "LIMIT" : "", l.openPid === undefined ? "" : l.openJob === undefined ? "OPEN" : "BG", l.merged === undefined ? "" : "MERGED"];
    return {
      cols: [l.sessionId.slice(0, 8), when, l.account, deviceLabel(l.device, l.lastDevice, thisDevice), marks.filter(Boolean).join(" ")],
      title: l.title ?? l.firstUserText ?? "",
    };
  });
  const widths = [0, 1, 2, 3, 4].map((i) => Math.max(...rows.map((r) => r.cols[i]!.length)));
  return rows.map((r) => {
    const prefix = r.cols.map((c, i) => c.padEnd(widths[i]!)).filter((_, i) => widths[i]! > 0);
    const max = o.width === undefined ? TITLE_MAX : Math.max(TITLE_MIN, o.width - CURSOR_WIDTH - prefix.join("  ").length - 2);
    const flat = oneLine(r.title, max + 1);
    const title = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
    return (title === "" ? prefix : [...prefix, title]).join("  ");
  });
}

// Projects folders of every agent-shim identity and every profile account.
export async function sessionRoots(
  config: { agentShimBin: string },
  lanes: { accounts: { kind: string; configDir?: string }[] }[],
  makeRunner: (bin: string) => Runner,
): Promise<{ roots: string[]; identities: Map<string, string> }> {
  const identities = await identityDirectories({ makeRunner }, config.agentShimBin);
  const dirs = [...identities.values()];
  for (const c of lanes) for (const a of c.accounts) if (a.kind === "profile" && a.configDir) dirs.push(a.configDir);
  return { roots: dirs.map((d) => path.join(d, "projects")), identities };
}

export async function collectListed(
  req: Pick<SessionsRequest, "home" | "env" | "makeRunner" | "now" | "days" | "isAlive">,
  config: { agentShimBin: string },
  lanes: { accounts: { kind: string; configDir?: string }[] }[],
  stateDir: string,
  spinner?: Spinner,
): Promise<Listed[]> {
  const { roots, identities } = await sessionRoots(config, lanes, req.makeRunner ?? realRunner);
  const nowMs = (req.now ?? (() => new Date()))().getTime();
  // Identity projects folders are all symlinks to ~/.claude/projects, so they say nothing about the account.
  const identityRoots = new Set([...identities.values()].map((d) => path.join(d, "projects")));
  const live = liveSessions([path.join(req.home, ".claude"), ...roots.map((r) => path.dirname(r))], req.isAlive ?? pidAlive);
  const cacheFile = path.join(stateDir, "summary-cache.json");
  const cache = loadSummaryCache(cacheFile);
  const listed = listSessions({
    roots,
    names: accountNames(identities),
    profileOf: (root) => (identityRoots.has(root) ? undefined : tilde(path.dirname(root), req.home)),
    sinceMs: nowMs - (req.days ?? 14) * 86_400_000,
    launches: readLaunches(path.join(stateDir, "launches.jsonl")),
    cache,
    onProgress: (d, t) => spinner?.update(`reading sessions ${d}/${t}`),
  });
  try {
    saveSummaryCache(cacheFile, cache);
  } catch {
    // an unwritable cache must not break the listing
  }
  const thisDevice = deviceName(req.env);
  const devices = readDeviceCache(stateDir);
  // A listed file sits under the realpath of a synced root; its rel is <profile>/<path under projects>.
  const synced = collectRoots(req.home, lanes, false);
  const withDevices = (l: Listed): Listed => {
    const root = synced.find((r) => l.file.startsWith(`${r.dir}${path.sep}`));
    const info = root && devices.get(`${root.profile}/${path.relative(root.dir, l.file).split(path.sep).join("/")}`);
    const device = info?.device ?? null;
    return { ...l, device, lastDevice: info?.lastDevice ?? null, local: device === thisDevice, ...(info?.merged === undefined ? {} : { merged: info.merged }) };
  };
  return listed.map((l0) => {
    const l = withDevices(l0);
    const o = live.get(l.sessionId);
    if (o === undefined) return l;
    return { ...l, openPid: o.pid, ...(o.cwd === undefined ? {} : { openCwd: o.cwd }), ...(o.job === undefined ? {} : { openJob: o.job }) };
  });
}

async function listCommand(
  req: SessionsRequest,
  config: { agentShimBin: string },
  lanes: { accounts: { kind: string; configDir?: string }[] }[],
  stateDir: string,
): Promise<SessionsResult> {
  let all: Listed[];
  try {
    all = await withSpinner("loading sessions", (s) => collectListed(req, config, lanes, stateDir, s), {
      enabled: Boolean(process.stderr.isTTY),
    });
  } catch (err) {
    return fail(msg(err));
  }
  let out = req.all ? all : all.filter((l) => !inWorktree(l));
  if (req.stopped) out = out.filter((l) => l.stopped);
  if (req.here) {
    const here = req.cwd ?? process.cwd();
    out = out.filter((l) =>
      l.cwds.some((c) => {
        const rel = path.relative(here, c);
        return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
      }),
    );
  }
  if (req.json) return { lines: [JSON.stringify(out, null, 2)], exitCode: 0 };
  const here = req.cwd ?? process.cwd();
  const groups = groupByFolder(out, fs.existsSync(here) ? fs.realpathSync(here) : here);
  const rows = sessionLines(groups.flatMap((g) => g.sessions), deviceName(req.env), { width: process.stdout.isTTY ? process.stdout.columns : undefined });
  let next = 0;
  const lines = groups.flatMap((g) => [groupHeader(g, req.home), ...rows.slice(next, (next += g.sessions.length))]);
  return { lines, exitCode: 0 };
}

function branchedCount(roots: LocalRoot[]): number {
  let n = 0;
  for (const r of roots) {
    for (const rel of scan(r.dir)) {
      if (!rel.endsWith(".jsonl")) continue;
      try {
        if (branchesOf(new Uint8Array(fs.readFileSync(path.join(r.dir, rel)))).branches.length > 1) n++;
      } catch {
        // unreadable file: not counted
      }
    }
  }
  return n;
}

function readKey(file: string): string {
  const mode = fs.statSync(file).mode & 0o777;
  if (mode !== 0o600) throw new Error(`${file} must have permissions 600, found ${mode.toString(8)}`);
  return fs.readFileSync(file, "utf8").trim();
}

// One sync per machine: parallel ones lose conditional writes against each other.
const LOCK_NAME = "sessions-sync.lock";

function takeLock(file: string, isAlive: (pid: number) => boolean): { release: () => void } | { pid: number } {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, "wx");
      try {
        fs.writeSync(fd, String(process.pid));
      } finally {
        fs.closeSync(fd);
      }
      return { release: () => fs.rmSync(file, { force: true }) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let pid = Number.NaN;
    try {
      pid = Number.parseInt(fs.readFileSync(file, "utf8").trim(), 10);
    } catch {
      /* vanished or unreadable: try again */
    }
    if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) return { pid };
    fs.rmSync(file, { force: true });
  }
  throw new Error(`cannot take ${file}`);
}

export async function runSessions(req: SessionsRequest): Promise<SessionsResult> {
  const out = await runLocked(req);
  if (!req.timestamp) return out;
  const at = (req.now ?? (() => new Date()))().toISOString();
  return { ...out, lines: out.lines.map((l) => `${at} ${l}`) };
}

async function forgetCommand(
  req: SessionsRequest,
  roots: LocalRoot[],
  store: Store,
  key: string,
  stateDir: string,
  stateFile: string,
): Promise<SessionsResult> {
  const id = req.sessionId ?? "";
  const nowIso = (req.now ?? (() => new Date()))().toISOString();
  const args = { roots, store, key, stateFile, id, nowIso, device: deviceName(req.env) };
  let plan;
  try {
    plan = await forgetSession({ ...args, dryRun: true });
  } catch (err) {
    return fail(`forget failed: ${msg(err)}`);
  }
  if (id === "" || plan.files.length === 0) return fail(`unknown session ${id}`);
  const isAlive = req.isAlive ?? pidAlive;
  const live = liveSessions([path.join(req.home, ".claude"), ...roots.map((r) => path.dirname(r.link))], isAlive).get(id);
  if (live) return fail(`session ${id.slice(0, 8)} is open in pid ${live.pid}; close it first`);

  const lines = plan.files.map((f) => `  ${f.rel}${f.local ? "" : " (bucket only)"}`);
  const question = `Forget ${plan.files.length} files?`;
  if (req.dryRun) return { lines: [`dry run: ${question}`, ...lines], exitCode: 0 };
  if (!req.yes) {
    if (!(req.isTTY ?? realIsTTY())) return fail("laneswap sessions forget needs a terminal or --yes");
    const ask = req.confirm ?? (async (message: string) => (await import("@inquirer/prompts")).confirm({ message, default: false }));
    if (!(await ask(`${lines.join("\n")}\n${question}`))) return { lines: ["nothing forgotten"], exitCode: 0 };
  }

  let lock: ReturnType<typeof takeLock>;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    lock = takeLock(path.join(stateDir, LOCK_NAME), isAlive);
  } catch (err) {
    return fail(`forget failed: ${msg(err)}`);
  }
  if ("pid" in lock) return fail(`another sync is running (pid ${lock.pid})`);
  try {
    const done = await forgetSession({ ...args, dryRun: false });
    const moved = done.files.filter((f) => f.local).length;
    return { lines: [`forgotten ${done.files.length} files; ${moved} local files moved to ${done.movedTo}`], exitCode: 0 };
  } catch (err) {
    return fail(`forget failed: ${msg(err)}`);
  } finally {
    lock.release();
  }
}

async function runLocked(req: SessionsRequest): Promise<SessionsResult> {
  if (req.sub !== "sync" || req.dryRun) return runSessionsUnlocked(req);
  const loaded = loadLanes(resolveConfigPath(req.configPath, req.env, req.home), req.home);
  if (!loaded.ok || (loaded.config.sessions?.mode ?? "bucket") === "syncthing") return runSessionsUnlocked(req);
  let lock: ReturnType<typeof takeLock>;
  try {
    fs.mkdirSync(loaded.stateDir, { recursive: true });
    lock = takeLock(path.join(loaded.stateDir, LOCK_NAME), req.isAlive ?? pidAlive);
  } catch (err) {
    return fail(`sync failed: ${msg(err)}`);
  }
  if ("pid" in lock) {
    return req.quiet ? { lines: [], exitCode: 0 } : fail(`another sync is running (pid ${lock.pid})`);
  }
  try {
    return await runSessionsUnlocked(req);
  } finally {
    lock.release();
  }
}

async function runSessionsUnlocked(req: SessionsRequest): Promise<SessionsResult> {
  const configPath = resolveConfigPath(req.configPath, req.env, req.home);
  const loaded = loadLanes(configPath, req.home);
  if (!loaded.ok) return fail(`${loaded.kind}: ${loaded.path}: ${loaded.detail.split("\n")[0]}`);
  const { config, stateDir, lanes } = loaded;
  const sessions = config.sessions;
  const mode = sessions?.mode ?? "bucket";
  const source = resolvePath(config.source, { home: req.home, source: req.home });
  const ctx = { home: req.home, source };
  const stateFile = path.join(stateDir, "sessions-state.json");

  if (req.sub === "sync" && mode === "syncthing") {
    return { lines: ["sessions mode is syncthing; nothing to do"], exitCode: 0 };
  }

  const bucket = sessions?.bucket;
  const roots = collectRoots(req.home, lanes, req.sub === "sync");

  if (req.sub === "syncthing-setup") {
    if (mode !== "syncthing") return fail("sessions mode is bucket; set sessions.mode to syncthing in the config first");
    if (fs.existsSync(stateFile)) {
      if (!req.switch) {
        return fail(`${stateFile} exists, so bucket sync has run here; pass --switch to set it aside as .bak and continue`);
      }
    }
    const folder = resolvePath(sessions?.syncthing.folder ?? "~/agent-sync", ctx);
    const out = setupSyncthing(roots, folder, req.dryRun === true);
    if (out.exitCode === 0 && req.switch && fs.existsSync(stateFile) && req.dryRun !== true) {
      fs.renameSync(stateFile, `${stateFile}.bak`);
      out.lines.unshift(`renamed ${stateFile} to ${stateFile}.bak`);
    }
    return out;
  }

  if (req.sub === "list") return listCommand(req, config, lanes, stateDir);

  if (req.sub === "switch") return switchSession(roots, req.sessionId ?? "", req.to, req.root);

  if (req.sub === "status") {
    const lines = [`mode: ${mode}`];
    if (roots.length === 0) lines.push("roots: none");
    for (const r of roots) lines.push(`root: ${r.profile} ${r.dir} (${scan(r.dir).length} local files)`);
    lines.push(`sessions with branches: ${branchedCount(roots)}`);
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
      return fail(`no key file at ${keyFile}; run laneswap sessions init`);
    }
    return fail(`cannot read key file: ${msg(err)}`);
  }
  const opened = openBucketStore({ bucket, ctx, makeStore: req.makeStore });
  if (!opened.ok) return fail(opened.error);
  const store = opened.store;

  let format;
  try {
    format = await checkFormat(store);
  } catch (err) {
    return fail(`sync failed: ${msg(err)}`);
  }
  if (!format.ok) {
    return fail(
      Number.isNaN(format.format)
        ? "the bucket's _format object is unreadable; upgrade laneswap or check the bucket"
        : `the bucket uses session format ${format.format}; this laneswap supports format ${SUPPORTED_FORMAT}. Upgrade laneswap on this Mac`,
    );
  }

  if (req.sub === "forget") return forgetCommand(req, roots, store, key, stateDir, stateFile);

  if (req.sub === "backfill-devices") {
    const device = deviceName(req.env);
    const others = (req.others ?? "").trim().toLowerCase();
    if (others === "") return fail("--others <device> is required");
    if (others === device) return fail(`--others must name the other Mac, not this one (${device})`);
    try {
      const counts = await backfillDevices({ roots, store, key, device, others, stateFile, dryRun: req.dryRun === true });
      const prefix = req.dryRun ? "dry run: " : "";
      const lines = Object.entries(counts)
        .sort(([x], [y]) => (x < y ? -1 : 1))
        .map(([d, n]) => `${prefix}${d}: ${n} entries`);
      return { lines: lines.length === 0 ? ["nothing to backfill"] : lines, exitCode: 0 };
    } catch (err) {
      return fail(`backfill failed: ${msg(err)}`);
    }
  }

  if (req.sub === "sync" && req.sessionId === "") return fail("--session needs a session id");
  const nowIso = (req.now ?? (() => new Date()))().toISOString();
  let actions;
  // Live mode: a spinner on stderr and each action printed as it happens.
  const live = !req.spinner && !req.quiet && !req.timestamp && (req.isTTY ?? Boolean(process.stderr.isTTY));
  const spinner = req.spinner ?? (live ? startSpinner("reading local files", req.spinnerOptions) : undefined);
  const printed = new Set<string>();
  let up = 0;
  let down = 0;
  try {
    if (!req.dryRun) for (const r of roots) if (r.missing) fs.mkdirSync(r.link);
    actions = await syncRoots({
      onProgress: spinner
        ? (p) =>
            spinner.update(
              p.phase === "read" ? `reading local files ${p.done}/${p.total}` : `syncing ${p.done}/${p.total} · ${up} up, ${down} down`,
            )
        : undefined,
      onAction: spinner
        ? (a) => {
            if (a.kind === "upload") up++;
            else if (a.kind === "download") down++;
            if (!live) return;
            const out = actionLines(a, req.quiet);
            if (out.length > 0) printed.add(a.rel);
            for (const line of out) spinner.print(line);
          }
        : undefined,
      only: req.sessionId === undefined ? undefined : (rel) => belongsTo(rel, req.sessionId as string),
      roots,
      store,
      key,
      device: deviceName(req.env),
      stateFile,
      dryRun: req.dryRun === true,
      nowIso,
    });
  } catch (err) {
    return fail(`sync failed: ${msg(err)}`);
  } finally {
    if (live) spinner?.stop();
  }

  const lines: string[] = [];
  const counts = { upload: 0, download: 0, merged: 0, conflict: 0, same: 0, symlink: 0, forgotten: 0 };
  const skipped = new Map<string, number>();
  for (const a of actions) {
    if (a.kind === "forgotten") {
      if (a.moved) counts.forgotten++;
      continue;
    }
    counts[a.kind]++;
    if (a.kind === "same") continue;
    if (a.kind === "symlink") {
      const at = `${a.rel.slice(0, a.rel.indexOf("/"))}/${a.link}`;
      skipped.set(at, (skipped.get(at) ?? 0) + 1);
      continue;
    }
    if (!printed.has(a.rel)) lines.push(...actionLines(a, req.quiet));
  }
  if (!req.quiet) {
    if (counts.forgotten > 0) {
      lines.push(`[forgotten] ${counts.forgotten} files moved to ${forgottenDir(stateFile, nowIso)}`);
    }
    for (const [at, n] of skipped) lines.push(`[skip] ${at}: symlink, not synced (${n} files)`);
    const skip = counts.symlink > 0 ? `, skipped ${counts.symlink}` : "";
    const changed = counts.upload + counts.download + counts.merged + counts.conflict + counts.forgotten > 0;
    lines.push(
      changed
        ? `${req.dryRun ? "dry run: " : ""}${counts.upload} uploaded, ${counts.download} downloaded, ${counts.merged} merged, ${counts.conflict} conflicts, ${counts.same} unchanged${skip}`
        : `up to date (${counts.same} unchanged${skip})`,
    );
  }
  return { lines, exitCode: 0 };
}
