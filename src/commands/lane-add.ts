import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { resolvePath } from "../paths.js";
import { ConfigSchema, LaneSchema } from "../manifest/schema.js";
import type { Out } from "./handoff-note.js";

export type LaneAddRequest = {
  configPath: string;
  home: string;
  name: string;
  dirs: string[];
  agents: string[];
  subscriptions: string[];
  profiles: string[];
};

// `laneswap lane add`: writes <lanesDir>/<name>.yaml and never overwrites an existing file.
export function laneAdd(req: LaneAddRequest): Out {
  if (req.dirs.length === 0) return { lines: ["[error] pass at least one --dir"], exitCode: 1 };
  if (req.subscriptions.length + req.profiles.length === 0) {
    return { lines: ["[error] pass at least one --account or --profile"], exitCode: 1 };
  }

  const lane = {
    lane: req.name,
    dirs: req.dirs,
    ...(req.agents.length > 0 ? { agents: req.agents } : {}),
    accounts: [...req.subscriptions.map((subscription) => ({ subscription })), ...req.profiles.map((profile) => ({ profile }))],
  };
  const checked = LaneSchema.safeParse(lane);
  if (!checked.success) return { lines: [`[error] ${z.prettifyError(checked.error)}`], exitCode: 1 };

  let lanesDir: string;
  try {
    const config = ConfigSchema.parse(YAML.parse(fs.readFileSync(req.configPath, "utf8")));
    const source = resolvePath(config.source, { home: req.home, source: req.home });
    lanesDir = resolvePath(config.lanesDir, { home: req.home, source });
  } catch (err) {
    return { lines: [`[error] ${req.configPath}: ${(err as Error).message}`], exitCode: 1 };
  }

  const file = path.join(lanesDir, `${req.name}.yaml`);
  try {
    fs.mkdirSync(lanesDir, { recursive: true });
    fs.writeFileSync(file, YAML.stringify(lane), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return { lines: [`[error] lane ${req.name} already exists`], exitCode: 1 };
    return { lines: [`[error] ${file}: ${(err as Error).message}`], exitCode: 1 };
  }
  return {
    lines: [`[added] lane ${req.name} in ${file}`, "next: run laneswap login, then laneswap sync"],
    exitCode: 0,
  };
}
