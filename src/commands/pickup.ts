import fs from "node:fs";
import path from "node:path";
import { laneForFolder, type Out } from "./handoff-note.js";
import { type Agent, type LaunchRequest, run, type SpawnFn, which } from "./run.js";

export type PickupRequest = Omit<LaunchRequest, "passthrough"> & {
  noteFile?: string;
  // Print the launch without starting the agent.
  dryRun: boolean;
};

export const pickupPrompt = (notePath: string): string =>
  `Read the handoff note at ${notePath} before doing anything else. Then say in one sentence what is left and continue the work.`;

const passthroughFor = (agent: Agent, prompt: string): string[] => (agent === "opencode" ? ["--prompt", prompt] : [prompt]);

export async function pickup(req: PickupRequest, spawn?: SpawnFn): Promise<Out> {
  const found = laneForFolder(req);
  if (!found.ok) return { lines: found.lines, exitCode: found.exitCode };

  const notePath = req.noteFile
    ? path.resolve(req.cwd, req.noteFile)
    : path.join(found.stateDir, "handoffs", found.lane.lane, "HANDOFF-latest.md");
  if (!fs.existsSync(notePath)) {
    const lines = req.noteFile
      ? [`no handoff note at ${notePath}`]
      : [`no handoff note for lane ${found.lane.lane}; run laneswap handoff first`];
    return { lines, exitCode: 1 };
  }

  const launch: LaunchRequest = { ...req, passthrough: passthroughFor(req.agent, pickupPrompt(notePath)) };
  if (req.dryRun) return which(launch);
  return { lines: [], exitCode: await run(launch, spawn) };
}
