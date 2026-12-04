import fs from "node:fs";
import path from "node:path";
import { identityDirectories } from "../handoff/hooks.js";
import { renderMerged } from "../handoff/render.js";
import { projectDirName } from "../handoff/transcripts.js";
import { groupByFolder, groupHeader } from "../sessions/group.js";
import { inWorktree, type Listed } from "../sessions/list.js";
import type { Runner } from "../shim/runner.js";
import { type Spinner, withSpinner } from "../spinner.js";
import { realIsTTY } from "../terminal.js";
import { deviceName } from "../device.js";
import { loadLanes } from "./lanes.js";
import { type LaunchRequest, prepareLaunch, run, type SpawnFn } from "./run.js";
import type { Store } from "../sessions/store.js";
import { collectListed, runSessions, type SessionsResult, sessionLines, type StoreOptions, tilde } from "./sessions.js";
import { resolveConfigPath } from "./sync.js";
import { type AccountUsage, readUsage } from "../usage/shim.js";
import { shortUsage } from "../usage/warn.js";

export type Prompts = {
  pickSession: (items: { label: string; value: Listed; group: string }[]) => Promise<Listed>;
  pickAccount: (items: { label: string; value: string }[]) => Promise<string>;
  askFolder: (defaultDir: string) => Promise<string>;
  confirmResume: () => Promise<boolean>;
  backgroundAction: (job: string) => Promise<"stop" | "attach" | "cancel">;
};

export type ResumeRequest = {
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  configPath?: string;
  text?: string;
  account?: string;
  days?: number;
  yes?: boolean;
  noSync?: boolean;
  makeStore?: (o: StoreOptions) => Store;
  // Injected in tests; the default is `laneswap sessions sync --session <id>`.
  syncSession?: (id: string) => Promise<SessionsResult>;
  isAlive?: (pid: number) => boolean;
  makeRunner: (bin: string) => Runner;
  spawn: SpawnFn;
  now?: () => Date;
  // Injected in tests; defaults are the real terminal and inquirer.
  isTTY?: boolean;
  prompts?: Prompts;
};

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function matches(l: Listed, text: string): boolean {
  const t = text.toLowerCase();
  return [l.title, l.firstUserText, ...l.cwds].some((f) => f?.toLowerCase().includes(t));
}

export type AccountUsageInfo = { byIdentity: Map<string, AccountUsage>; nowMs: number };

// Last-used account first, unless the session stopped on a limit: then another one goes first.
// With `usage`, each label gets the stored 5h/7d usage of the account, in aligned columns.
export function accountOptions(names: string[], l: Listed, usage?: AccountUsageInfo): { label: string; value: string }[] {
  const last = names.includes(l.account) ? l.account : undefined;
  const others = names.filter((n) => n !== last);
  const items = others.map((n) => ({ label: n, value: n }));
  if (last !== undefined) {
    const lastItem = { label: `${last} (last used)`, value: last };
    if (l.stopped) items.push(lastItem);
    else items.unshift(lastItem);
  }
  if (usage === undefined) return items;
  const width = Math.max(...items.map((i) => i.label.length));
  return items.map((i) => ({ ...i, label: `${i.label.padEnd(width)}  ${shortUsage(usage.byIdentity.get(i.value), usage.nowMs)}` }));
}

// Claude looks for a session in the folder named after the cwd, and ignores symlinked transcripts,
// so a renamed folder gets a hard link there (a copy when linking is impossible, e.g. another volume).
function linkIntoFolder(l: Listed, dir: string): string | undefined {
  const target = path.join(path.dirname(path.dirname(l.file)), projectDirName(dir));
  const link = path.join(target, path.basename(l.file));
  if (fs.existsSync(link)) {
    if (fs.statSync(link).ino === fs.statSync(l.file).ino) return undefined;
    throw new Error(`${link} already exists and is a different file; not overwriting it`);
  }
  fs.mkdirSync(target, { recursive: true });
  try {
    fs.linkSync(l.file, link);
    return undefined;
  } catch (e) {
    fs.copyFileSync(l.file, link, fs.constants.COPYFILE_EXCL);
    return `could not hard-link (${(e as NodeJS.ErrnoException).code ?? msg(e)}); copied the transcript to ${link}`;
  }
}

