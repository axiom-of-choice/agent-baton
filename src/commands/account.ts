import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { compile } from "../compile/compile.js";
import { CompileError } from "../compile/validate.js";
import { deviceName } from "../device.js";
import { resolveClient } from "../launch/resolve.js";
import { loadInput } from "../manifest/load.js";
import { resolvePath } from "../paths.js";
import { type Runner } from "../shim/runner.js";
import { login, type Spawner } from "./login.js";

export type AddAccountRequest = {
  configPath: string;
  home: string;
  cwd: string;
  name: string;
  client?: string;
  device?: string;
  dryRun?: boolean;
  makeRunner?: (bin: string) => Runner;
  spawner?: Spawner;
  log?: (line: string) => void;
};

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

// Adds `subscription: <name>` as the last entry of `accounts`; comments and other keys survive.
function appendSubscription(file: string, name: string): void {
  const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
  const firstError = doc.errors[0];
  if (firstError) throw new Error(firstError.message);
  const accounts = doc.get("accounts");
  if (accounts === undefined) throw new Error(`no "accounts:" key in ${file}`);
  if (!YAML.isSeq(accounts)) throw new Error(`"accounts:" in ${file} is not a list`);
  doc.addIn(["accounts"], { subscription: name });
  fs.writeFileSync(file, doc.toString());
}

export async function addAccount(req: AddAccountRequest): Promise<{ lines: string[]; exitCode: number }> {
  const name = req.name;
  if (!NAME_RE.test(name)) {
    return { lines: [`[error] account name "${name}" must match ${NAME_RE} (lowercase, digits, hyphen)`], exitCode: 1 };
  }

  let input;
  let plan;
  try {
    input = loadInput({ configPath: req.configPath, home: req.home, device: req.device ?? deviceName(process.env) });
    plan = compile(input);
  } catch (err) {
    if (err instanceof CompileError) return { lines: err.problems.map((p) => `[invalid] ${p}`), exitCode: 2 };
    throw err;
  }

  let target;
  if (req.client !== undefined) {
    target = plan.clients.find((c) => c.client === req.client);
    if (!target) {
      return {
        lines: [`[error] unknown client "${req.client}"; known: ${plan.clients.map((c) => c.client).join(", ") || "(none)"}`],
        exitCode: 1,
      };
    }
  } else {
    target = resolveClient(req.cwd, plan.clients);
    if (!target) {
      return { lines: [`[error] ${req.cwd} is not owned by a client; pass --client`], exitCode: 1 };
    }
  }

  for (const c of plan.clients) {
    for (const a of c.accounts) {
      if (a.kind === "subscription" && a.identity === name) {
        return {
          lines: [`[error] identity "${name}" is already used by client "${c.client}"; one client per account`],
          exitCode: 1,
        };
      }
    }
  }

  const fileName = input.clientFiles[target.client];
  if (fileName === undefined) {
    return { lines: [`[error] no manifest file for client "${target.client}"`], exitCode: 1 };
  }
  const source = resolvePath(input.config.source, { home: req.home, source: req.home });
  const clientsDir = resolvePath(input.config.clientsDir, { home: req.home, source });
  const file = path.join(clientsDir, fileName);

  const lines = [`${req.dryRun ? "[would add]" : "[added]"} subscription ${name} to client ${target.client}`];
  if (req.dryRun) return { lines, exitCode: 0 };

  try {
    appendSubscription(file, name);
  } catch (err) {
    return { lines: [`[error] ${(err as Error).message}`], exitCode: 1 };
  }

  const out = await login({
    configPath: req.configPath,
    home: req.home,
    account: name,
    makeRunner: req.makeRunner,
    spawner: req.spawner,
    log: req.log,
  });
  lines.push(...out.lines);
  if (out.exitCode !== 0) return { lines, exitCode: out.exitCode };
  lines.push('run "baton sync" to apply');
  return { lines, exitCode: 0 };
}
