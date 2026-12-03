#!/usr/bin/env node
import fs, { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type ChildProcess, type SpawnOptions, spawn as nodeSpawn } from "node:child_process";
import { Command, InvalidArgumentError, Option } from "commander";
import { deviceName } from "./device.js";
import { ConfigMigrationError, type Mode, resolveConfigPath, runCommand } from "./commands/sync.js";
import { importSessions } from "./commands/import-sessions.js";
import { runSessions, type StoreOptions } from "./commands/sessions.js";
import type { Store } from "./sessions/store.js";
import { resume } from "./commands/resume.js";
import { login, type Spawner } from "./commands/login.js";
import { addAccount, listAccounts, removeAccount } from "./commands/account.js";
import { lanesList } from "./commands/lanes-list.js";
import { laneAdd } from "./commands/lane-add.js";
import { runConfig } from "./commands/config.js";
import { sessionsLog, status } from "./commands/status.js";
import { doctor } from "./commands/doctor.js";
import { instructions } from "./commands/instructions.js";
import { type Agent, run, type SpawnFn, which } from "./commands/run.js";
import { handoffNote } from "./commands/handoff-note.js";
import { pickup } from "./commands/pickup.js";
import { usage, usageCheck } from "./commands/usage.js";
import { type HookIo, handoffRead, readProcessStdin, startBackgroundSessionSync, stoppedForFolder } from "./handoff/hooks.js";
import { renderStopped } from "./handoff/render.js";
import { realRunner, type Runner } from "./shim/runner.js";
import { autoSyncWarning, runAutoSync } from "./sessions/autosync.js";
import { VERSION } from "./version.js";

export type CliDeps = {
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  makeRunner: (bin: string) => Runner;
  spawn: SpawnFn;
  spawner?: Spawner;
  stdin: () => Promise<string>;
  makeStore?: (o: StoreOptions) => Store;
  now?: () => Date;
  // Default to the real process; tests inject them.
  platform?: NodeJS.Platform;
  uid?: number;
  execPath?: string;
  argv1?: string;
};

function defaultDeps(): CliDeps {
  return {
    cwd: process.cwd(),
    home: os.homedir(),
    env: process.env,
    makeRunner: realRunner,
    stdin: readProcessStdin,
    spawn: (cmd: string, args: string[], opts: SpawnOptions): ChildProcess => nodeSpawn(cmd, args, opts),
  };
}

function addApplyCommand(program: Command, name: string, mode: Mode, description: string, deps: CliDeps): void {
  const cmd = program
    .command(name)
    .description(description)
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)");
  if (mode === "sync") cmd.option("--prune", "also remove laneswap-* agent-shim pools and profiles (and their rules) that no lane produces");
  cmd.action(async (opts: { config?: string; prune?: boolean }) => {
    const home = deps.home;
    const configPath = resolveConfigPath(opts.config, deps.env, home);
    const out = await runCommand({ mode, configPath, home, prune: opts.prune });
    for (const line of out.lines) console.log(line);
    if (mode === "sync") {
      const warning = autoSyncWarning({ configPath, home, platform: deps.platform ?? process.platform });
      if (warning !== undefined) console.log(warning);
    }
    process.exitCode = out.exitCode;
  });
}

// A number is a 1-based account index; anything else is an agent-shim identity name.
function parseAccount(value: string): number | string {
  if (!/^-?\d+(\.\d+)?$/.test(value)) return value;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("must be a 1-based account number");
  return n;
}

function parseDays(value: string): number {
  const n = Number(value);
  if (!(n > 0)) throw new InvalidArgumentError("must be a positive number of days");
  return n;
}

function parseLines(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("must be a positive whole number");
  return n;
}