export async function resume(req: ResumeRequest, stderr = process.stderr): Promise<number> {
  const err = (s: string): number => {
    stderr.write(`${s}\n`);
    return 1;
  };
  if (!(req.isTTY ?? realIsTTY())) {
    return err("laneswap resume needs a terminal; use laneswap sessions list and laneswap run --account <name> -- --resume <id>");
  }
  const prompts = req.prompts ?? (await realPrompts());

  const loaded = loadLanes(resolveConfigPath(req.configPath, req.env, req.home), req.home);
  if (!loaded.ok) return err(loaded.kind === "lanes-missing" ? 'run "laneswap sync" first' : `${loaded.path}: ${loaded.detail}`);

  try {
    const spinnerOn = Boolean((req.isTTY ?? realIsTTY()) && stderr.isTTY);
    const spin = { stream: stderr, enabled: spinnerOn };
    let all = (
      await withSpinner("loading sessions", (s) => collectListed(req, loaded.config, loaded.lanes, loaded.stateDir, s), spin)
    ).filter((l) => !inWorktree(l));
    if (req.text) all = all.filter((l) => matches(l, req.text!));
    if (all.length === 0) return err("no sessions found");
    const here = fs.realpathSync(req.cwd);
    const groups = groupByFolder(all, here);
    const ordered = groups.flatMap((g) => g.sessions);
    // Labels are aligned over the whole list so the columns line up across groups.
    const labels = sessionLines(ordered, deviceName(req.env), { width: process.stdout.columns });
    const headers = groups.flatMap((g) => g.sessions.map(() => groupHeader(g, req.home)));
    const chosen = await prompts.pickSession(ordered.map((l, i) => ({ label: labels[i]!, value: l, group: headers[i]! })));

    // Bucket mode only: bring this one session up to date. A failed sync never blocks the resume.
    const sessions = loaded.config.sessions;
    if (!req.noSync && sessions?.bucket && (sessions.mode ?? "bucket") === "bucket") {
      // The injected sync has no spinner to feed; the real one reports its progress to ours.
      const sync = (id: string, spinner: Spinner): Promise<SessionsResult> =>
        req.syncSession
          ? req.syncSession(id)
          : runSessions({ sub: "sync", sessionId: id, spinner, home: req.home, env: req.env, configPath: req.configPath, makeRunner: req.makeRunner, makeStore: req.makeStore, isAlive: req.isAlive, now: req.now });
      let failure: string | undefined;
      try {
        const out = await withSpinner(`syncing session ${chosen.sessionId.slice(0, 8)}`, (s) => sync(chosen.sessionId, s), spin);
        if (out.exitCode !== 0) failure = out.lines.join("; ");
      } catch (e) {
        failure = msg(e);
      }
      if (failure !== undefined) stderr.write(`warning: could not sync session ${chosen.sessionId.slice(0, 8)}: ${failure}; continuing with the local copy\n`);
    }

    // Claude refuses to resume a background session, so it has to be stopped first, or opened as it is.
    // The stop waits until the launch is known to work, so a failed launch leaves the session running.
    let jobToStop: string | undefined;
    if (chosen.openJob !== undefined) {
      const job = chosen.openJob;
      const action = await prompts.backgroundAction(job);
      if (action === "cancel") return 0;
      if (action === "attach") return await exec(req.spawn, "claude", ["attach", job], { cwd: req.cwd, env: req.env }, stderr);
      jobToStop = job;
    } else if (chosen.openPid !== undefined) {
      const where = chosen.openCwd === undefined ? "" : `, ${tilde(chosen.openCwd, req.home)}`;
      stderr.write(
        `warning: session ${chosen.sessionId.slice(0, 8)} is open in another Claude window (pid ${chosen.openPid}${where}). Close it first: two windows on one session make Claude save a separate copy.\n`,
      );
      if (!req.yes && !(await prompts.confirmResume())) return 0;
    }

    let account = req.account;
    if (account === undefined) {
      const names = [...(await identityDirectories(req, loaded.config.agentShimBin)).keys()];
      let usage: AccountUsageInfo | undefined;
      try {
        const rows = await readUsage(req.makeRunner(loaded.config.agentShimBin), {});
        usage = { byIdentity: new Map(rows.map((u) => [u.identity, u])), nowMs: (req.now?.() ?? new Date()).getTime() };
      } catch {
        // The picker works without usage numbers.
      }
      account = await prompts.pickAccount(accountOptions(names, chosen, usage));
    }

    let folder = chosen.folder;
    if (folder === undefined || !chosen.cwdExists) {
      const answer = await prompts.askFolder(here);
      folder = path.resolve(req.cwd, answer);
      if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) return err(`${folder} is not a folder`);
      folder = fs.realpathSync(folder);
      const note = linkIntoFolder(chosen, folder);
      if (note) stderr.write(`note: ${note}\n`);
    }

    const launch: LaunchRequest = {
      cwd: folder,
      home: req.home,
      env: req.env,
      configPath: req.configPath,
      agent: "claude",
      accountName: account,
      passthrough: ["--resume", chosen.sessionId],
      makeRunner: req.makeRunner,
    };
    const prepared = await prepareLaunch(launch, async (_lane, d) => ({ stop: { ok: false, lines: [d.reason], exitCode: 1 } }));
    if (!prepared.ok) {
      stderr.write(`${prepared.lines.join("\n")}\n`);
      return prepared.exitCode;
    }
    if (jobToStop !== undefined) {
      const stopped = await exec(req.spawn, "claude", ["stop", jobToStop], { cwd: req.cwd, env: req.env }, stderr);
      if (stopped !== 0) return err(`claude stop ${jobToStop} failed; nothing resumed`);
    }
    if (chosen.merged !== undefined) stderr.write(`${renderMerged(chosen.merged, chosen.sessionId)}\n`);
    stderr.write(`transcript: ${tilde(chosen.file, req.home)}\n`);
    return await run(launch, req.spawn, stderr);
  } catch (e) {
    return err(msg(e));
  }
}

