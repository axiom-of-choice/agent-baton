import { spawn } from "node:child_process";
import path from "node:path";
import { compile } from "../compile/compile.js";
import { CompileError } from "../compile/validate.js";
import { deviceName } from "../device.js";
import { loadInput } from "../manifest/load.js";
import { resolvePath } from "../paths.js";
import { type Runner, type RunResult, realRunner } from "../shim/runner.js";
import { listIdentities } from "./sync.js";

// Runs a program with extra environment variables. `capture` collects output; `interactive`
// hands the terminal to the child (the user finishes OAuth in the browser) and returns its exit code.
export interface Spawner {
  capture(cmd: string, args: string[], env: Record<string, string>): Promise<RunResult>;
  interactive(cmd: string, args: string[], env: Record<string, string>): Promise<number>;
}

export const realSpawner: Spawner = {
  capture(cmd, args, env) {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      child.on("error", (err) => resolve({ code: 127, stdout, stderr: stderr + String(err) }));
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
  },
  interactive(cmd, args, env) {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { stdio: "inherit", env: { ...process.env, ...env } });
      child.on("error", () => resolve(127));
      child.on("close", (code) => resolve(code ?? 1));
    });
  },
};

export type LoginRequest = {
  configPath: string;
  home: string;
  account?: string;
  device?: string;
  makeRunner?: (bin: string) => Runner;
  spawner?: Spawner;
  log?: (line: string) => void;
};

type Target = { kind: "subscription"; name: string } | { kind: "profile"; name: string };

export async function login(req: LoginRequest): Promise<{ lines: string[]; exitCode: number }> {
  const { home } = req;
  const targets: Target[] = [];
  let bin: string;
  try {
    const input = loadInput({ configPath: req.configPath, home, device: req.device ?? deviceName(process.env) });
    const plan = compile(input);
    bin = input.config.agentShimBin;
    const seen = new Set<string>();
    for (const c of plan.clients) {
      for (const a of c.accounts) {
        const t: Target =
          a.kind === "subscription"
            ? { kind: "subscription", name: a.identity }
            : { kind: "profile", name: a.configDir };
        const key = `${t.kind}:${t.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push(t);
      }
    }
  } catch (err) {
    if (err instanceof CompileError) return { lines: err.problems.map((p) => `[invalid] ${p}`), exitCode: 2 };
    throw err;
  }

  const runner = (req.makeRunner ?? realRunner)(bin);
  const spawner = req.spawner ?? realSpawner;
  const lines: string[] = [];
  let failed = 0;

  let selected = targets;
  if (req.account !== undefined) {
    const pathLike = /^[~/.]/.test(req.account);
    const arg = pathLike ? path.resolve(resolvePath(req.account, { home, source: home })) : req.account;
    selected = targets.filter((t) => t.name === arg);
    if (selected.length === 0) {
      return {
        lines: [`[error] unknown account "${req.account}"; known: ${targets.map((t) => t.name).join(", ") || "(none)"}`],
        exitCode: 1,
      };
    }
  }
  const force = req.account !== undefined;

  const log = req.log ?? ((line: string) => console.error(line));
  let present = new Set<string>();
  let listError: string | undefined;
  if (selected.some((t) => t.kind === "subscription")) {
    const ids = await listIdentities(runner);
    if ("error" in ids) {
      listError = ids.error;
      lines.push(`[error] ${ids.error}`);
    } else {
      present = ids.names;
    }
  }

  for (const t of selected) {
    if (t.kind === "subscription") {
      if (listError !== undefined) {
        lines.push(`[error] identity ${t.name}: skipped, identity list failed`);
        failed++;
        continue;
      }
      const exists = present.has(t.name);
      // `identity list` reports an account from .claude.json even without a credential, so ask `auth status`.
      if (exists && !force && (await spawner.capture(bin, ["run", `@${t.name}`, "auth", "status"], {})).code === 0) {
        lines.push(`[ok] identity ${t.name} signed in`);
        continue;
      }
      if (!exists) {
        const add = await runner.run(["identity", "add", t.name]);
        if (add.code !== 0) {
          lines.push(`[error] identity add ${t.name}: ${add.stderr.trim() || `exit ${add.code}`}`);
          failed++;
          continue;
        }
        lines.push(`[added] identity ${t.name}`);
      }
      log(`logging in ${t.name}`);
      const code = await spawner.interactive(bin, ["run", `@${t.name}`, "auth", "login"], {});
      if (code !== 0) {
        lines.push(`[error] login ${t.name}: exit ${code}`);
        failed++;
      } else {
        lines.push(`[logged in] ${t.name}`);
      }
    } else {
      const env = { CLAUDE_CONFIG_DIR: t.name };
      // `claude auth status` exits 1 when signed out.
      if (!force && (await spawner.capture("claude", ["auth", "status"], env)).code === 0) {
        lines.push(`[ok] profile ${t.name} signed in`);
        continue;
      }
      log(`logging in ${t.name}`);
      const code = await spawner.interactive("claude", ["auth", "login"], env);
      if (code !== 0) {
        lines.push(`[error] login ${t.name}: exit ${code}`);
        failed++;
      } else {
        lines.push(`[logged in] ${t.name}`);
      }
    }
  }
  return { lines, exitCode: failed > 0 ? 1 : 0 };
}
