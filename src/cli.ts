#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { VERSION } from "./version.js";

export function buildProgram(): Command {
  const program = new Command();
  program.name("baton").description("Per-client profiles for Claude Code and opencode").version(VERSION);
  return program;
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  await buildProgram().parseAsync(process.argv);
}
