import type { Runner } from "../shim/runner.js";

export type WindowUsage = { utilization: number; resetsAt?: string };
export type AccountUsage = { identity: string; fiveHour?: WindowUsage; sevenDay?: WindowUsage; observedAt?: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function parseWindow(raw: unknown): WindowUsage | undefined {
  if (!isRecord(raw) || typeof raw.utilization !== "number") return undefined;
  return { utilization: raw.utilization, ...(typeof raw.resetsAt === "string" ? { resetsAt: raw.resetsAt } : {}) };
}

// Reads `agent-shim account show --json`. Any field can be missing; elements without an identity are dropped.
export function parseAccountShow(json: unknown): AccountUsage[] {
  if (!Array.isArray(json)) return [];
  const out: AccountUsage[] = [];
  for (const el of json) {
    const usage = isRecord(el) && isRecord(el.usage) ? el.usage : undefined;
    if (typeof usage?.identity !== "string" || usage.identity === "") continue;
    const providers = isRecord(usage.providers) ? usage.providers : undefined;
    const anthropic = isRecord(providers?.anthropic) ? providers.anthropic : undefined;
    const rateLimit = isRecord(anthropic?.rateLimit) ? anthropic.rateLimit : undefined;
    const unified = isRecord(rateLimit?.unified) ? rateLimit.unified : undefined;
    const fiveHour = parseWindow(unified?.fiveHour);
    const sevenDay = parseWindow(unified?.sevenDay);
    out.push({
      identity: usage.identity,
      ...(typeof rateLimit?.observedAt === "string" ? { observedAt: rateLimit.observedAt } : {}),
      ...(fiveHour && { fiveHour }),
      ...(sevenDay && { sevenDay }),
    });
  }
  return out;
}

// Without `refresh` agent-shim answers from the last stored response headers, with no network.
// `--refresh` calls Anthropic, which rate-limits it hard, so only pass it on the user's request.
export async function readUsage(runner: Runner, opts: { identity?: string; refresh?: boolean }): Promise<AccountUsage[]> {
  const args = ["account", "show", ...(opts.identity ? [opts.identity] : []), ...(opts.refresh ? ["--refresh"] : []), "--json"];
  const res = await runner.run(args);
  if (res.code !== 0) throw new Error(`${args.join(" ")}: ${res.stderr.trim() || `exit ${res.code}`}`);
  return parseAccountShow(JSON.parse(res.stdout));
}
