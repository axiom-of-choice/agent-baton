export type Topic = { name: string; summary: string; body: string[] };

export const TOPICS: Topic[] = [
  {
    name: "resume",
    summary: "find a session and continue it, with any account",
    body: [
      "Find it",
      "  laneswap sessions list                 last 14 days, every profile, newest first",
      "  laneswap sessions list --here          only sessions from this folder or below",
      "  laneswap sessions list --stopped       only sessions that stopped on a usage limit",
      "  laneswap sessions list --days 60       look further back",
      "",
      "Continue it",
      "  laneswap resume                        pick a session, then an account",
      '  laneswap resume "<text>"               only sessions whose title, first message or folder has <text>',
      "  laneswap resume --account <name>       skip the account question",
      "  It runs from the session's folder. If the folder moved, it asks for the new one.",
      "  If the session runs in the background, it offers to stop it and resume, or to open it.",
      "",
      "Not in the list?",
      "  On the other Mac:          laneswap sessions sync, then list again",
      "  In an old Claude profile:  cd into the lane folder, then",
      "                             laneswap import-sessions --from ~/.claude-<lane> --dry-run",
      "                             and the same without --dry-run",
      "  A subagent worktree:       laneswap sessions list --all",
      "",
      "Both Macs continued it",
      "  laneswap sessions switch <session-id>          list its branches",
      "  laneswap sessions switch <session-id> --to <n> pick the one claude continues",
    ],
  },
  {
    name: "new-mac",
    summary: "install laneswap on another Mac and bring over accounts and sessions",
    body: [
      "On the old Mac",
      "  laneswap sessions sync                 upload the latest sessions",
      "",
      "On the new Mac",
      "1. Install Node 22+ and Claude Code, then agent-shim 14.12.0 or later (tested with 14.12.0 and 14.20.1):",
      "     npm i -g agent-shim",
      "   then laneswap, from npm:",
      "     npm i -g agent-laneswap",
      "   or from the repo:",
      "     git clone https://github.com/axiom-of-choice/agent-laneswap.git",
      "     cd agent-laneswap && npm install && npm run build && npm link",
      "   and the plugin:",
      "     claude plugin marketplace add axiom-of-choice/agent-laneswap",
      "     claude plugin install laneswap@agent-laneswap",
      "2. Bring ~/.config/laneswap/config.yaml and the source folder it names (git, iCloud, a copy).",
      "   Copy the secrets by scp or AirDrop, never through git or the bucket:",
      "     ~/.config/laneswap/r2-credentials",
      "     ~/.config/laneswap/sessions.key      without it the bucket cannot be read",
      "   then: chmod 600 ~/.config/laneswap/r2-credentials ~/.config/laneswap/sessions.key",
      "3. Profile accounts (a config folder such as ~/.claude-api): create the folder at",
      "   the same path and copy its settings.json if it holds API or Vertex settings.",
      "4. Sign in to every account: logins stay in the old Mac's Keychain, so do it again.",
      "   You must be at the keyboard to finish each login in the browser.",
      "     laneswap login                       adds missing identities, signs in the rest",
      "     laneswap login <account>             one subscription name or profile folder",
      "   laneswap check lists the identities still missing.",
      "5. laneswap device                       if lane folders live elsewhere on this Mac,",
      "                                      add a devices: entry for this name in the manifest",
      "6. laneswap sync                         writes files, configures agent-shim, offers to",
      "                                      create missing lane folders",
      "   laneswap check                        should print ok",
      "7. Sessions",
      "   bucket mode:     laneswap sessions sync",
      "   syncthing mode:  share the Syncthing folder, then laneswap sessions syncthing-setup",
      "8. laneswap sessions list, then laneswap resume, to confirm a session from the old Mac opens.",
      "9. laneswap doctor                       checks config, agent-shim, accounts, secrets, bucket, auto-sync and plugin;",
      "                                      fix every `fail` line (--offline skips the bucket)",
    ],
  },
];

export function instructions(topic: string | undefined): { lines: string[]; exitCode: number } {
  if (topic === undefined) {
    const width = Math.max(...TOPICS.map((t) => t.name.length));
    return {
      lines: ["Guides (laneswap instructions <topic>):", ...TOPICS.map((t) => `  ${t.name.padEnd(width)}  ${t.summary}`)],
      exitCode: 0,
    };
  }
  const t = TOPICS.find((x) => x.name === topic);
  if (!t) return { lines: [`unknown topic "${topic}"; topics: ${TOPICS.map((x) => x.name).join(", ")}`], exitCode: 1 };
  return { lines: t.body, exitCode: 0 };
}
