import { spawn } from "node:child_process";

export type RunResult = { code: number; stdout: string; stderr: string };
export interface Runner {
  run(args: string[]): Promise<RunResult>;
}

export function realRunner(bin: string): Runner {
  return {
    run(args: string[]): Promise<RunResult> {
      return new Promise((resolve) => {
        const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
        child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
        // A missing binary emits 'error' and no 'close' with a code; report it as a failed run.
        child.on("error", (err) => resolve({ code: 127, stdout, stderr: stderr + String(err) }));
        child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });
    },
  };
}

export function fakeRunner(script: Record<string, RunResult>): Runner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(args: string[]): Promise<RunResult> {
      calls.push(args);
      return script[args.join(" ")] ?? { code: 0, stdout: "", stderr: "" };
    },
  };
}
