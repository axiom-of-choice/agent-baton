import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { loadLanes } from "../commands/lanes.js";
import type { Runner } from "../shim/runner.js";

export const LABEL = "app.laneswap.sessions-sync";

export type PlistOptions = { label: string; nodePath: string; cliPath: string; minutes: number; logPath: string; configPath?: string };

export type AutoSyncRequest = {
  action: "install" | "uninstall" | "status";
  home: string;
  env: NodeJS.ProcessEnv;
  configPath: string;
  platform: NodeJS.Platform;
  uid: number;
  nodePath: string;
  cliPath: string;
  launchctl: Runner;
  // Value of --every on install; written to sessions.autoSync before installing.
  every?: string;
};

export type AutoSyncResult = { lines: string[]; exitCode: number };

export const plistPath = (home: string): string => path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);

const xml = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function launchAgentPlist(o: PlistOptions): string {
  const args = [o.nodePath, o.cliPath, "sessions", "sync", "--quiet", "--timestamp"];
  // Only a non-default config is passed on; the default is what the job finds by itself.
  const env =
    o.configPath === undefined
      ? ""
      : `\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>LANESWAP_CONFIG</key>\n    <string>${xml(o.configPath)}</string>\n  </dict>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(o.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>${env}
  <key>StartInterval</key>
  <integer>${o.minutes * 60}</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${xml(o.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(o.logPath)}</string>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
</dict>
</plist>
`;
}

// Minutes of the StartInterval in a plist written by launchAgentPlist.
export function plistMinutes(text: string): number | undefined {
  const m = /<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/.exec(text);
  return m ? Number(m[1]) / 60 : undefined;
}

const defaultConfigPath = (home: string): string => path.join(home, ".config", "laneswap", "config.yaml");

const readPlist = (home: string): string | undefined => {
  try {
    return fs.readFileSync(plistPath(home), "utf8");
  } catch {
    return undefined;
  }
};

// Same pattern as sessions.autoSync in src/manifest/schema.ts.
const EVERY_RE = /^[1-9][0-9]*m$/;

// Writes in place with writeFileSync: the config is usually a symlink into another folder, and a rename would replace the link.
function editConfig(file: string, edit: (doc: YAML.Document) => boolean): boolean {
  const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
  const firstError = doc.errors[0];
  if (firstError) throw new Error(firstError.message);
  if (!edit(doc)) return false;
  fs.writeFileSync(file, doc.toString());
  return true;
}

const minutesOf = (autoSync: string): number => Number.parseInt(autoSync, 10);

// Printed by `laneswap sync` when sessions.autoSync is set but the LaunchAgent is missing or on another interval.
export function autoSyncWarning(o: { configPath: string; home: string; platform: NodeJS.Platform }): string | undefined {
  if (o.platform !== "darwin") return undefined;
  const loaded = loadLanes(o.configPath, o.home);
  const autoSync = loaded.ok ? loaded.config.sessions?.autoSync : undefined;
  if (autoSync === undefined) return undefined;
  const text = readPlist(o.home);
  if (text !== undefined && plistMinutes(text) === minutesOf(autoSync)) return undefined;
  return "[warn] sessions.autoSync is set: run laneswap sessions auto-sync install";
}

const fail = (line: string): AutoSyncResult => ({ lines: [line], exitCode: 1 });

export async function runAutoSync(req: AutoSyncRequest): Promise<AutoSyncResult> {
  const domain = `gui/${req.uid}/${LABEL}`;
  const file = plistPath(req.home);

  if (req.action === "status") {
    const text = readPlist(req.home);
    const minutes = text === undefined ? undefined : plistMinutes(text);
    const installed = text === undefined ? "not installed" : `installed, every ${minutes ?? "?"} minutes`;
    const loaded = (await req.launchctl.run(["print", domain])).code === 0;
    return { lines: [installed, loaded ? "loaded" : "not loaded"], exitCode: 0 };
  }

  if (req.action === "uninstall") {
    const lines: string[] = [];
    if (readPlist(req.home) === undefined) {
      lines.push("not installed");
    } else {
      await req.launchctl.run(["bootout", domain]);
      fs.rmSync(file, { force: true });
      lines.push("[removed]");
    }
    // A missing or unreadable config has no key to remove.
    let removedKey = false;
    try {
      removedKey = editConfig(req.configPath, (doc) => doc.deleteIn(["sessions", "autoSync"]));
    } catch {
      removedKey = false;
    }
    if (removedKey) {
      lines.push(`removed sessions.autoSync from ${req.configPath} (the config is shared by every Mac that uses it)`);
    }
    return { lines, exitCode: 0 };
  }

  if (req.platform !== "darwin") return fail("auto-sync is only available on macOS");
  if (req.every !== undefined && !EVERY_RE.test(req.every)) {
    return fail(`--every must be minutes like 15m, got "${req.every}"`);
  }
  let loaded = loadLanes(req.configPath, req.home);
  if (!loaded.ok) return fail(`${loaded.kind}: ${loaded.path}: ${loaded.detail.split("\n")[0]}`);
  if ((loaded.config.sessions?.mode ?? "bucket") !== "bucket") return fail("auto-sync needs sessions.mode bucket");
  if (req.every === undefined && loaded.config.sessions?.autoSync === undefined) {
    return fail("pass --every <minutes>m (for example --every 15m)");
  }

  if (req.every !== undefined) {
    const every = req.every;
    const original = fs.readFileSync(req.configPath, "utf8");
    try {
      editConfig(req.configPath, (doc) => {
        doc.setIn(["sessions", "autoSync"], every);
        return true;
      });
    } catch (err) {
      return fail(`could not write sessions.autoSync to ${req.configPath}: ${(err as Error).message}`);
    }
    loaded = loadLanes(req.configPath, req.home);
    if (!loaded.ok) {
      // The edit made the config invalid (for example no sessions.bucket): put the original back.
      fs.writeFileSync(req.configPath, original);
      return fail(`${loaded.kind}: ${loaded.path}: ${loaded.detail.split("\n")[0]}`);
    }
  }
  const autoSync = loaded.config.sessions?.autoSync;
  if (autoSync === undefined) return fail("pass --every <minutes>m (for example --every 15m)");

  const minutes = minutesOf(autoSync);
  const logPath = path.join(loaded.stateDir, "sessions-sync.log");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, launchAgentPlist({
    label: LABEL,
    nodePath: req.nodePath,
    cliPath: req.cliPath,
    minutes,
    logPath,
    configPath: req.configPath === defaultConfigPath(req.home) ? undefined : req.configPath,
  }));
  // Not loaded yet is the normal first install, so a failing bootout is ignored.
  await req.launchctl.run(["bootout", domain]);
  const boot = await req.launchctl.run(["bootstrap", `gui/${req.uid}`, file]);
  if (boot.code !== 0) return fail(`launchctl bootstrap failed: ${boot.stderr.trim() || `exit ${boot.code}`}`);
  return { lines: [`[installed] every ${minutes} minutes, log: ${logPath}`], exitCode: 0 };
}
