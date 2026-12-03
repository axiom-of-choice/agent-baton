import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { compile } from "../compile/compile.js";
import { CompileError } from "../compile/validate.js";
import { deviceName } from "../device.js";
import { resolveLane } from "../launch/resolve.js";
import { editYaml } from "../manifest/edit.js";
import { loadInput } from "../manifest/load.js";
import { resolvePath } from "../paths.js";
import { type Runner } from "../shim/runner.js";
import { type AccountUsage, readUsage } from "../usage/shim.js";
import { percent } from "../usage/warn.js";
import type { Out } from "./handoff-note.js";
import { loadLanes } from "./lanes.js";
import { loadFailure, renderTable } from "./lanes-list.js";
import { login, type Spawner } from "./login.js";
import { tilde } from "./sessions.js";

export type AddAccountRequest = {
  configPath: string;
  home: string;
  cwd: string;
  name: string;
  lane?: string;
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
  if (req.lane !== undefined) {
    target = plan.lanes.find((c) => c.lane === req.lane);
    if (!target) {
      return {
        lines: [`[error] unknown lane "${req.lane}"; known: ${plan.lanes.map((c) => c.lane).join(", ") || "(none)"}`],
        exitCode: 1,
      };
    }
  } else {
    target = resolveLane(req.cwd, plan.lanes);
    if (!target) {
      return { lines: [`[error] ${req.cwd} is not owned by a lane; pass --lane`], exitCode: 1 };
    }
  }

  for (const c of plan.lanes) {
    for (const a of c.accounts) {
      if (a.kind === "subscription" && a.identity === name) {
        return {
          lines: [`[error] identity "${name}" is already used by lane "${c.lane}"; one lane per account`],
          exitCode: 1,
        };
      }
    }
  }

  const fileName = input.laneFiles[target.lane];
  if (fileName === undefined) {
    return { lines: [`[error] no manifest file for lane "${target.lane}"`], exitCode: 1 };
  }
  const source = resolvePath(input.config.source, { home: req.home, source: req.home });
  const lanesDir = resolvePath(input.config.lanesDir, { home: req.home, source });
  const file = path.join(lanesDir, fileName);

  const lines = [`${req.dryRun ? "[would add]" : "[added]"} subscription ${name} to lane ${target.lane}`];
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
  lines.push('run "laneswap sync" to apply');
  return { lines, exitCode: 0 };
}

export type AccountListRequest = {
  configPath: string;
  home: string;
  lane?: string;
  json: boolean;
  makeRunner: (bin: string) => Runner;
};

type AccountRow = { lane: string; account: string; type: "subscription" | "profile"; fiveHour: string | null; sevenDay: string | null };

const pct = (w: { utilization: number } | undefined): string | null => (w ? percent(w.utilization) : null);

// `laneswap account list`: stored usage only (no --refresh); when agent-shim cannot be read the usage columns stay empty.
export async function listAccounts(req: AccountListRequest): Promise<Out> {
  const loaded = loadLanes(req.configPath, req.home);
  if (!loaded.ok) return loadFailure(loaded);
  const lanes = req.lane === undefined ? loaded.lanes : loaded.lanes.filter((l) => l.lane === req.lane);
  if (req.lane !== undefined && lanes.length === 0) {
    return { lines: [`[error] unknown lane "${req.lane}"; known: ${loaded.lanes.map((l) => l.lane).join(", ") || "(none)"}`], exitCode: 1 };
  }

  let byIdentity = new Map<string, AccountUsage>();
  if (lanes.some((l) => l.accounts.some((a) => a.kind === "subscription"))) {
    try {
      const all = await readUsage(req.makeRunner(loaded.config.agentShimBin), {});
      byIdentity = new Map(all.map((u) => [u.identity, u]));
    } catch {
      // Usage is optional here; the table still lists the accounts.
    }
  }

  const rows = lanes.flatMap((l) =>
    l.accounts.map((a): AccountRow => {
      if (a.kind === "profile") return { lane: l.lane, account: tilde(a.configDir, req.home), type: "profile", fiveHour: null, sevenDay: null };
      const u = byIdentity.get(a.identity);
      return { lane: l.lane, account: a.identity, type: "subscription", fiveHour: pct(u?.fiveHour), sevenDay: pct(u?.sevenDay) };
    }),
  );
  if (req.json) return { lines: [JSON.stringify(rows)], exitCode: 0 };
  const table = rows.map((r) => [r.lane, r.account, r.type, r.fiveHour ?? "", r.sevenDay ?? ""]);
  return { lines: renderTable(["lane", "account", "type", "5h", "7d"], table), exitCode: 0 };
}

export type RemoveAccountRequest = { configPath: string; home: string; name: string; lane: string; device?: string };

// Drops the entry from the lane's YAML. The agent-shim identity stays; `laneswap sync` applies the change.
export function removeAccount(req: RemoveAccountRequest): Out {
  let input;
  try {
    input = loadInput({ configPath: req.configPath, home: req.home, device: req.device ?? deviceName(process.env) });
  } catch (err) {
    return { lines: [`[error] ${(err as Error).message}`], exitCode: 1 };
  }
  const fileName = input.laneFiles[req.lane];
  if (fileName === undefined) {
    return { lines: [`[error] unknown lane "${req.lane}"; known: ${Object.keys(input.laneFiles).join(", ") || "(none)"}`], exitCode: 1 };
  }
  const source = resolvePath(input.config.source, { home: req.home, source: req.home });
  const lanesDir = resolvePath(input.config.lanesDir, { home: req.home, source });
  const file = path.join(lanesDir, fileName);

  let problem: string | undefined;
  try {
    editYaml(file, (doc) => {
      const accounts = doc.get("accounts");
      if (!YAML.isSeq(accounts)) {
        problem = `"accounts:" in ${file} is not a list`;
        return false;
      }
      const index = accounts.items.findIndex((item) => {
        const entry = YAML.isMap(item) ? (item.toJSON() as Record<string, unknown>) : undefined;
        return entry?.subscription === req.name || entry?.profile === req.name;
      });
      if (index === -1) {
        problem = `lane "${req.lane}" has no account "${req.name}"`;
        return false;
      }
      if (accounts.items.length === 1) {
        problem = "a lane needs at least one account";
        return false;
      }
      accounts.delete(index);
      return true;
    });
  } catch (err) {
    return { lines: [`[error] ${(err as Error).message}`], exitCode: 1 };
  }
  if (problem !== undefined) return { lines: [`[error] ${problem}`], exitCode: 1 };
  return { lines: [`[removed] ${req.name} from lane ${req.lane}`, "run laneswap sync to apply"], exitCode: 0 };
}
