# Contributing

## Reporting issues

Use the [bug or feature form](https://github.com/axiom-of-choice/agent-laneswap/issues/new/choose). A useful bug report has:

- what happened and what you expected;
- the command you ran and its literal output;
- the versions: `laneswap --version`, `agent-shim --version`, `claude --version`, `codex` or `opencode` if used, and your OS;
- an excerpt of the lane config, if it matters;
- no tokens, keys or private paths.

## Setup

Node 22+.

```sh
npm install
npm run build
npm test
npm run typecheck
```

## Layout of `src/`

- `cli.ts`: the `laneswap` command and its options.
- `commands/`: one file per command group (`sync` and `check`, `login`, `account`, `run` and `which`, `resume`, `sessions`, `import-sessions`, `instructions`, `handoff-note`, `pickup`, `usage`), plus config and manifest loading in `lanes.ts`.
- `manifest/`: the config and lane manifest schemas (zod) and their loading.
- `compile/`: turns manifests into a plan of file operations and agent-shim operations, and validates it. `compile/codex.ts` renders a Codex lane's `AGENTS.md` and the MCP block of its `config.toml`.
- `apply/`: writes the plan's files; it never overwrites a file laneswap did not generate.
- `shim/`: runs agent-shim (`runner.ts`) and brings its identities, profiles, rules and pools to the plan (`sync.ts`).
- `launch/`: finds the lane that owns a folder, chooses the account, builds the command `run` executes.
- `budget/`: reads a profile's transcripts to add up today's and this month's spend.
- `handoff/`: finds sessions that stopped on a usage limit; the SessionStart hook prints them.
  - `handoff/note.ts`: builds the handoff note from the last exchange of a session and the git state.
  - `handoff/redact.ts`: replaces API keys, tokens and passwords in a note with `[redacted]`.
- `usage/`: reads account usage for `laneswap usage` and the UserPromptSubmit warning; `shim.ts` parses agent-shim, `codex.ts` reads Codex session files, `warn.ts` decides when to warn.
- `sessions/`: session listing, encryption, merge and sync through the bucket or Syncthing.
- `device.ts`, `paths.ts`, `terminal.ts`, `version.ts`: device name, path expansion, terminal input, version.

## Tests

`npm test` runs vitest. Every change comes with a test.

`test/fixtures/agent-shim/` holds the raw output of agent-shim commands. `NOTES.md` there says how each was captured and what was observed. Tests that parse agent-shim output use these files. To add one, run the command against an agent-shim with isolated state (below), save its stdout as it came, and note it in `NOTES.md`.

## Try it without touching your real setup

Use a test config and isolated agent-shim state:

```sh
npm run build && npm link
T=$(mktemp -d)
export AGENT_SHIM_HOME=$T/shim AGENT_SHIM_CLAUDE_HOME=$T/claude
unset CLAUDE_CONFIG_DIR
export LANESWAP_CONFIG=$T/config.yaml     # or pass --config <path> to each command
```

Write `$T/config.yaml` and a lane manifest as in the README Quickstart, with absolute paths under `$T`, then run `laneswap check`. Do not run `laneswap login` in this setup; it opens the browser.

To install from a clone, run `npm install && npm run build && npm link`, then install the plugin as in the README.

## The plugin

```sh
claude plugin validate .
claude plugin validate plugin/laneswap
```

## Pull requests

- Write code, comments, messages and docs in English.
- Commit messages are in the imperative, like the history (`git log --format=%s`): "Add laneswap login to add identities and sign in to accounts".
- Run `npm test && npm run typecheck` before opening a PR.

## Release

1. Set the new version in `package.json`, `plugin/laneswap/.claude-plugin/plugin.json` and `src/version.ts`.
2. `npm run build && npm test`, then `npm pack --dry-run`.
3. Tag `vX.Y.Z` and push the tag.
4. `npm publish --access public`.
