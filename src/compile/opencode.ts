import type { McpServer } from "./types.js";

export function toOpencodeMcp(servers: Record<string, McpServer>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, s] of Object.entries(servers)) {
    if ("url" in s) {
      out[name] = { type: "remote", url: s.url, headers: s.headers ?? {}, enabled: true };
    } else {
      out[name] = {
        type: "local",
        command: [s.command, ...(s.args ?? [])],
        environment: s.env ?? {},
        enabled: true,
      };
    }
  }
  return out;
}
