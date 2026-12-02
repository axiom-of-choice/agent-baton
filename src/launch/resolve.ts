import type { ResolvedLane } from "../compile/types.js";

export function resolveLane(cwd: string, lanes: ResolvedLane[]): ResolvedLane | undefined {
  let best: ResolvedLane | undefined;
  let bestLen = -1;
  for (const c of lanes) {
    for (const dir of c.dirs) {
      const prefix = dir.endsWith("/") ? dir : dir + "/";
      const matches = cwd === dir || cwd.startsWith(prefix);
      if (matches && dir.length > bestLen) {
        best = c;
        bestLen = dir.length;
      }
    }
  }
  return best;
}
