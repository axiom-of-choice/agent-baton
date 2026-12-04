import type { AccountUsage, WindowUsage } from "./shim.js";

// Usage older than this is not trusted for a warning or the SessionStart line.
export const USAGE_MAX_AGE_MS = 6 * 3_600_000;

type WindowName = "fiveHour" | "sevenDay";

const LABEL: Record<WindowName, string> = { fiveHour: "5-hour", sevenDay: "7-day" };

export const percent = (utilization: number): string => `${Math.round(utilization * 100)}%`;

const pad2 = (n: number): string => String(n).padStart(2, "0");

// Local time: `HH:MM` for the 5-hour window, `ddd HH:MM` for the 7-day one.
export function formatReset(window: WindowName, iso: string): string {
  const d = new Date(iso);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return window === "fiveHour" ? time : `${d.toLocaleDateString("en-US", { weekday: "short" })} ${time}`;
}

// How long ago `iso` was: `4m`, `3h`, `2d`.
export function formatAge(iso: string, nowMs: number): string {
  const minutes = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}

export const isFresh = (u: AccountUsage, nowMs: number, maxAgeMs: number): boolean =>
  u.observedAt !== undefined && nowMs - Date.parse(u.observedAt) < maxAgeMs;

// A reset time in the past means that window started again from zero.
export function current(u: AccountUsage, nowMs: number): AccountUsage {
  const fresh = (w: WindowUsage | undefined): WindowUsage | undefined =>
    w?.resetsAt !== undefined && Date.parse(w.resetsAt) <= nowMs ? { utilization: 0 } : w;
  const fiveHour = fresh(u.fiveHour);
  const sevenDay = fresh(u.sevenDay);
  return { ...u, ...(fiveHour && { fiveHour }), ...(sevenDay && { sevenDay }) };
}

export type Warning = { key: string; text: string };

export function warning(
  stored: AccountUsage,
  o: { warnAt: number; nowMs: number; maxAgeMs: number; warned: Set<string> },
): Warning | null {
  if (!isFresh(stored, o.nowMs, o.maxAgeMs)) return null;
  const u = current(stored, o.nowMs);
  let best: { name: WindowName; w: WindowUsage } | undefined;
  for (const name of ["fiveHour", "sevenDay"] as const) {
    const w = u[name];
    if (w && w.utilization >= o.warnAt && (!best || w.utilization > best.w.utilization)) best = { name, w };
  }
  if (!best) return null;

  const key = `${u.identity}:${best.name}:${best.w.resetsAt ?? ""}`;
  if (o.warned.has(key)) return null;
  const reset = best.w.resetsAt ? ` (resets ${formatReset(best.name, best.w.resetsAt)})` : "";
  const text =
    `laneswap: account ${u.identity} is at ${percent(best.w.utilization)} of its ${LABEL[best.name]} limit${reset}. ` +
    "Options: keep going (the lane's pool moves the session to the next account at the limit), " +
    'run "laneswap handoff" and then "laneswap pickup --to codex|opencode", or switch to a cheaper model with /model.';
  return { key, text };
}

// Picker label: `5h 42%, 7d 18% (2h ago)`. A window whose reset time has passed shows 0%.
export function shortUsage(stored: AccountUsage | undefined, nowMs: number, o: { resets?: boolean } = {}): string {
  const u = stored && current(stored, nowMs);
  const prefix: Record<WindowName, string> = { fiveHour: "5h", sevenDay: "7d" };
  const windows = (["fiveHour", "sevenDay"] as const).flatMap((name) => {
    const w = u?.[name];
    return w ? [{ name, w }] : [];
  });
  if (windows.length === 0) return "no usage data";
  const parts = windows.map(({ name, w }) => {
    const until = o.resets && w.resetsAt ? ` until ${formatReset(name, w.resetsAt)}` : "";
    return `${prefix[name]} ${percent(w.utilization)}${until}`;
  });
  const age = u?.observedAt ? ` (${formatAge(u.observedAt, nowMs)} ago)` : "";
  return parts.join(", ") + age;
}

// SessionStart line, or null when there is nothing fresh to show.
export function usageLine(stored: AccountUsage, nowMs: number): string | null {
  if (!isFresh(stored, nowMs, USAGE_MAX_AGE_MS)) return null;
  const u = current(stored, nowMs);
  const parts = [
    ...(u.fiveHour ? [`5h ${percent(u.fiveHour.utilization)}`] : []),
    ...(u.sevenDay ? [`7d ${percent(u.sevenDay.utilization)}`] : []),
  ];
  return parts.length === 0 ? null : `laneswap: account ${u.identity}: ${parts.join(", ")}.`;
}
