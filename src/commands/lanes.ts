import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import type { ResolvedLane } from "../compile/types.js";
import { type Config, ConfigSchema, RENAMED_KEYS, renamedKeyProblems } from "../manifest/schema.js";
import { resolvePath } from "../paths.js";

export type LoadLanesError = {
  ok: false;
  kind: "config-missing" | "config-invalid" | "config-unreadable" | "lanes-missing" | "lanes-unreadable";
  path: string;
  detail: string;
};

export type LoadedLanes =
  | { ok: true; config: Config; stateDir: string; lanes: ResolvedLane[] }
  | LoadLanesError;

const code = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;
const detail = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// Reads the global config, finds stateDir and reads lanes.json. Never throws.
export function loadLanes(configPath: string, home: string): LoadedLanes {
  let config: Config;
  try {
    const raw: unknown = parse(fs.readFileSync(configPath, "utf8"));
    const renamed = renamedKeyProblems(raw, RENAMED_KEYS.config);
    if (renamed.length > 0) return { ok: false, kind: "config-invalid", path: configPath, detail: renamed.join("; ") };
    const parsed = ConfigSchema.safeParse(raw);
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
  const file = path.join(stateDir, "lanes.json");
  try {
    const lanes = JSON.parse(fs.readFileSync(file, "utf8")) as ResolvedLane[];
    return { ok: true, config, stateDir, lanes };
  } catch (err) {
    const kind = code(err) === "ENOENT" ? "lanes-missing" : "lanes-unreadable";
    return { ok: false, kind, path: file, detail: detail(err) };
  }
}
