import fs from "node:fs";
import path from "node:path";

export function resolvePath(p: string, ctx: { home: string; source: string }): string {
  if (p === "~") return ctx.home;
  if (p.startsWith("~/")) return path.join(ctx.home, p.slice(2));
  if (path.isAbsolute(p)) return path.normalize(p);
  return path.join(ctx.source, p);
}

// realpath when the path exists, else the resolved path. For comparing folders only.
export function canonicalPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
