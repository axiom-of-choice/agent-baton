import { z } from "zod";

// Keys renamed from client to lane; the old ones fail with the exact change to make.
export const RENAMED_KEYS = {
  config: { clientsDir: "lanesDir" },
  lane: { client: "lane" },
} as const;

// `suffix` is ":" for YAML manifest keys, so the message reads like the line to edit.
export function renamedKeyProblems(raw: unknown, renames: Readonly<Record<string, string>>, suffix = ""): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  return Object.entries(renames)
    .filter(([old]) => Object.hasOwn(raw, old))
    .map(([old, current]) => `rename "${old}${suffix}" to "${current}${suffix}"`);
}

export const ConfigSchema = z.object({
  source: z.string().min(1),
  lanesDir: z.string().min(1),
  skillsDir: z.string().min(1).default("skills"),
  stateDir: z.string().min(1).default("~/.local/state/laneswap"),
  usageWarnAt: z.number().gt(0).lte(1).default(0.8),
  agentShimBin: z.string().min(1).default("agent-shim"),
  sessions: z.object({
    mode: z.enum(["bucket", "syncthing"]).default("bucket"),
    // Minutes between background syncs installed by `laneswap sessions auto-sync install`.
    autoSync: z.string().regex(/^[1-9][0-9]*m$/).optional(),
    bucket: z.object({
      endpoint: z.string().url(),
      name: z.string().min(1),
      region: z.string().default("auto"),
      credentialsFile: z.string().default("~/.config/laneswap/r2-credentials"),
      keyFile: z.string().default("~/.config/laneswap/sessions.key"),
    }).strict().optional(),
    // prefault parses {} through the schema, so the folder default applies when the block is absent.
    syncthing: z.object({
      folder: z.string().default("~/agent-sync"),
    }).strict().prefault({}),
  }).strict().superRefine((s, ctx) => {
    if (s.mode === "bucket" && !s.bucket) {
      ctx.addIssue({ code: "custom", path: ["bucket"], message: "sessions.mode is bucket but sessions.bucket is missing" });
    }
  }).optional(),
}).strict();

const Account = z.union([
  z.object({ subscription: z.string().min(1) }).strict(),
  z.object({
    profile: z.string().min(1),
    budget: z.object({
      dailyUsd: z.number().positive(),
      monthlyUsd: z.number().positive().optional(),
    }).strict().optional(),
  }).strict(),
]);

export const LaneSchema = z.object({
  lane: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  dirs: z.array(z.string().min(1)).min(1),
  devices: z
    .record(
      z.string().regex(/^[^A-Z]+$/, "device names must be lowercase"),
      z.object({ dirs: z.array(z.string().min(1)).min(1) }).strict(),
    )
    .optional(),
  instructions: z.array(z.string().min(1)).default([]),
  skills: z.union([z.literal("all"), z.array(z.string().min(1))]).default("all"),
  mcp: z.object({
    file: z.string().min(1),
    approve: z.union([z.literal("all"), z.array(z.string().min(1))]).default("all"),
  }).strict().optional(),
  accounts: z.array(Account).min(1),
  compact: z.number().int().min(1).max(99).optional(),
  agents: z.array(z.enum(["claude", "opencode", "codex"])).min(1).default(["claude"]),
}).strict();

export type Config = z.infer<typeof ConfigSchema>;
export type Lane = z.infer<typeof LaneSchema>;