function addLaunchCommand(program: Command, name: string, description: string, deps: CliDeps, isRun: boolean): void {
  const cmd = program
    .command(name)
    .description(description)
    .addOption(new Option("--agent <agent>", "agent to launch").choices(["claude", "opencode", "codex"]).default("claude"))
    .option("--account <n>", "account number or agent-shim identity name", parseAccount)
    .option("--ignore-budget", "with --account, use a profile even if it is over its budget")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)");
  if (isRun) cmd.allowUnknownOption().usage("[options] [-- <agent args>]");

  cmd.action(async (opts: { agent: Agent; account?: number | string; config?: string; ignoreBudget?: boolean }, self: Command) => {
    const req = {
      cwd: deps.cwd,
      home: deps.home,
      env: deps.env,
      configPath: opts.config,
      agent: opts.agent,
      accountIndex: typeof opts.account === "number" ? opts.account : undefined,
      accountName: typeof opts.account === "string" ? opts.account : undefined,
      ignoreBudget: opts.ignoreBudget,
      passthrough: self.args,
      makeRunner: deps.makeRunner,
    };
    if (isRun) {
      process.exitCode = await run(req, deps.spawn);
      return;
    }
    const out = await which(req);
    for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
    process.exitCode = out.exitCode;
  });
}

function makeHookIo(deps: CliDeps): HookIo {
  return {
    stdin: deps.stdin,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: deps.env,
    home: deps.home,
    now: deps.now ?? (() => new Date()),
    configPath: resolveConfigPath(undefined, deps.env, deps.home),
    makeRunner: deps.makeRunner,
  };
}

