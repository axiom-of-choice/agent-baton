#!/usr/bin/env node
import fs, { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type ChildProcess, type SpawnOptions, spawn as nodeSpawn } from "node:child_process";
import { Command, InvalidArgumentError, Option } from "commander";
import { type Mode, resolveConfigPath, runCommand } from "./commands/sync.js";
import { type Agent, run, type SpawnFn, which } from "./commands/run.js";
import { listLines, readNotes, showNote } from "./commands/handoff.js";
import { stateDir } from "../plugin/baton/scripts/lib.mjs";
import { realRunner, type Runner } from "./shim/runner.js";
import { VERSION } from "./version.js";

export type CliDeps = {
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  makeRunner: (bin: string) => Runner;
  spawn: SpawnFn;
};

function defaultDeps(): CliDeps {
  return {
    cwd: process.cwd(),
    home: os.homedir(),
    env: process.env,
    makeRunner: realRunner,
    spawn: (cmd: string, args: string[], opts: SpawnOptions): ChildProcess => nodeSpawn(cmd, args, opts),
  };
}

function addApplyCommand(program: Command, name: string, mode: Mode, description: string): void {
  program
    .command(name)
    .description(description)
    .option("--config <path>", "config file (default: $BATON_CONFIG or ~/.config/baton/config.yaml)")
    .action(async (opts: { config?: string }) => {
      const home = os.homedir();
      const out = await runCommand({
        mode,
        configPath: resolveConfigPath(opts.config, process.env, home),
        home,
      });
      for (const line of out.lines) console.log(line);
      process.exitCode = out.exitCode;
    });
}

function parseAccount(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("must be a 1-based account number");
  return n;
}

function addLaunchCommand(program: Command, name: string, description: string, deps: CliDeps, isRun: boolean): void {
  const cmd = program
    .command(name)
    .description(description)
    .addOption(new Option("--agent <agent>", "agent to launch").choices(["claude", "opencode"]).default("claude"))
    .option("--account <n>", "use account n (1-based) without checking the pool", parseAccount)
    .option("--config <path>", "config file (default: $BATON_CONFIG or ~/.config/baton/config.yaml)");
  if (isRun) cmd.allowUnknownOption().usage("[options] [-- <agent args>]");

  cmd.action(async (opts: { agent: Agent; account?: number; config?: string }, self: Command) => {
    const req = {
      cwd: deps.cwd,
      home: deps.home,
      env: deps.env,
      configPath: opts.config,
      agent: opts.agent,
      accountIndex: opts.account,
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

function addHandoffCommand(program: Command, deps: CliDeps): void {
  const handoff = program
    .command("handoff")
    .description("list and show the handoff notes left when a session hits a usage limit");
  const root = stateDir(deps.env, deps.home);
  handoff
    .command("list")
    .description("list handoff notes, newest first")
    .action(() => {
      for (const line of listLines(readNotes(root))) console.log(line);
    });
  handoff
    .command("show")
    .description("print the note pickNote would use for a folder, without consuming it")
    .option("--cwd <dir>", "folder to look up (default: current directory)")
    .action((opts: { cwd?: string }) => {
      const cwd = opts.cwd ? fs.realpathSync(path.resolve(deps.cwd, opts.cwd)) : deps.cwd;
      const out = showNote(readNotes(root), cwd, Date.now());
      for (const line of out.lines) (out.exitCode === 0 ? console.log : console.error)(line);
      process.exitCode = out.exitCode;
    });
}

export function buildProgram(overrides: Partial<CliDeps> = {}): Command {
  const deps = { ...defaultDeps(), ...overrides };
  const program = new Command();
  program.name("baton").description("Per-client profiles for Claude Code and opencode").version(VERSION);
  addApplyCommand(program, "sync", "sync", "apply the manifests: write files and configure agent-shim");
  addApplyCommand(program, "check", "check", "report what sync would change, without changing anything");
  addLaunchCommand(program, "run", "launch the agent for the client that owns this directory", deps, true);
  addLaunchCommand(program, "which", "show the agent, account and command that run would use", deps, false);
  addHandoffCommand(program, deps);
  return program;
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  await buildProgram().parseAsync(process.argv);
}
