import { z } from "zod";

export const ConfigSchema = z.object({
  source: z.string().min(1),
  clientsDir: z.string().min(1),
  skillsDir: z.string().min(1).default("skills"),
  stateDir: z.string().min(1).default("~/.local/state/baton"),
  agentShimBin: z.string().min(1).default("agent-shim"),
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
