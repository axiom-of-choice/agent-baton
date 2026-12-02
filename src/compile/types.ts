import type { Lane, Config } from "../manifest/schema.js";

export type FileOp =
  | { kind: "symlink"; path: string; target: string }
  | { kind: "write"; path: string; content: string }
  // `content` goes between laneswap's markers in a file the user and the agent also edit.
  | { kind: "block"; path: string; content: string };

export type ShimOp =
  | { kind: "profile"; name: string; categories: string[]; entries: string[] }
  | { kind: "rule"; path: string; profile: string }
  | { kind: "pool"; name: string; identities: string[]; compactAt?: number }
  | { kind: "resync"; identity: string };

export type ResolvedAccount =
  | { kind: "subscription"; identity: string }
  | { kind: "profile"; configDir: string; budget?: { dailyUsd: number; monthlyUsd?: number } };

export type ResolvedLane = {
  lane: string;
  dirs: string[]; // absolutas
  accounts: ResolvedAccount[];
  pool?: string; // "laneswap-<lane>" si hay alguna cuenta subscription
  mcpApprove?: string[] | "all";
  opencodeConfig?: string; // ruta absoluta del opencode.json generado
  codexHome?: string; // CODEX_HOME of the lane: <stateDir>/codex/<lane>
  agents: ("claude" | "opencode" | "codex")[];
};

export type McpServer =
  | { type?: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "http" | "sse"; url: string; headers?: Record<string, string> };

export type CompileInput = {
  config: Config; // ya parseada
  lanes: Lane[]; // ya parseados
  home: string;
  device: string; // minúsculas; elige devices[device].dirs
  skillsAvailable: string[]; // nombres de carpeta en skillsDir
  mcpFiles: Record<string, { mcpServers: Record<string, McpServer> }>; // clave = ruta absoluta
  instructionFiles: Record<string, string>; // clave = ruta absoluta; texto de las instructions de los lanes con codex
};

export type Plan = { files: FileOp[]; shim: ShimOp[]; lanes: ResolvedLane[]; warnings: string[] };
