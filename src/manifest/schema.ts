import { z } from "zod";

export const ConfigSchema = z.object({
  source: z.string().min(1),
  clientsDir: z.string().min(1),
  skillsDir: z.string().min(1).default("skills"),
  stateDir: z.string().min(1).default("~/.local/state/baton"),
  agentShimBin: z.string().min(1).default("agent-shim"),
  sessions: z.object({
    mode: z.enum(["bucket", "syncthing"]).default("bucket"),
    bucket: z.object({
      endpoint: z.string().url(),
      name: z.string().min(1),
      region: z.string().default("auto"),
      credentialsFile: z.string().default("~/.config/baton/r2-credentials"),
      keyFile: z.string().default("~/.config/baton/sessions.key"),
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

export const ClientSchema = z.object({
  client: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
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
  agents: z.array(z.enum(["claude", "opencode"])).min(1).default(["claude"]),
}).strict();

export type Config = z.infer<typeof ConfigSchema>;
export type Client = z.infer<typeof ClientSchema>;
