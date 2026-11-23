import type { Client, Config } from "../manifest/schema.js";

export type FileOp =
  | { kind: "symlink"; path: string; target: string }
  | { kind: "write"; path: string; content: string };

export type ShimOp =
  | { kind: "profile"; name: string; categories: string[]; entries: string[] }
  | { kind: "rule"; path: string; profile: string }
  | { kind: "pool"; name: string; identities: string[]; compactAt?: number }
  | { kind: "resync"; identity: string };

export type ResolvedAccount =
  | { kind: "subscription"; identity: string }
  | { kind: "profile"; configDir: string; budget?: { dailyUsd: number; monthlyUsd?: number } };

export type ResolvedClient = {
  client: string;
  dirs: string[]; // absolutas
  accounts: ResolvedAccount[];
  pool?: string; // "baton-<client>" si hay alguna cuenta subscription
  mcpApprove?: string[] | "all";
  opencodeConfig?: string; // ruta absoluta del opencode.json generado
  agents: ("claude" | "opencode")[];
};

export type McpServer =
  | { type?: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "http" | "sse"; url: string; headers?: Record<string, string> };

export type CompileInput = {
  config: Config; // ya parseada
  clients: Client[]; // ya parseados
  home: string;
  device: string; // minúsculas; elige devices[device].dirs
  skillsAvailable: string[]; // nombres de carpeta en skillsDir
  mcpFiles: Record<string, { mcpServers: Record<string, McpServer> }>; // clave = ruta absoluta
};

export type Plan = { files: FileOp[]; shim: ShimOp[]; clients: ResolvedClient[] };