function exec(spawn: SpawnFn, cmd: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv }, stderr: NodeJS.WritableStream): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: "inherit" });
    child.on("error", (e) => {
      stderr.write(`cannot start ${cmd}: ${e.message}\n`);
      resolve(127);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function realPrompts(): Promise<Prompts> {
  const { search, select, input, confirm, Separator } = await import("@inquirer/prompts");
  return {
    pickSession: (items) =>
      search({
        message: "Session",
        pageSize: 15,
        source: (term) => {
          const t = (term ?? "").toLowerCase();
          const choices: (InstanceType<typeof Separator> | { name: string; value: Listed })[] = [];
          let previous: string | undefined;
          for (const i of items) {
            if (!i.label.toLowerCase().includes(t) && !i.group.toLowerCase().includes(t)) continue;
            if (i.group !== previous) choices.push(new Separator(i.group));
            previous = i.group;
            choices.push({ name: i.label, value: i.value });
          }
          return choices;
        },
      }),
    pickAccount: (items) => select({ message: "Account", choices: items.map((i) => ({ name: i.label, value: i.value })) }),
    askFolder: (def) => input({ message: "Folder was moved or deleted. New folder:", default: def }),
    confirmResume: () => confirm({ message: "Resume anyway?", default: false }),
    backgroundAction: (job) =>
      select({
        message: `Session ${job} is running in the background`,
        choices: [
          { name: "Stop it and resume here", value: "stop" as const },
          { name: "Open it (claude attach)", value: "attach" as const },
          { name: "Cancel", value: "cancel" as const },
        ],
      }),
  };
}
