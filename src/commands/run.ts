import { type ChildProcess, type SpawnOptions, spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import type { ResolvedAccount, ResolvedClient } from "../compile/types.js";
import { buildLaunch, type Launch } from "../launch/build.js";
import { chooseAccount, pickWithoutProbe } from "../launch/choose.js";
import { resolveClient } from "../launch/resolve.js";
import { canonicalPath } from "../paths.js";
import type { Runner } from "../shim/runner.js";
import { loadClients } from "./clients.js";
import { resolveConfigPath } from "./sync.js";

export type Agent = "claude" | "opencode";
export type SpawnFn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;

export type LaunchRequest = {
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  configPath?: string;
  agent: Agent;
  accountIndex?: number;
  passthrough: string[];
  makeRunner: (bin: string) => Runner;
};

export type Prepared =
  | { ok: true; client: ResolvedClient; account: ResolvedAccount; launch: Launch; note?: string }
  | { ok: false; lines: string[]; exitCode: number };

const fail = (lines: string[], exitCode: number): Prepared => ({ ok: false, lines, exitCode });

export function describeAccount(a: ResolvedAccount): string {
  return a.kind === "subscription" ? `subscription ${a.identity}` : `profile ${a.configDir}`;
}

export function describeCommand(l: Launch): string {
  const env = Object.entries(l.env).map(([k, v]) => `${k}=${v}`);
  return [...env, l.cmd, `'${JSON.stringify(l.args)}'`].join(" ");
}

export async function prepareLaunch(req: LaunchRequest): Promise<Prepared> {
  const configPath = resolveConfigPath(req.configPath, req.env, req.home);
  const loaded = loadClients(configPath, req.home);
  if (!loaded.ok) {
    switch (loaded.kind) {
      case "config-invalid":
        return fail([`[invalid] ${loaded.path}: ${loaded.detail}`], 2);
      case "clients-missing":
        return fail(['run "baton sync" first'], 1);
      case "clients-unreadable":
        return fail([`cannot read ${loaded.path}: ${loaded.detail}`], 1);
      default:
        return fail([`cannot read config ${loaded.path}: ${loaded.detail}`], 1);
    }
  }
  const { config, clients } = loaded;

  const cwd = fs.realpathSync(req.cwd);
  const client = resolveClient(cwd, clients.map((c) => ({ ...c, dirs: c.dirs.map(canonicalPath) })));
  if (!client) return fail([`no client for ${cwd}`], 1);

  try {
    const runner = req.makeRunner(config.agentShimBin);
    // opencode ignores the agent-shim account, so it never probes the pool.
    const { account, note } =
      req.agent === "opencode"
        ? pickWithoutProbe(client, req.accountIndex)
        : await chooseAccount(client, runner, { accountIndex: req.accountIndex });
    const launch = buildLaunch({
      client,
      agent: req.agent,
      account,
      passthrough: req.passthrough,
      agentShimBin: config.agentShimBin,
    });
    return { ok: true, client, account, launch, note };
  } catch (err) {
    return fail([(err as Error).message], 1);
  }
}

export async function which(req: LaunchRequest): Promise<{ lines: string[]; exitCode: number }> {
  const p = await prepareLaunch(req);
  if (!p.ok) return { lines: p.lines, exitCode: p.exitCode };
  const lines = [
    `client: ${p.client.client}`,
    `account: ${describeAccount(p.account)}`,
    `command: ${describeCommand(p.launch)}`,
  ];
  if (p.note) lines.push(`note: ${p.note}`);
  return { lines, exitCode: 0 };
}

// Resolves to the child's exit code. Errors and notes go to stderr.
export async function run(req: LaunchRequest, spawnFn: SpawnFn = nodeSpawn, stderr = process.stderr): Promise<number> {
  const p = await prepareLaunch(req);
  if (!p.ok) {
    for (const l of p.lines) stderr.write(`${l}\n`);
    return p.exitCode;
  }
  if (p.note) stderr.write(`note: ${p.note}\n`);

  const child = spawnFn(p.launch.cmd, p.launch.args, {
    stdio: "inherit",
    env: { ...req.env, ...p.launch.env },
  });
  const onInt = () => child.kill("SIGINT");
  const onTerm = () => child.kill("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  const cleanup = () => {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  };

  return new Promise((resolve) => {
    child.on("error", (err) => {
      cleanup();
      stderr.write(`cannot start ${p.launch.cmd}: ${err.message}\n`);
      resolve(127);
    });
    child.on("close", (code, signal) => {
      cleanup();
      resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
    });
  });
}
