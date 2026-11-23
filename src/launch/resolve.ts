import type { ResolvedClient } from "../compile/types.js";

export function resolveClient(cwd: string, clients: ResolvedClient[]): ResolvedClient | undefined {
  let best: ResolvedClient | undefined;
  let bestLen = -1;
  for (const c of clients) {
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
