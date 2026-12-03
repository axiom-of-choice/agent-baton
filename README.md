<p align="center"><img src="assets/logo.svg" width="160" alt="agent-laneswap logo"></p>

# agent-laneswap

Pass the baton to the next agent. When one Claude account hits its usage limit, your Claude Code session moves on to the next; before that, laneswap warns you, and a handoff note lets Codex or opencode pick up the work. Per-folder accounts, MCP servers, skills and instructions. Built on [agent-shim](https://github.com/ExaDev/agent-shim).

![Relay: lane folder, laneswap run, alpha-main hits its usage limit and passes the baton to alpha-second, then the ~/.claude-api profile when the pool is out](assets/relay.svg)

The command is `laneswap`.

## Open to contributions: please test and report

laneswap is new (0.x) and tested only on two Macs. Testing on other setups is the most useful contribution: other macOS versions, Linux, other account mixes, Codex and opencode lanes.

To report a problem, [open an issue](https://github.com/axiom-of-choice/agent-laneswap/issues/new/choose) with the bug or feature template. Include `laneswap --version`, `agent-shim --version`, `claude --version`, your OS, the command you ran and its literal output, with secrets removed. PRs are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Supported agents

| Agent | Per-lane config (MCP, skills, instructions) | Account pool and failover | Budget | Handoff note | Session sync and resume | Usage (`laneswap usage`) |
|---|---|---|---|---|---|---|
| Claude Code | yes | yes | yes | yes | yes | yes, plus a warning before the limit |
| opencode | yes (`agents: [claude, opencode]`, `laneswap run --agent opencode`) | no | no | pickup only (`laneswap pickup --to opencode`) | no | no |
| Codex | yes (`agents: [claude, codex]`, `laneswap run --agent codex`) | no | no | pickup only (`laneswap pickup --to codex`) | no | yes, no warning |

## Current limits

- Tested only on macOS.
- Failover is between Claude accounts only.
- A session cannot move from one agent to another. `laneswap handoff` writes a note and `laneswap pickup` starts claude, opencode or codex on it, but the conversation itself does not move. Codex has its own login per lane and no pool: laneswap does not move a Codex session to another account.
- opencode lanes share one opencode login: laneswap only points `OPENCODE_CONFIG` at the lane's config, so the lane's accounts do not apply to opencode, and `laneswap usage` has no opencode row. Both are open gaps; contributions welcome.
- `profile` accounts do not join the pool and do not get the lane's `skills`.
- A session started by an alias in a lane folder asks you to approve the lane's MCP servers; the `approve` setting only reaches `laneswap run`.
- agent-shim switches accounts when one hits its limit. laneswap only reads the usage agent-shim has stored (`laneswap usage`) and warns before the limit; it does not call Anthropic itself.

## Your data and your accounts

When a session moves to another account, the whole conversation goes to that account. The pool does this between the accounts of one lane, and a subscription belongs to one lane only. `laneswap run --account` and `laneswap resume --account` are not limited to the lane's own accounts: they accept any agent-shim identity on the Mac.

Each organization or workspace has its own data terms, for example a lane's Team or Enterprise plan and a personal subscription. You decide which sessions and which context may move between accounts, especially when the data is confidential. laneswap does not check this.

`laneswap sessions sync` uploads session transcripts, and memory notes, to the bucket you configure. They are encrypted with age.

agent-shim keeps several Claude accounts side by side and switches between them. A subscription is an agent-shim identity that signs in with a Claude account.

Each lane folder gets its own setup: account, MCP servers, skills and instructions. laneswap writes the files and configures agent-shim, and `laneswap run` launches the agent for the lane that owns the current directory.

- Account failover for Claude Code: subscriptions form an agent-shim pool, and agent-shim switches between them when one hits its limit. When every subscription is out and a subscription is listed first, `laneswap run` asks which account to use. It lists the `profile` accounts with today's and this month's spend against their budget. `--account` skips the question.
- Budget: accounts billed by API (`profile`) can have a daily and monthly USD limit.
- A SessionStart plugin for Claude Code points at sessions in the folder that stopped on a rate limit.
- Session sync between Macs, encrypted, through an S3-compatible bucket (Cloudflare R2) or Syncthing.
- Browse Claude Code sessions of every account and resume any of them with any account.

Switching accounts has a cost. The prompt cache belongs to one account, so the account that takes over reads the whole conversation again without it. The first turn after a switch is billed (or counted against the subscription limit) as fresh input for the full history. The longer the session, the more a switch costs. Set `compact` in the lane manifest (1 to 99) to compact the session when the account reaches that percent of its quota, which leaves less history to read again. The same applies when you `laneswap resume` a session with a different account.

## Requirements

- Node 22+
- [Claude Code](https://claude.com/claude-code)
- agent-shim 14.12.0 or later (tested with 14.12.0 and 14.20.1)
- macOS. This is the only system it was tested on.

## Quickstart

From nothing to `laneswap run` for one lane with one subscription. Replace `alpha` and `alpha-main` with your own names. A coding agent can do the setup for you: once the plugin is installed, Claude Code has it as the `laneswap:setup` skill.

1. Install agent-shim and laneswap, then the Claude Code plugin.

   ```sh
   npm i -g agent-shim
   npm i -g agent-laneswap
   claude plugin marketplace add axiom-of-choice/agent-laneswap
   claude plugin install laneswap@agent-laneswap
   ```

   To install laneswap from a clone instead, see [CONTRIBUTING.md](CONTRIBUTING.md).

2. Write the config.

   ```sh
   mkdir -p ~/.config/laneswap ~/laneswap-source/lanes ~/work/alpha
   cat > ~/.config/laneswap/config.yaml <<'YAML'
   source: ~/laneswap-source
   lanesDir: lanes
   YAML
   cat > ~/laneswap-source/lanes/alpha.yaml <<'YAML'
   lane: alpha
   dirs:
     - ~/work/alpha
   accounts:
     - subscription: alpha-main
   YAML
   ```

3. Sign in. It creates the agent-shim identity `alpha-main` and opens the browser for you to finish the login.

   ```sh
   laneswap login
   ```

   If it worked, you see `[added] identity alpha-main` and then `[logged in] alpha-main`.

4. See what `sync` will change. Nothing is written.

   ```sh
   laneswap check
   ```

   You see lines that start with `[would create]` and `[drift]`, and the exit code is 1.

5. Apply it.

   ```sh
   laneswap sync
   ```

   You see lines that start with `[created]` and `[shim]`.

6. Check again.

   ```sh
   laneswap check
   ```

   If it worked, it prints `ok`.

7. Check which account `laneswap run` would use.

   ```sh
   cd ~/work/alpha
   laneswap which
   ```

   You see `lane: alpha` and `account: subscription alpha-main`, then the command.

8. Launch.

   ```sh
   laneswap run
   ```

   Claude Code starts in the folder with the `alpha-main` account.

### Add a fallback account

Add a second subscription from the lane folder (or pass `--lane alpha`):

```sh
cd ~/work/alpha
laneswap account add alpha-second
```

It appends the subscription to `~/laneswap-source/lanes/alpha.yaml`, adds the agent-shim identity and opens the browser to sign in. If it worked, you see `[added] subscription alpha-second to lane alpha`, then `[added] identity alpha-second` and `[logged in] alpha-second`, then `run "laneswap sync" to apply`. `laneswap account add alpha-second --dry-run` prints only the first line and changes nothing.

Then `laneswap sync` and `laneswap check`. The subscriptions form an agent-shim pool: when `alpha-main` hits its limit, agent-shim moves to `alpha-second`.

To offer an API-billed account when every subscription is out, add a `profile` with a budget to the manifest by hand. `account add` only adds subscriptions.

```yaml
accounts:
  - subscription: alpha-main
  - subscription: alpha-second
  - profile: ~/.claude-api
    budget:
      dailyUsd: 20
      monthlyUsd: 300
```

`~/.claude-api` is a Claude config folder; `laneswap login` signs it in if it is signed out. When all subscriptions are out, `laneswap run` asks whether to use the profile or wait for the pool.

### Watch usage and hand off

```sh
laneswap usage                              # 5-hour and 7-day usage per account
laneswap handoff                            # write a note when you stop work
laneswap pickup --to codex                  # start Codex on the latest note
laneswap login --agent codex                # one-time Codex sign-in, needs `codex` in the lane's `agents`
```

The plugin warns you in Claude Code when an account passes `usageWarnAt` (default 0.8) of a limit. To change it, set `usageWarnAt: 0.9` in `config.yaml`. See Commands for the options.

## Lanes

A lane is a name for one or more folders that share the same accounts, MCP servers, skills and instructions. The folders are what tie a session to its accounts: agent-shim applies the lane's setup by directory.

## Coming from one config folder per account

A common setup is one Claude config folder per account, with an alias for each, for example `alias claude-alpha='CLAUDE_CONFIG_DIR=~/.claude-alpha claude'`. You pick the account by typing the alias. Each folder keeps its own login and history, and nothing switches account when one runs out.

laneswap gives you two ways to bring such a folder into a lane. You can mix them in one lane.

- Keep the folder as a `profile` account: `- profile: ~/.claude-alpha`, with an optional `budget`. laneswap runs `claude` with `CLAUDE_CONFIG_DIR` set to that folder, the same as the alias does. The folder is used as it is. A lane with only `profile` accounts is valid. `laneswap run` starts the first account directly and does not fail over to the others; pick another with `--account <n>`. It asks only when the first account is a `profile` that is over its budget, and then it lists the `profile` accounts, with no pool to wait for. The lane's `skills` list is applied through agent-shim, so it does not reach a `profile` account. The lane's MCP servers and instructions reach it through files in the lane folder.
- Move the account to a `subscription`: `laneswap login` creates an agent-shim identity and you sign in again. It joins the pool and agent-shim switches accounts when one hits its limit. To bring the old history along, run `laneswap import-sessions --from ~/.claude-alpha`. It copies the transcripts of the lane's folders from `~/.claude-alpha/projects` into the `projects` folder of the lane's first account. It never changes `~/.claude-alpha`, never overwrites a file that already exists (a different one is reported as `[conflict]`), and does not copy memory notes: it prints a `claude-share-memory` command for them. Add `--dry-run` to see what it would copy.

The order of `accounts` matters. When a `subscription` is first, `laneswap run` uses the pool, and the `profile` accounts are offered when the pool is out. When a `profile` is first, it is used directly and the pool is not checked.

Your aliases keep working. `laneswap sync` writes the generated `CLAUDE.md` and `.mcp.json` links in the lane folders, files in laneswap's state folder, and agent-shim's configuration. It writes nothing inside `~/.claude-alpha` or any other `profile` folder. A Claude Code session started by an alias in a lane folder sees those two links, so it lists the lane's MCP servers, but it asks you to approve them. The `approve` setting in the manifest only reaches sessions started with `laneswap run`. If you turn on session sync, `laneswap sessions sync` and `laneswap sessions syncthing-setup` also read and write the `projects` folder of each `profile` account.

## Configure

The config file is `~/.config/laneswap/config.yaml` (or the path in `$LANESWAP_CONFIG`, or `--config <path>`). `source` is the folder that relative paths resolve against. `lanesDir` holds one manifest per lane, as YAML files.

```yaml
source: ~/laneswap-source
lanesDir: lanes
skillsDir: skills            # default
stateDir: ~/.local/state/laneswap   # default
usageWarnAt: 0.8             # default; warn when an account passes this share (0 to 1) of a limit
agentShimBin: agent-shim     # default

# Optional. Only needed to sync sessions between Macs.
sessions:
  mode: bucket               # bucket or syncthing
  bucket:
    endpoint: https://<account-id>.r2.cloudflarestorage.com
    name: laneswap-sessions
    region: auto             # default
    credentialsFile: ~/.config/laneswap/r2-credentials   # default
    keyFile: ~/.config/laneswap/sessions.key             # default
  syncthing:
    folder: ~/agent-sync     # default
```

Lane manifests, `lanes/alpha.yaml` and `lanes/bravo.yaml`:

```yaml
lane: alpha
dirs:
  - ~/work/alpha
devices:                     # optional, different folders on another Mac
  macbook-air:
    dirs:
      - ~/code/alpha
instructions:
  - instructions/alpha.md
skills: all                  # or a list of skill names
mcp:
  file: mcp/alpha.json
  approve: all               # or a list of server names
accounts:                    # subscriptions form an agent-shim pool; profiles are offered when it is exhausted, if a subscription is first
  - subscription: alpha-main
  - subscription: alpha-second
  - profile: ~/.claude-api   # separate Claude config dir, e.g. API or Vertex billing
    budget:
      dailyUsd: 20
      monthlyUsd: 300
agents: [claude, opencode, codex]   # default: [claude]
```

A `profile` account is a path to a Claude config directory. laneswap runs the agent with it as `CLAUDE_CONFIG_DIR`.

```yaml
lane: bravo
dirs:
  - ~/work/bravo
accounts:
  - subscription: bravo-main
compact: 80                  # optional, 1 to 99
```

## Codex

A lane with `codex` in `agents` gets its own Codex home at `<stateDir>/codex/<lane>/`, used as `CODEX_HOME` by `laneswap run --agent codex` and `laneswap pickup --to codex`. Codex keeps its login, sessions and config in that folder, so each lane signs in on its own: `laneswap login --agent codex`.

`laneswap sync` writes two things there:

- `AGENTS.md`: the lane's `instructions` files, inlined (Codex has no `@import`). Codex reads at most 32 KiB of it; `sync` warns when it is longer.
- `config.toml`: the lane's MCP servers as `[mcp_servers.<name>]` tables, between the lines `# >>> laneswap (generated; edit the manifest)` and `# <<< laneswap`. Codex writes to this file too (it records the folders you trust), so laneswap only replaces its own block and leaves the rest as it is.

`skills` and `mcp.approve` do not apply to Codex.

## Commands

`laneswap instructions` lists step-by-step guides: `laneswap instructions resume` to recover a session, `laneswap instructions new-mac` to set up another Mac.

Setup

- `laneswap sync` writes the files and configures agent-shim.
- `laneswap check` reports what `sync` would change, without changing anything.
- Stale agent-shim objects: a pool or profile named `laneswap-*` that no lane produces any more (for example after you remove a lane), and the rules that point at it. `check` and `sync` list them as `[stale] pool laneswap-x`; this does not change the exit code. `laneswap sync --prune` removes them, rules first, then pools, then profiles (`[pruned] agent-shim ...`). Names without the `laneswap-` prefix are never touched, and a pool skipped because its identity is missing is not pruned.
- `laneswap account add <name> [--lane <name>] [--dry-run]` adds a new subscription (agent-shim identity) to a lane's manifest, then signs in to it. With no `--lane` it uses the lane that owns the current directory. It refuses a name already used by another lane.
- `laneswap account list [--lane <name>] [--json]` lists each lane's accounts with their type and the 5-hour and 7-day usage agent-shim has stored (no network; the usage columns are empty when agent-shim cannot be read).
- `laneswap account remove <name> --lane <name>` removes a subscription (by name) or a profile (by path as written) from the lane's manifest. It refuses the last account of a lane. The agent-shim identity stays; run `laneswap sync` to apply.
- `laneswap lane add <name> --dir <path>... [--agent claude|codex|opencode]... [--account <subscription>]... [--profile <configDir>]...` writes `<lanesDir>/<name>.yaml` with the folders, agents and accounts you give. It needs at least one `--dir` and one account, and refuses a lane that already exists. Then run `laneswap login` and `laneswap sync`.
- `laneswap lanes [--json]` lists the lanes in `lanes.json` with their agents, accounts, folders on this device and pool. It needs `laneswap sync` to have run.
- `laneswap login [account] [--agent claude|codex] [--lane <lane>]` adds the missing agent-shim identities and signs in. With no argument it handles every subscription whose identity is missing and every profile that is signed out, then every Codex lane that is signed out. With an account (a subscription name or a profile folder) it signs that one in again. `--agent codex` signs in only the Codex lanes; add `--lane` for one lane.
- `laneswap config path|get <key>|set <key> <value>|unset <key> [--config <path>]` reads and edits the global config. `path` prints the file, and `-> <target>` when it is a symlink. `get` prints the value with the defaults applied (`laneswap config get usageWarnAt` prints `0.8` when the file does not set it); `sessions.bucket` prints as YAML. `set` reads the value as a YAML scalar (`0.5` is a number, `true` a boolean, `15m` text), checks the whole file against the schema and puts the old text back if it does not validate. `unset` removes the key. Comments are kept and a symlinked config stays a symlink. Keys that are not in the schema fail with `unknown key <key>`.
- `laneswap status [--config <path>]` prints, for the current directory, one line per fact: the lane and its agents (or `no lane owns this folder`), the account `run` would use (`would ask (<reason>)` when `run` would stop to ask; it never asks), the stored usage of the lane's accounts, the latest handoff note, the sessions mode, the time of the last sync (mtime of `sessions-state.json`), the newest `error`/`fail` line of the sync log when it is newer than the last sync, and whether auto-sync is installed and loaded. A part that cannot be read prints `unknown (<reason>)` and the rest goes on; the exit code is 0. It makes the same pool probe as `laneswap which`.
- `laneswap doctor [--offline] [--config <path>]` prints `ok|warn|fail <check>: <detail>` per check and exits 1 when any is `fail`. Checks: config loads; `lanes.json` exists; `agent-shim --version` answers; pending changes of `check` (warn); stale `laneswap-*` objects and leftover `baton-*` pools or profiles (warn, with the command that removes them); every subscription identity exists in agent-shim; each Codex lane has `auth.json` (only its existence is checked); in bucket mode, `sessions.key` and the credentials file exist with mode 600 (only `stat`), and the bucket answers and its format is supported (one GET of `_format`; `--offline` skips it); `sessions.autoSync` matches an installed, loaded LaunchAgent (warn); and `laneswap@agent-laneswap` is listed in `$CLAUDE_CONFIG_DIR` or `~/.claude`'s `plugins/installed_plugins.json` (warn, `unknown` when that file cannot be read). It never writes or signs in.
- `laneswap device` prints the device name used to pick per-device folders.
- `laneswap import-sessions --from <configDir> [--lane <name>] [--dry-run]` copies a lane's transcripts from an old Claude config folder into the folder its laneswap account uses.

Launching

- `laneswap run [--agent claude|opencode|codex] [--account <n>] [--ignore-budget]` launches the agent for the lane that owns this directory. `--account` takes an account number or an agent-shim identity name. `--ignore-budget` lets `--account` use a profile that is over its budget.
- `laneswap which` takes the same flags and shows the agent, account and command that `run` would use.

Sessions

- `laneswap sessions list [--days <n>] [--stopped] [--here] [--all] [--json]` lists sessions of every account with their account, newest first. A device column follows the account: `local` for sessions first uploaded from this Mac, the Mac's name otherwise, `origin→last` when another Mac wrote the latest content, `?` when unknown. `--json` adds `device`, `lastDevice` and `local`. It reads `<stateDir>/session-devices.json`, which every sync refreshes.
- `laneswap resume [text] [--account <name>] [--days <n>] [--yes] [--no-sync]` picks a session and an account and continues it from the right folder. In bucket mode it first syncs just that session (`laneswap sessions sync --session <id>`); if the sync fails it warns and continues with the local copy, and `--no-sync` skips it. A session running in the background (`claude --bg`) is stopped first, or opened with `claude attach`, as you choose.
- `laneswap sessions init` creates the age key for the bucket. It never overwrites an existing key.
- `laneswap sessions sync [--dry-run] [--quiet] [--timestamp] [--session <id>]` uploads and downloads transcripts. With `--session`, only that session's transcript (any profile) and its subagent folder are synced; every other entry in the bucket manifest and in the local state file stays as it was.
- `laneswap sessions log [-n <lines>] [--config <path>]` prints the last lines (default 40) of `<stateDir>/sessions-sync.log`, the file the auto-sync LaunchAgent writes; `no sync log yet at <path>` when there is none.
- `laneswap sessions status` shows mode, roots and counts.
- `laneswap sessions auto-sync install [--every <N>m]|uninstall|status [--config <path>]` runs `sessions sync` every `sessions.autoSync` minutes with a macOS LaunchAgent (`~/Library/LaunchAgents/app.laneswap.sessions-sync.plist`). `install` needs `sessions.mode: bucket`; `--every 15m` writes `sessions.autoSync` into the config (comments are kept) before installing, and without it the existing `sessions.autoSync` is used. `uninstall` also removes `sessions.autoSync` from the config, which every Mac that uses it shares.
- `laneswap sessions switch <session-id> [--to <n>] [--root <profile>]` lists a session's branches, or picks the one Claude continues.
- `laneswap sessions forget <session-id> [--yes] [--dry-run]` stops syncing a session.
- `laneswap sessions backfill-devices --others <device> [--dry-run]` is a one-time command for entries uploaded before devices were tracked: files present on this Mac get this device, the rest get `--others`. Run it once, on the Mac that never downloaded the other Mac's uploads, with `--others` set to the other Mac's name (`laneswap device`). Entries that already have a device are untouched.
- `laneswap sessions syncthing-setup [--dry-run] [--switch]` moves the `projects` folder of `~/.claude` and of each `profile` account into the Syncthing folder and leaves a symlink.

Handoff

- `laneswap handoff [--reason limit|manual] [--note <file>]` writes a Markdown handoff note for the lane that owns the current directory: the last task and answer of the newest Claude session, the git status, the diff and the recent commits. It goes to `<stateDir>/handoffs/<lane>/HANDOFF-<time>.md` and `HANDOFF-latest.md`, readable by you only, with API keys, tokens and passwords replaced by `[redacted]` (a fixed pattern list; it does not promise to find every secret). `--note` adds a text file of your own.
- `laneswap pickup [--to claude|opencode|codex] [--note <path>]` starts the agent with a prompt that tells it to read the latest note (or `--note`) and continue.
- `laneswap handoff show [--cwd <dir>]` prints the sessions in a folder that stopped on a usage limit. `laneswap handoff read` is the SessionStart hook the plugin calls.

Usage

- `laneswap usage [--refresh] [--json]` prints one row per lane and account: 5-hour and 7-day usage, when each resets (local time) and how old the numbers are. It reads `agent-shim account show --json`, which holds the last numbers seen in the headers of responses that went through agent-shim, so it makes no network call. `--refresh` asks Anthropic for new ones; that endpoint is rate-limited, so use it only when you need it. `profile` accounts show `-`. A lane with Codex gets an extra `codex` row, read from the newest `rate_limits` line in that lane's Codex session files; it stays empty until Codex has run in the lane.
- `laneswap usage check` is the UserPromptSubmit hook the plugin calls. When the session's agent-shim account is at `usageWarnAt` (default 80%) of its 5-hour or 7-day limit, it shows a warning once per session and window, and gives it to Claude as context. It ignores data older than 6 hours and stays silent for `profile` accounts. The warned windows are kept in `<stateDir>/usage-warned.json`.
- The SessionStart hook also prints `laneswap: account <name>: 5h <n>%, 7d <m>%.` for an agent-shim account with data newer than 6 hours.

## Session sync

- When it runs, bucket mode: at session start (`laneswap handoff read`) and at session end (the plugin's SessionEnd hook runs `laneswap sessions sync-detached`), each as a detached `laneswap sessions sync --quiet --timestamp` that never blocks the session. With `laneswap sessions auto-sync install --every 15m`, a macOS LaunchAgent also runs it every 15 minutes; `laneswap sync` reminds you when `autoSync` is set and the LaunchAgent is missing or on another interval. In Syncthing mode none of this runs; Syncthing moves the files itself. You can still run `laneswap sessions sync` by hand.
- Every run, hook or LaunchAgent, appends to `<stateDir>/sessions-sync.log`.
- Two syncs on one Mac never overlap: a second one exits at once.
- Content is encrypted with age. Object names are HMACs, so the bucket shows no session ids or paths.
- Every write is conditional, so two Macs cannot overwrite each other.
- Each sync first reads `_format` in the bucket and stops without writing if a newer laneswap changed the bucket format; upgrade laneswap on that Mac.
- It never deletes. `sessions forget` marks the session forgotten in the bucket and moves local files to `<stateDir>/forgotten`.
- Every Mac must run a laneswap version with device tracking: older versions rebuild manifest entries and drop `device` and `lastDevice`.
- Do not continue the same session on two Macs at the same time: it makes two branches of one transcript. Sync keeps both and never overwrites; `laneswap sessions switch <session-id>` shows them and picks the one Claude continues. Keep one session open on one Mac at a time.
- If two Macs extend the same transcript, the branches are merged. `sessions switch` shows them and picks the one Claude continues.
- A merge is recorded in the bucket manifest. The first time you resume a merged session, Claude Code prints a line saying when it was merged, on which Mac and how many branches it has; `laneswap resume` prints it every time, and `laneswap sessions list` marks the row `MERGED`.
- Memory notes (`.md`) are not merged. If a note changed on both Macs since the last sync, the local file stays and the other Mac's version is saved next to it as `<name>.conflict-<device>-<time>.md`, for example `MEMORY.conflict-macbook-air-2026-12-02T18-00-32-123Z.md` (`<time>` is the UTC time of the sync with `:` and `.` turned into `-`; a `-2`, `-3` follows if the name exists). Conflict copies are never synced. Merge them by hand and delete the copy.

## Secrets

Bucket credentials and the age key live in `~/.config/laneswap` with mode 600. They are never in the config file. The credentials file has two lines:

```
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
```

## Troubleshooting

- `laneswap check` or `laneswap sync` prints `[missing] identity alpha-main: run "laneswap login alpha-main"`: the agent-shim identity does not exist yet. Run the command it names.
- `laneswap check` exits 1. Each line says why:
  - `[missing dir] <path>`: a lane folder does not exist. Create it, or run `laneswap sync` and answer `y` to `create <path> for lane <name>? [y/N]`.
  - `[drift] ...`: agent-shim differs from the manifests. Run `laneswap sync`.
  - `[conflict] <path>: ...`: laneswap wants to write a file that already exists and laneswap did not generate it.
  - `[error] ...`: agent-shim failed; the line carries its message.
  - `[invalid] ...` (exit 2): a config or manifest does not validate.
- `run "laneswap sync" first`: `laneswap run` found no lane manifests. Run `laneswap sync`.
- `no lane for <path>`: the current folder is not under any lane's `dirs`.
- The SessionStart hook does nothing in Claude Code: the plugin runs `laneswap handoff read`, so `laneswap` must be on the `PATH` of the shell that started Claude Code. Check with `which laneswap` in that shell.
- `laneswap run` asks which account to use: every subscription in the pool is out of quota and a subscription is listed first. The first line is agent-shim's own message, or `pool <name> has no member with quota`. The list shows each `profile` account with today's and this month's spend against its budget, and `wait for pool <name>`. Without a terminal it prints `no terminal to ask; pass --account <n>`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