function addUsageCommand(program: Command, deps: CliDeps): void {
  const cmd = program
    .command("usage")
    .description("show the 5-hour and 7-day usage of every account (subcommand: check)")
    .option("--refresh", "ask Anthropic for fresh numbers (rate-limited; default: the last stored ones)")
    .option("--json", "print the rows as JSON")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (opts: { refresh?: boolean; json?: boolean; config?: string }) => {
      const out = await usage({
        home: deps.home,
        env: deps.env,
        configPath: opts.config,
        refresh: opts.refresh === true,
        json: opts.json === true,
        makeRunner: deps.makeRunner,
        now: deps.now ?? (() => new Date()),
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  cmd
    .command("check")
    .description("UserPromptSubmit hook: warn once per session when the account nears its limit")
    .action(() => usageCheck(makeHookIo(deps)));
}

function addHandoffCommand(program: Command, deps: CliDeps): void {
  const handoff = program
    .command("handoff")
    .description("write a handoff note for the next agent (subcommands: show, read)")
    .addOption(new Option("--reason <reason>", "why the note is written").choices(["limit", "manual"]).default("manual"))
    .option("--note <file>", "text file to include as the agent's own note")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (opts: { reason: "limit" | "manual"; note?: string; config?: string }) => {
      const out = await handoffNote({
        cwd: deps.cwd,
        home: deps.home,
        env: deps.env,
        configPath: opts.config,
        reason: opts.reason,
        noteFile: opts.note,
        makeRunner: deps.makeRunner,
        now: deps.now ?? (() => new Date()),
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  const hookIo = (): HookIo => makeHookIo(deps);
  handoff
    .command("show")
    .description("print the stopped sessions in a folder, without changing anything")
    .option("--cwd <dir>", "folder to look up (default: current directory)")
    .action(async (opts: { cwd?: string }) => {
      const cwd = opts.cwd ? fs.realpathSync(path.resolve(deps.cwd, opts.cwd)) : deps.cwd;
      const text = renderStopped(await stoppedForFolder(hookIo(), cwd));
      if (text === "") {
        console.error(`no stopped sessions for ${cwd}`);
        process.exitCode = 1;
        return;
      }
      console.log(text);
    });
  handoff
    .command("read")
    .description("SessionStart hook: print the pending note for the payload's folder and mark it consumed")
    .action(() => handoffRead(hookIo()));
}

function addPickupCommand(program: Command, deps: CliDeps): void {
  program
    .command("pickup")
    .description("continue the work of the latest handoff note in another agent")
    .addOption(new Option("--to <agent>", "agent to continue in").choices(["claude", "opencode", "codex"]).default("claude"))
    .option("--note <path>", "note to read (default: the lane's HANDOFF-latest.md)")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .addOption(new Option("--dry-run", "print the launch without starting the agent").hideHelp())
    .action(async (opts: { to: Agent; note?: string; config?: string; dryRun?: boolean }) => {
      const out = await pickup(
        {
          cwd: deps.cwd,
          home: deps.home,
          env: deps.env,
          configPath: opts.config,
          agent: opts.to,
          noteFile: opts.note,
          dryRun: opts.dryRun === true,
          makeRunner: deps.makeRunner,
        },
        deps.spawn,
      );
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
}

function addImportSessionsCommand(program: Command, deps: CliDeps): void {
  program
    .command("import-sessions")
    .description("copy a lane's transcripts from an old profile into the folder its laneswap account uses")
    .requiredOption("--from <configDir>", "old Claude config directory (read only)")
    .option("--lane <name>", "lane (default: the one that owns the current directory)")
    .option("--dry-run", "show what would be copied, without writing")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (opts: { from: string; lane?: string; dryRun?: boolean; config?: string }) => {
      const out = await importSessions({
        cwd: deps.cwd,
        home: deps.home,
        configPath: resolveConfigPath(opts.config, deps.env, deps.home),
        from: path.resolve(deps.cwd, opts.from),
        lane: opts.lane,
        dryRun: opts.dryRun === true,
        makeRunner: deps.makeRunner,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
}

function addSessionsCommand(program: Command, deps: CliDeps): void {
  const sessions = program.command("sessions").description("sync Claude session transcripts between Macs through an encrypted bucket");
  const add = (name: string, description: string, withFlags: boolean) => {
    const cmd = sessions
      .command(name)
      .description(description)
      .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)");
    if (withFlags) {
      cmd.option("--dry-run", "show what would change, without writing").option("--quiet", "print only conflicts and errors")
        .option("--timestamp", "start every output line with the time (for log files)");
    }
    if (name === "sync") cmd.option("--session <id>", "sync only this session (its transcript and subagent files)");
    cmd.action(async (opts: { config?: string; dryRun?: boolean; quiet?: boolean; timestamp?: boolean; session?: string }) => {
      const out = await runSessions({
        sub: name as "init" | "sync" | "status",
        home: deps.home,
        env: deps.env,
        configPath: opts.config,
        dryRun: opts.dryRun,
        quiet: opts.quiet,
        timestamp: opts.timestamp,
        sessionId: opts.session,
        makeStore: deps.makeStore,
        now: deps.now,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  };
  add("init", "create the age key for the bucket (never overwrites)", false);
  add("sync", "upload and download session transcripts", true);
  add("status", "show mode, roots and counts", false);
  sessions
    .command("sync-detached", { hidden: true })
    .description("SessionEnd hook: start a background sync and return at once")
    .action(() => {
      startBackgroundSessionSync({
        ...makeHookIo(deps),
        spawn: deps.spawn,
        execPath: deps.execPath,
        argv1: deps.argv1,
      });
    });
  const autoSync = sessions
    .command("auto-sync")
    .description("run the session sync every sessions.autoSync minutes with a macOS LaunchAgent");
  for (const [action, description] of [
    ["install", "write and load the LaunchAgent"],
    ["uninstall", "unload and delete the LaunchAgent, and remove sessions.autoSync from the config"],
    ["status", "show whether the LaunchAgent is installed and loaded"],
  ] as const) {
    const cmd = autoSync
      .command(action)
      .description(description)
      .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)");
    if (action === "install") {
      cmd.option("--every <minutes>m", "interval, for example 15m; saved as sessions.autoSync in the config");
    }
    cmd.action(async (opts: { config?: string; every?: string }) => {
      const script = deps.argv1 ?? process.argv[1];
      const out = await runAutoSync({
        action,
        home: deps.home,
        env: deps.env,
        configPath: resolveConfigPath(opts.config, deps.env, deps.home),
        platform: deps.platform ?? process.platform,
        uid: deps.uid ?? process.getuid?.() ?? 0,
        nodePath: deps.execPath ?? process.execPath,
        cliPath: script ? realpathSync(script) : "",
        launchctl: deps.makeRunner("launchctl"),
        every: opts.every,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  }
  sessions
    .command("log")
    .description("print the end of the auto-sync log (<stateDir>/sessions-sync.log)")
    .option("-n, --lines <n>", "how many lines to print", parseLines, 40)
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action((opts: { lines: number; config?: string }) => {
      const out = sessionsLog({ configPath: resolveConfigPath(opts.config, deps.env, deps.home), home: deps.home, lines: opts.lines });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  sessions
    .command("switch")
    .description("list a session's branches, or choose which one claude continues")
    .argument("<session-id>", "session id (the transcript file name without .jsonl)")
    .option("--to <n>", "make branch <n> the one claude continues", (v) => Number(v))
    .option("--root <profile>", "profile folder to look in, when the id exists in more than one")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (sessionId: string, opts: { config?: string; to?: number; root?: string }) => {
      const out = await runSessions({
        sub: "switch",
        home: deps.home,
        env: deps.env,
        configPath: opts.config,
        sessionId,
        to: opts.to,
        root: opts.root,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  sessions
    .command("list")
    .description("list sessions of every profile with their account, newest first")
    .option("--days <n>", "only sessions touched in the last n days", parseDays, 14)
    .option("--stopped", "only sessions that stopped on a usage limit")
    .option("--here", "only sessions that ran in the current directory or below it")
    .option("--all", "include subagent worktree sessions")
    .option("--json", "print the full records as JSON")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (opts: { days: number; stopped?: boolean; here?: boolean; all?: boolean; json?: boolean; config?: string }) => {
      const out = await runSessions({
        sub: "list",
        home: deps.home,
        env: deps.env,
        configPath: opts.config,
        cwd: deps.cwd,
        makeRunner: deps.makeRunner,
        now: deps.now,
        days: opts.days,
        stopped: opts.stopped,
        all: opts.all,
        here: opts.here,
        json: opts.json,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  sessions
    .command("forget")
    .description("stop syncing a session: mark it forgotten in the bucket and move its local files to <stateDir>/forgotten")
    .argument("<session-id>", "full session id (the transcript file name without .jsonl)")
    .option("--yes", "do not ask for confirmation")
    .option("--dry-run", "list the files, without changing anything")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (sessionId: string, opts: { config?: string; yes?: boolean; dryRun?: boolean }) => {
      const out = await runSessions({
        sub: "forget",
        home: deps.home,
        env: deps.env,
        configPath: opts.config,
        sessionId,
        yes: opts.yes,
        dryRun: opts.dryRun,
        makeStore: deps.makeStore,
        now: deps.now,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  sessions
    .command("backfill-devices")
    .description("one-time: record which Mac first uploaded entries made before devices were tracked; run it on the Mac that never downloaded the other Mac's uploads")
    .requiredOption("--others <device>", "device name (as laneswap device prints it) of the Mac whose uploads are not on this one")
    .option("--dry-run", "print the counts, without writing")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (opts: { others: string; config?: string; dryRun?: boolean }) => {
      const out = await runSessions({
        sub: "backfill-devices",
        home: deps.home,
        env: deps.env,
        configPath: opts.config,
        others: opts.others,
        dryRun: opts.dryRun,
        makeStore: deps.makeStore,
        now: deps.now,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  sessions
    .command("syncthing-setup")
    .description("move each profile's projects folder into the Syncthing folder and leave a symlink")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .option("--dry-run", "show what would change, without writing")
    .option("--switch", "set aside the bucket-mode state file (.bak) and continue")
    .action(async (opts: { config?: string; dryRun?: boolean; switch?: boolean }) => {
      const out = await runSessions({
        sub: "syncthing-setup",
        home: deps.home,
        env: deps.env,
        configPath: opts.config,
        dryRun: opts.dryRun,
        switch: opts.switch,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
}

function addResumeCommand(program: Command, deps: CliDeps): void {
  program
    .command("resume")
    .description("pick a session and an account, and continue it from the right folder")
    .argument("[text]", "only sessions whose title, first message or folder contains this")
    .option("--account <name>", "agent-shim identity to continue with (default: ask)")
    .option("--days <n>", "only sessions touched in the last n days", parseDays, 14)
    .option("--yes", "do not ask when the session is open in another window")
    .option("--no-sync", "do not sync the chosen session with the bucket first")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (text: string | undefined, opts: { account?: string; days: number; yes?: boolean; sync: boolean; config?: string }) => {
      process.exitCode = await resume({
        cwd: deps.cwd,
        home: deps.home,
        env: deps.env,
        configPath: opts.config,
        text,
        account: opts.account,
        days: opts.days,
        yes: opts.yes,
        noSync: !opts.sync,
        makeStore: deps.makeStore,
        makeRunner: deps.makeRunner,
        spawn: deps.spawn,
        now: deps.now,
      });
    });
}

function addConfigCommand(program: Command, deps: CliDeps): void {
  const config = program.command("config").description("read and edit the global config file (comments are kept)");
  const configOption = ["--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)"] as const;
  const finish = (opts: { config?: string }, req: { action: "get" | "set" | "unset" | "path"; key?: string; value?: string }) => {
    const out = runConfig({ ...req, configPath: resolveConfigPath(opts.config, deps.env, deps.home) });
    for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
    process.exitCode = out.exitCode;
  };
  config
    .command("path")
    .description("print the config file path, and where it points when it is a symlink")
    .option(...configOption)
    .action((opts: { config?: string }) => finish(opts, { action: "path" }));
  config
    .command("get")
    .description("print a value with the schema defaults applied")
    .argument("<key>", "dotted key, for example sessions.autoSync")
    .option(...configOption)
    .action((key: string, opts: { config?: string }) => finish(opts, { action: "get", key }));
  config
    .command("set")
    .description("set a value; it is checked against the schema and rolled back if invalid")
    .argument("<key>", "dotted key, for example usageWarnAt")
    .argument("<value>", "YAML scalar: 0.5 is a number, true a boolean, 15m text")
    .option(...configOption)
    .action((key: string, value: string, opts: { config?: string }) => finish(opts, { action: "set", key, value }));
  config
    .command("unset")
    .description("remove a key from the config file")
    .argument("<key>", "dotted key, for example sessions.autoSync")
    .option(...configOption)
    .action((key: string, opts: { config?: string }) => finish(opts, { action: "unset", key }));
}

export function buildProgram(overrides: Partial<CliDeps> = {}): Command {
  const deps = { ...defaultDeps(), ...overrides };
  const program = new Command();
  program.name("laneswap").description("Per-folder accounts for Claude Code, Codex and opencode: switch to the next account at the usage limit, warn before it, hand work between agents, and sync sessions between Macs.").version(VERSION);
  program
    .command("device")
    .description("print the device name used to pick per-device folders")
    .action(() => console.log(deviceName(deps.env)));
  addApplyCommand(program, "sync", "sync", "apply the manifests: write files and configure agent-shim", deps);
  program
    .command("login")
    .description("add missing agent-shim identities and sign in to accounts")
    .argument("[account]", "subscription name or profile folder to sign in again (default: everything missing)")
    .addOption(new Option("--agent <agent>", "sign in only this agent (default: both)").choices(["claude", "codex"]))
    .option("--lane <lane>", "with --agent codex, sign in only this lane")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (account: string | undefined, opts: { config?: string; agent?: "claude" | "codex"; lane?: string }) => {
      const out = await login({
        configPath: resolveConfigPath(opts.config, deps.env, deps.home),
        home: deps.home,
        account,
        agent: opts.agent,
        lane: opts.lane,
        makeRunner: deps.makeRunner,
        spawner: deps.spawner,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  const account = program.command("account").description("add, list or remove the accounts of a lane");
  account
    .command("add")
    .description("add a new subscription (agent-shim identity) to a lane and sign in to it")
    .argument("<name>", "subscription name (lowercase, digits, hyphen)")
    .option("--lane <name>", "lane to add the account to (default: the one that owns this directory)")
    .option("--dry-run", "show the manifest change, without writing or logging in")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (name: string, opts: { lane?: string; dryRun?: boolean; config?: string }) => {
      const out = await addAccount({
        configPath: resolveConfigPath(opts.config, deps.env, deps.home),
        home: deps.home,
        cwd: deps.cwd,
        name,
        lane: opts.lane,
        dryRun: opts.dryRun === true,
        makeRunner: deps.makeRunner,
        spawner: deps.spawner,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  account
    .command("list")
    .description("list the accounts of every lane, with the stored 5-hour and 7-day usage")
    .option("--lane <name>", "only this lane")
    .option("--json", "print the rows as JSON")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (opts: { lane?: string; json?: boolean; config?: string }) => {
      const out = await listAccounts({
        configPath: resolveConfigPath(opts.config, deps.env, deps.home),
        home: deps.home,
        lane: opts.lane,
        json: opts.json === true,
        makeRunner: deps.makeRunner,
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  account
    .command("remove")
    .description("remove an account from a lane's manifest (the agent-shim identity is kept)")
    .argument("<name>", "subscription name or profile path, as written in the manifest")
    .requiredOption("--lane <name>", "lane to remove the account from")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action((name: string, opts: { lane: string; config?: string }) => {
      const out = removeAccount({ configPath: resolveConfigPath(opts.config, deps.env, deps.home), home: deps.home, name, lane: opts.lane });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  const lane = program.command("lane").description("create a lane");
  lane
    .command("add")
    .description("write a new lane manifest in the lanes folder (never overwrites)")
    .argument("<name>", "lane name (lowercase, digits, hyphen)")
    .requiredOption("--dir <path...>", "folder the lane owns (repeatable)")
    .option("--agent <agent...>", "claude, codex or opencode (repeatable; default: claude)")
    .option("--account <subscription...>", "subscription (agent-shim identity) to use (repeatable)")
    .option("--profile <configDir...>", "profile folder to use as an account (repeatable)")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action((name: string, opts: { dir: string[]; agent?: string[]; account?: string[]; profile?: string[]; config?: string }) => {
      const out = laneAdd({
        configPath: resolveConfigPath(opts.config, deps.env, deps.home),
        home: deps.home,
        name,
        dirs: opts.dir,
        agents: opts.agent ?? [],
        subscriptions: opts.account ?? [],
        profiles: opts.profile ?? [],
      });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  program
    .command("lanes")
    .description("list the lanes with their agents, accounts, folders on this device and pool")
    .option("--json", "print the rows as JSON")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action((opts: { json?: boolean; config?: string }) => {
      const out = lanesList({ configPath: resolveConfigPath(opts.config, deps.env, deps.home), home: deps.home, json: opts.json === true });
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  program
    .command("status")
    .description("show the lane, account, usage, handoff note and session sync state for this directory")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .action(async (opts: { config?: string }) => {
      const out = await status({
        cwd: deps.cwd,
        home: deps.home,
        env: deps.env,
        configPath: opts.config,
        makeRunner: deps.makeRunner,
        platform: deps.platform ?? process.platform,
        uid: deps.uid ?? process.getuid?.() ?? 0,
      });
      for (const line of out.lines) console.log(line);
      process.exitCode = out.exitCode;
    });
  program
    .command("doctor")
    .description("check the setup: config, agent-shim, identities, secrets, bucket, auto-sync and plugin")
    .option("--config <path>", "config file (default: $LANESWAP_CONFIG or ~/.config/laneswap/config.yaml)")
    .option("--offline", "skip the bucket check, the only one that uses the network")
    .action(async (opts: { config?: string; offline?: boolean }) => {
      const out = await doctor({
        configPath: resolveConfigPath(opts.config, deps.env, deps.home),
        home: deps.home,
        env: deps.env,
        makeRunner: deps.makeRunner,
        platform: deps.platform ?? process.platform,
        uid: deps.uid ?? process.getuid?.() ?? 0,
        offline: opts.offline,
        makeStore: deps.makeStore,
      });
      for (const line of out.lines) console.log(line);
      process.exitCode = out.exitCode;
    });
  addApplyCommand(program, "check", "check", "report what sync would change, without changing anything", deps);
  addLaunchCommand(program, "run", "launch the agent for the lane that owns this directory", deps, true);
  addLaunchCommand(program, "which", "show the agent, account and command that run would use", deps, false);
  addHandoffCommand(program, deps);
  addPickupCommand(program, deps);
  addUsageCommand(program, deps);
  addImportSessionsCommand(program, deps);
  addSessionsCommand(program, deps);
  addResumeCommand(program, deps);
  addConfigCommand(program, deps);
  program
    .command("instructions")
    .description("step-by-step guides: recovering a session, setting up another Mac")
    .argument("[topic]", "guide to print (default: list them)")
    .action((topic: string | undefined) => {
      const out = instructions(topic);
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
  program.addHelpText("after", "\nStep-by-step guides: laneswap instructions");
  return program;
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    await buildProgram().parseAsync(process.argv);
  } catch (err) {
    if (!(err instanceof ConfigMigrationError)) throw err;
    console.error(`laneswap: ${err.message}`);
    process.exitCode = 2;
  }
}
