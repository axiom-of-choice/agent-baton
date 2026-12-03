import fs from "node:fs";
import path from "node:path";
import { compile } from "../compile/compile.js";
import type { Plan } from "../compile/types.js";
import { CompileError } from "../compile/validate.js";
import { deviceName } from "../device.js";
import { loadInput } from "../manifest/load.js";
import type { Config } from "../manifest/schema.js";
import { resolvePath } from "../paths.js";
import { runAutoSync } from "../sessions/autosync.js";
import { checkFormat, SUPPORTED_FORMAT } from "../sessions/format.js";
import { readCredentials, s3Store, type Store } from "../sessions/store.js";
import type { Runner } from "../shim/runner.js";
import { staleShimObjects } from "../shim/sync.js";
import type { Out } from "./handoff-note.js";
import type { StoreOptions } from "./sessions.js";
import { listIdentities, runCommand } from "./sync.js";

export type Level = "ok" | "warn" | "fail";
export type Check = { level: Level; name: string; detail: string };

export type DoctorRequest = {
  configPath: string;
  home: string;
  env: NodeJS.ProcessEnv;
  makeRunner: (bin: string) => Runner;
  platform: NodeJS.Platform;
  uid: number;
  // Skips the bucket check, the only one that uses the network.
  offline?: boolean;
  makeStore?: (o: StoreOptions) => Store;
  device?: string;
};

export const PLUGIN = "laneswap@agent-laneswap";
const BUCKET_TIMEOUT_MS = 15_000;
const LEGACY_PREFIX = "baton-";

const check = (level: Level, name: string, detail: string): Check => ({ level, name, detail });
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
// Error type and first line only; credentials in a URL (`https://user:pass@host`) are dropped.
const safeError = (err: unknown): string => {
  const type = err instanceof Error ? err.name : "Error";
  return `${type}: ${msg(err).split("\n")[0]!.replace(/\/\/[^/\s@]*@/g, "//")}`;
};

export type Loaded = { plan: Plan; config: Config; bin: string; stateDir: string; source: string };

// Check 1. The config, the lane files and the compile all have to load.
export function loadCheck(req: Pick<DoctorRequest, "configPath" | "home" | "env" | "device">): { check: Check; loaded?: Loaded } {
  try {
    const input = loadInput({ configPath: req.configPath, home: req.home, device: req.device ?? deviceName(req.env) });
    const plan = compile(input);
    const source = resolvePath(input.config.source, { home: req.home, source: req.home });
    const stateDir = resolvePath(input.config.stateDir, { home: req.home, source });
    const loaded = { plan, config: input.config, bin: input.config.agentShimBin, stateDir, source };
    return { check: check("ok", "config", `${req.configPath}, ${plan.lanes.length} lanes`), loaded };
  } catch (err) {
    if (err instanceof CompileError) return { check: check("fail", "config", err.problems.join("; ")) };
    return { check: check("fail", "config", msg(err).split("\n")[0]!) };
  }
}

// Check 2.
export function lanesFileCheck(stateDir: string): Check {
  const file = path.join(stateDir, "lanes.json");
  return fs.existsSync(file) ? check("ok", "lanes.json", file) : check("fail", "lanes.json", `${file} is missing: run laneswap sync`);
}

// Check 3.
export async function shimCheck(runner: Runner, bin: string): Promise<Check> {
  const res = await runner.run(["--version"]);
  if (res.code === 0) return check("ok", "agent-shim", `${bin} ${res.stdout.trim()}`.trim());
  return check("fail", "agent-shim", `${bin} --version failed (exit ${res.code}); install agent-shim or set agentShimBin`);
}

const PENDING = /^\[(would create|would update|drift|conflict)\]/;

// Check 4. Pending changes of `laneswap check`; stale objects and missing identities have their own checks.
export async function driftCheck(req: DoctorRequest): Promise<Check> {
  const out = await runCommand({
    mode: "check",
    configPath: req.configPath,
    home: req.home,
    makeRunner: req.makeRunner,
    device: req.device,
    isTTY: false,
    ask: async () => "",
  });
  const pending = out.lines.filter((l) => PENDING.test(l)).length;
  return pending === 0 ? check("ok", "drift", "nothing to sync") : check("warn", "drift", `${pending} pending changes: run laneswap sync`);
}

