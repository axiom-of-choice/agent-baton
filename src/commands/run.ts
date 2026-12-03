import { type ChildProcess, type SpawnOptions, spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import type { ResolvedAccount, ResolvedLane } from "../compile/types.js";
import { buildLaunch, type Launch } from "../launch/build.js";
import { type AccountOption, type Decision, decideAccount, pickWithoutProbe } from "../launch/choose.js";
import { type Spend, spendFor } from "../budget/spend.js";
import { identityDirectories } from "../handoff/hooks.js";
import { resolveLane } from "../launch/resolve.js";
import { canonicalPath } from "../paths.js";
import type { Runner } from "../shim/runner.js";
import { loadLanes } from "./lanes.js";
import { realAsk, realIsTTY } from "../terminal.js";
import { recordLaunch } from "../sessions/list.js";
import { resolveConfigPath } from "./sync.js";
import path from "node:path";

export type Agent = "claude" | "opencode" | "codex";
export type SpawnFn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;

export type LaunchRequest = {
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  configPath?: string;
  agent: Agent;
  accountIndex?: number;
  // agent-shim identity name; wins over accountIndex.
  accountName?: string;
  passthrough: string[];
  makeRunner: (bin: string) => Runner;
  ignoreBudget?: boolean;
  // Injected in tests; defaults read the real terminal and the profile transcripts.
  isTTY?: boolean;
  ask?: (prompt: string) => Promise<string>;
  spend?: (configDir: string) => Spend;
};

export type Prepared =
  | { ok: true; lane: ResolvedLane | undefined; account: ResolvedAccount; launch: Launch; stateDir: string; note?: string }
  | Failed;

type Failed = { ok: false; lines: string[]; exitCode: number };
const fail = (lines: string[], exitCode: number): Failed => ({ ok: false, lines, exitCode });

export function describeAccount(a: ResolvedAccount): string {
  return a.kind === "subscription" ? `subscription ${a.identity}` : `profile ${a.configDir}`;
}

export function describeCommand(l: Launch): string {
  const env = Object.entries(l.env).map(([k, v]) => `${k}=${v}`);
  return [...env, l.cmd, `'${JSON.stringify(l.args)}'`].join(" ");
}

type Chosen = { account: ResolvedAccount; waitForPool?: boolean } | { stop: Failed };
type OnAsk = (lane: ResolvedLane, d: Extract<Decision, { kind: "ask" }>) => Promise<Chosen>;

function optionLines(options: AccountOption[]): string[] {
  return options.map((o) => {
    const flag = o.index === 0 ? "--account 1 --wait" : `--account ${o.index}`;
    return `  ${flag}  ${o.label}${o.blocked ? `  [${o.blocked}]` : ""}`;
  });
}

export async function prepareLaunch(req: LaunchRequest, onAsk: OnAsk): Promise<Prepared> {
  const configPath = resolveConfigPath(req.configPath, req.env, req.home);
  const loaded = loadLanes(configPath, req.home);
  if (!loaded.ok) {
    switch (loaded.kind) {
      case "config-invalid":
        return fail([`[invalid] ${loaded.path}: ${loaded.detail}`], 2);
      case "lanes-missing":
        return fail(['run "laneswap sync" first'], 1);
      case "lanes-unreadable":
        return fail([`cannot read ${loaded.path}: ${loaded.detail}`], 1);
      default:
        return fail([`cannot read config ${loaded.path}: ${loaded.detail}`], 1);
    }
  }
  const { config, lanes, stateDir } = loaded;

  const cwd = fs.realpathSync(req.cwd);
  const lane = resolveLane(cwd, lanes.map((c) => ({ ...c, dirs: c.dirs.map(canonicalPath) })));
  // A named account launches its own identity, so only that case may run without a lane.
  if (!lane && !(req.accountName !== undefined && req.agent === "claude")) return fail([`no lane for ${cwd}`], 1);

  try {
    let account: ResolvedAccount;
    let waitForPool: boolean | undefined;
    let note: string | undefined;
    if (req.accountName !== undefined) {
      const known = [...(await identityDirectories(req, config.agentShimBin)).keys()];
      if (!known.includes(req.accountName)) {
        throw new Error(`unknown account ${req.accountName}; known: ${known.join(", ")}`);
      }
      account = { kind: "subscription", identity: req.accountName };
    } else if (!lane) {
      return fail([`no lane for ${cwd}`], 1);
    } else if (req.agent === "opencode" || req.agent === "codex") {
      // opencode and codex ignore the agent-shim account, so they never probe the pool.
      ({ account, note } = pickWithoutProbe(lane, req.accountIndex));
    } else {
      const runner = req.makeRunner(config.agentShimBin);
      const spend = req.spend ?? ((d: string) => spendFor(d, Date.now()));
      const d = await decideAccount(lane, runner, spend, {
        accountIndex: req.accountIndex,
        ignoreBudget: req.ignoreBudget,
      });
      if (d.kind === "go") {
        ({ account, waitForPool } = d);
      } else {
        const c = await onAsk(lane, d);
        if ("stop" in c) return c.stop;
        ({ account, waitForPool } = c);
      }
    }
    const launch = buildLaunch({
      lane,
      agent: req.agent,
      account,
      passthrough: req.passthrough,
      agentShimBin: config.agentShimBin,
      waitForPool,
      pinned: req.accountName !== undefined || req.accountIndex !== undefined,
    });
    return { ok: true, lane, account, launch, stateDir, note };
  } catch (err) {
    return fail([(err as Error).message], 1);
  }
}

async function askUser(
  req: LaunchRequest,
  d: Extract<Decision, { kind: "ask" }>,
  stderr: { write: (s: string) => unknown },
): Promise<Chosen> {
  const stop = (lines: string[]): Chosen => ({ stop: fail(lines, 1) });
  const isTTY = req.isTTY ?? realIsTTY();
  if (!isTTY) return stop([d.reason, ...optionLines(d.options), "no terminal to ask; pass --account <n>"]);

  const ask = req.ask ?? realAsk;
  const cancel = d.options.length + 1;
  stderr.write(`${d.reason}\n`);
  d.options.forEach((o, i) => stderr.write(`  ${i + 1}) ${o.label}${o.blocked ? `  [${o.blocked}]` : ""}\n`));
  stderr.write(`  ${cancel}) cancel\n`);
  for (;;) {
    const answer = (await ask(`choose [${cancel}]: `)).trim();
    if (answer === "" || answer === String(cancel)) return stop([]);
    const o = /^\d+$/.test(answer) ? d.options[Number(answer) - 1] : undefined;
    if (!o) {
      stderr.write(`choose a number from 1 to ${cancel}\n`);
      continue;
    }
    if (o.blocked) {
      stderr.write("that account is over its budget\n");
      continue;
    }
    return o.index === 0 ? { account: o.account, waitForPool: true } : { account: o.account };
  }
}

export async function which(req: LaunchRequest): Promise<{ lines: string[]; exitCode: number }> {
  const p = await prepareLaunch(req, async (lane, d) => ({
    stop: fail([`lane: ${lane.lane}`, `reason: ${d.reason}`, ...optionLines(d.options)], 0),
  }));
  if (!p.ok) return { lines: p.lines, exitCode: p.exitCode };
  const lines = [
    `lane: ${p.lane?.lane ?? "none"}`,
    `account: ${describeAccount(p.account)}`,
    `command: ${describeCommand(p.launch)}`,
  ];
  if (p.note) lines.push(`note: ${p.note}`);
  return { lines, exitCode: 0 };
}

function resumeId(passthrough: string[]): string | undefined {
  const i = passthrough.indexOf("--resume");
  return i >= 0 ? passthrough[i + 1] : undefined;
}

// Resolves to the child's exit code. Errors and notes go to stderr.
export async function run(req: LaunchRequest, spawnFn: SpawnFn = nodeSpawn, stderr = process.stderr): Promise<number> {
  const p = await prepareLaunch(req, (_lane, d) => askUser(req, d, stderr));
  if (!p.ok) {
    for (const l of p.lines) stderr.write(`${l}\n`);
    return p.exitCode;
  }
  if (p.note) stderr.write(`note: ${p.note}\n`);

  // Claude does not record which account resumed a session, so laneswap keeps its own log.
  const resumed = resumeId(req.passthrough);
  // Printed so a resume that opens the wrong transcript can be traced to its folder and command.
  if (resumed) stderr.write(`cwd: ${req.cwd}\ncommand: ${describeCommand(p.launch)}\n`);
  const pinned = req.accountName !== undefined || req.accountIndex !== undefined;
  if (resumed && pinned && p.account.kind === "subscription") {
    try {
      recordLaunch(path.join(p.stateDir, "launches.jsonl"), {
        sessionId: resumed,
        account: p.account.identity,
        at: new Date().toISOString(),
      });
    } catch (err) {
      stderr.write(`note: cannot record launch: ${(err as Error).message}\n`);
    }
  }

  const child = spawnFn(p.launch.cmd, p.launch.args, {
    cwd: req.cwd,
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
