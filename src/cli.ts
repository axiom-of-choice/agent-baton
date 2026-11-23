#!/usr/bin/env node
import { realpathSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { type Mode, resolveConfigPath, runCommand } from "./commands/sync.js";
import { VERSION } from "./version.js";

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

export function buildProgram(): Command {
  const program = new Command();
  program.name("baton").description("Per-client profiles for Claude Code and opencode").version(VERSION);
  addApplyCommand(program, "sync", "sync", "apply the manifests: write files and configure agent-shim");
  addApplyCommand(program, "check", "check", "report what sync would change, without changing anything");
  return program;
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  await buildProgram().parseAsync(process.argv);
}