// Check 5a.
export async function staleCheck(plan: Plan, runner: Runner): Promise<Check> {
  const stale = await staleShimObjects(plan.shim, runner);
  const items = [...stale.rules.map((r) => `rule ${r}`), ...stale.pools.map((p) => `pool ${p}`), ...stale.profiles.map((p) => `profile ${p}`)];
  if (items.length > 0) return check("warn", "stale", `${items.join(", ")}: run laneswap sync --prune`);
  if (stale.errors.length > 0) return check("warn", "stale", `cannot list agent-shim objects: ${stale.errors[0]!.split("\n")[0]}`);
  return check("ok", "stale", "no stale laneswap-* objects");
}

async function names(runner: Runner, kind: "pool" | "profile"): Promise<string[]> {
  const res = await runner.run([kind, "list", "--json"]);
  if (res.code !== 0) return [];
  try {
    const data: unknown = JSON.parse(res.stdout);
    return Array.isArray(data) ? data.map((x: { name?: unknown }) => String(x.name)) : [];
  } catch {
    return [];
  }
}

// Check 5b. Pools and profiles from before the rename to laneswap.
export async function legacyCheck(runner: Runner, bin: string): Promise<Check> {
  const pools = (await names(runner, "pool")).filter((n) => n.startsWith(LEGACY_PREFIX));
  const profiles = (await names(runner, "profile")).filter((n) => n.startsWith(LEGACY_PREFIX));
  if (pools.length + profiles.length === 0) return check("ok", "legacy", `no ${LEGACY_PREFIX}* pools or profiles`);
  const cmds = [...pools.map((n) => `${bin} pool remove ${n} --yes`), ...profiles.map((n) => `${bin} profile remove ${n} --yes`)];
  return check("warn", "legacy", `${cmds.join("; ")}`);
}

// Check 6.
export async function identitiesCheck(plan: Plan, runner: Runner): Promise<Check> {
  const wanted = [...new Set(plan.lanes.flatMap((l) => l.accounts.flatMap((a) => (a.kind === "subscription" ? [a.identity] : []))))];
  if (wanted.length === 0) return check("ok", "identities", "no subscription accounts");
  const ids = await listIdentities(runner);
  if ("error" in ids) return check("fail", "identities", ids.error.split("\n")[0]!);
  const missing = wanted.filter((i) => !ids.names.has(i));
  if (missing.length === 0) return check("ok", "identities", `${wanted.length} present`);
  return check("fail", "identities", `missing ${missing.join(", ")}: run laneswap login`);
}

// Check 7. Only existsSync: the file holds a token.
export function codexCheck(plan: Plan): Check {
  const codex = plan.lanes.flatMap((l) => (l.codexHome ? [{ lane: l.lane, codexHome: l.codexHome }] : []));
  if (codex.length === 0) return check("ok", "codex", "no codex lanes");
  const missing = codex.filter((l) => !fs.existsSync(path.join(l.codexHome, "auth.json")));
  if (missing.length === 0) return check("ok", "codex", `${codex.length} lanes signed in`);
  return check("warn", "codex", missing.map((l) => `${l.lane}: laneswap login --agent codex --lane ${l.lane}`).join("; "));
}

function bucketOf(config: Config, home: string, source: string) {
  const sessions = config.sessions;
  if (!sessions || sessions.mode !== "bucket" || !sessions.bucket) return undefined;
  const ctx = { home, source };
  return {
    bucket: sessions.bucket,
    keyFile: resolvePath(sessions.bucket.keyFile, ctx),
    credentialsFile: resolvePath(sessions.bucket.credentialsFile, ctx),
  };
}

// Check 8a. Only stat: the files hold secrets.
export function secretFilesCheck(config: Config, home: string, source: string): Check {
  const b = bucketOf(config, home, source);
  if (!b) return check("ok", "secret files", "sessions are not in bucket mode");
  const problems: string[] = [];
  for (const file of [b.keyFile, b.credentialsFile]) {
    try {
      const mode = fs.statSync(file).mode & 0o777;
      if (mode !== 0o600) problems.push(`${file} has mode ${mode.toString(8)}: chmod 600 it`);
    } catch {
      problems.push(`${file} is missing`);
    }
  }
  return problems.length === 0 ? check("ok", "secret files", "key and credentials, mode 600") : check("fail", "secret files", problems.join("; "));
}

