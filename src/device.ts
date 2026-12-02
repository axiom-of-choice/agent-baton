import os from "node:os";

export function deviceName(env: NodeJS.ProcessEnv, hostname: string = os.hostname()): string {
  const fromEnv = env.LANESWAP_DEVICE?.trim();
  return (fromEnv || hostname.replace(/\.local$/i, "")).toLowerCase();
}
