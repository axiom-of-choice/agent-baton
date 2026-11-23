import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import type { ResolvedClient } from "../compile/types.js";
import { type Config, ConfigSchema } from "../manifest/schema.js";
import { resolvePath } from "../paths.js";

export type LoadClientsError = {
  ok: false;
  kind: "config-missing" | "config-invalid" | "config-unreadable" | "clients-missing" | "clients-unreadable";
  path: string;
  detail: string;
};

export type LoadedClients =
  | { ok: true; config: Config; stateDir: string; clients: ResolvedClient[] }
  | LoadClientsError;

const code = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;
const detail = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// Reads the global config, finds stateDir and reads clients.json. Never throws.
export function loadClients(configPath: string, home: string): LoadedClients {
  let config: Config;
  try {
    const parsed = ConfigSchema.safeParse(parse(fs.readFileSync(configPath, "utf8")));
    if (!parsed.success) {
      return { ok: false, kind: "config-invalid", path: configPath, detail: parsed.error.message };
    }
    config = parsed.data;
  } catch (err) {
    const kind = code(err) === "ENOENT" ? "config-missing" : "config-unreadable";
    return { ok: false, kind, path: configPath, detail: detail(err) };
  }

  const source = resolvePath(config.source, { home, source: home });
  const stateDir = resolvePath(config.stateDir, { home, source });
  const file = path.join(stateDir, "clients.json");
  try {
    const clients = JSON.parse(fs.readFileSync(file, "utf8")) as ResolvedClient[];
    return { ok: true, config, stateDir, clients };
  } catch (err) {
    const kind = code(err) === "ENOENT" ? "clients-missing" : "clients-unreadable";
    return { ok: false, kind, path: file, detail: detail(err) };
  }
}
