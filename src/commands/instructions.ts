export type Topic = { name: string; summary: string; body: string[] };

export const TOPICS: Topic[] = [
  {
    name: "resume",
    summary: "find a session and continue it, with any account",
    body: [
      "Find it",
      "  baton sessions list                 last 14 days, every profile, newest first",
      "  baton sessions list --here          only sessions from this folder or below",
      "  baton sessions list --stopped       only sessions that stopped on a usage limit",
      "  baton sessions list --days 60       look further back",
      "",
      "Continue it",
      "  baton resume                        pick a session, then an account",
      '  baton resume "<text>"               only sessions whose title, first message or folder has <text>',
      "  baton resume --account <name>       skip the account question",
      "  It runs from the session's folder. If the folder moved, it asks for the new one.",
      "  If the session runs in the background, it offers to stop it and resume, or to open it.",
      "",
      "Not in the list?",
      "  On the other Mac:          baton sessions sync, then list again",
      "  In an old Claude profile:  cd into the lane folder, then",
      "                             baton import-sessions --from ~/.claude-<lane> --dry-run",
      "                             and the same without --dry-run",
      "  A subagent worktree:       baton sessions list --all",
      "",
      "Both Macs continued it",
      "  baton sessions switch <session-id>          list its branches",
      "  baton sessions switch <session-id> --to <n> pick the one claude continues",
    ],
  },
  {
    name: "new-mac",
    summary: "install baton on another Mac and bring over accounts and sessions",
    body: [
      "On the old Mac",
      "  baton sessions sync                 upload the latest sessions",
      "",
      "On the new Mac",
      "1. Install Node 22+ and Claude Code, then agent-shim 14.12.0 or later (tested with 14.12.0 and 14.20.1):",
      "     npm i -g agent-shim",
      "   then baton, from npm:",
      "     npm i -g @axiom-of-choice/agent-baton",
      "   or from the repo:",
      "     git clone https://github.com/axiom-of-choice/agent-baton.git",
      "     cd agent-baton && npm install && npm run build && npm link",
      "   and the plugin:",
      "     claude plugin marketplace add axiom-of-choice/agent-baton",
      "     claude plugin install baton@agent-baton",
      "2. Bring ~/.config/baton/config.yaml and the source folder it names (git, iCloud, a copy).",
      "   Copy the secrets by scp or AirDrop, never through git or the bucket:",
      "     ~/.config/baton/r2-credentials",
      "     ~/.config/baton/sessions.key      without it the bucket cannot be read",
      "   then: chmod 600 ~/.config/baton/r2-credentials ~/.config/baton/sessions.key",
      "3. Profile accounts (a config folder such as ~/.claude-api): create the folder at",
      "   the same path and copy its settings.json if it holds API or Vertex settings.",
      "4. Sign in to every account: logins stay in the old Mac's Keychain, so do it again.",
      "   You must be at the keyboard to finish each login in the browser.",
      "     baton login                       adds missing identities, signs in the rest",
      "     baton login <account>             one subscription name or profile folder",
      "   baton check lists the identities still missing.",
      "5. baton device                       if lane folders live elsewhere on this Mac,",
      "                                      add a devices: entry for this name in the manifest",
      "6. baton sync                         writes files, configures agent-shim, offers to",
      "                                      create missing lane folders",
      "   baton check                        should print ok",
      "7. Sessions",
      "   bucket mode:     baton sessions sync",
      "   syncthing mode:  share the Syncthing folder, then baton sessions syncthing-setup",
      "8. baton sessions list, then baton resume, to confirm a session from the old Mac opens.",
    ],
  },
];

export function instructions(topic: string | undefined): { lines: string[]; exitCode: number } {
  if (topic === undefined) {
    const width = Math.max(...TOPICS.map((t) => t.name.length));
    return {
      lines: ["Guides (baton instructions <topic>):", ...TOPICS.map((t) => `  ${t.name.padEnd(width)}  ${t.summary}`)],
      exitCode: 0,
    };
  }
  const t = TOPICS.find((x) => x.name === topic);
  if (!t) return { lines: [`unknown topic "${topic}"; topics: ${TOPICS.map((x) => x.name).join(", ")}`], exitCode: 1 };
  return { lines: t.body, exitCode: 0 };
}