// Check 8b. Read-only: one GET of `_format`. Prints the error type and its first line, never credentials.
export async function bucketCheck(req: DoctorRequest, config: Config, source: string, filesOk: boolean): Promise<Check> {
  const b = bucketOf(config, req.home, source);
  if (!b) return check("ok", "bucket", "sessions are not in bucket mode");
  if (req.offline) return check("ok", "bucket", "skipped (--offline)");
  if (!filesOk) return check("warn", "bucket", "skipped: fix the secret files first");
  let timer: NodeJS.Timeout | undefined;
  try {
    // readCredentials is how the store signs requests; the values are never printed.
    const creds = readCredentials(b.credentialsFile);
    const store = (req.makeStore ?? ((o: StoreOptions) => s3Store(o)))({
      endpoint: b.bucket.endpoint,
      bucket: b.bucket.name,
      region: b.bucket.region,
      ...creds,
    });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${BUCKET_TIMEOUT_MS / 1000}s`)), BUCKET_TIMEOUT_MS);
    });
    const format = await Promise.race([checkFormat(store), timeout]);
    if (format.ok) return check("ok", "bucket", `${b.bucket.name} reachable, format supported`);
    return check(
      "fail",
      "bucket",
      Number.isNaN(format.format)
        ? "the _format object is unreadable; upgrade laneswap or check the bucket"
        : `the bucket uses format ${format.format}; this laneswap supports ${SUPPORTED_FORMAT}: upgrade laneswap`,
    );
  } catch (err) {
    return check("fail", "bucket", `cannot reach ${b.bucket.name}: ${safeError(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

// Check 9.
export async function autoSyncCheck(req: DoctorRequest, config: Config): Promise<Check> {
  const every = config.sessions?.autoSync;
  if (every === undefined) return check("ok", "auto-sync", "sessions.autoSync is not set");
  if (req.platform !== "darwin") return check("ok", "auto-sync", "only available on macOS");
  const res = await runAutoSync({
    action: "status",
    home: req.home,
    env: req.env,
    configPath: req.configPath,
    platform: req.platform,
    uid: req.uid,
    nodePath: "",
    cliPath: "",
    launchctl: req.makeRunner("launchctl"),
  });
  const [installed = "", loaded = ""] = res.lines;
  const minutes = /every (\d+) minutes/.exec(installed)?.[1];
  const problems: string[] = [];
  if (!installed.startsWith("installed")) problems.push("not installed");
  else if (minutes !== String(Number.parseInt(every, 10))) problems.push(`installed every ${minutes ?? "?"} minutes, config says ${every}`);
  if (loaded !== "loaded") problems.push("not loaded");
  return problems.length === 0
    ? check("ok", "auto-sync", `every ${every}, loaded`)
    : check("warn", "auto-sync", `${problems.join(", ")}: run laneswap sessions auto-sync install`);
}

// Check 10. Claude Code records its plugins in <config dir>/plugins/installed_plugins.json; this reads only that file.
export function pluginCheck(env: NodeJS.ProcessEnv, home: string): Check {
  const dir = env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");
  const file = path.join(dir, "plugins", "installed_plugins.json");
  let plugins: unknown;
  try {
    plugins = (JSON.parse(fs.readFileSync(file, "utf8")) as { plugins?: unknown }).plugins;
  } catch {
    return check("warn", "plugin", `unknown: cannot read ${file}`);
  }
  if (typeof plugins !== "object" || plugins === null) return check("warn", "plugin", `unknown: ${file} has no plugins list`);
  if (Object.hasOwn(plugins, PLUGIN)) return check("ok", "plugin", `${PLUGIN} installed`);
  return check("warn", "plugin", `${PLUGIN} is not installed: claude plugin install ${PLUGIN}`);
}

const render = (c: Check): string => `${c.level} ${c.name}: ${c.detail}`;

// `laneswap doctor`: one line per check; exit 1 when any is `fail`. Reads only; never writes or signs in.
export async function doctor(req: DoctorRequest): Promise<Out> {
  const checks: Check[] = [];
  const first = loadCheck(req);
  checks.push(first.check);
  const loaded = first.loaded;
  if (loaded) {
    const runner = req.makeRunner(loaded.bin);
    checks.push(lanesFileCheck(loaded.stateDir));
    const shim = await shimCheck(runner, loaded.bin);
    checks.push(shim);
    if (shim.level === "ok") {
      checks.push(await driftCheck(req), await staleCheck(loaded.plan, runner), await legacyCheck(runner, loaded.bin), await identitiesCheck(loaded.plan, runner));
    } else {
      checks.push(check("warn", "agent-shim checks", "skipped: drift, stale, legacy and identities need agent-shim"));
    }
    checks.push(codexCheck(loaded.plan));
    const files = secretFilesCheck(loaded.config, req.home, loaded.source);
    checks.push(files, await bucketCheck(req, loaded.config, loaded.source, files.level === "ok"), await autoSyncCheck(req, loaded.config));
  }
  checks.push(pluginCheck(req.env, req.home));
  return { lines: checks.map(render), exitCode: checks.some((c) => c.level === "fail") ? 1 : 0 };
}
