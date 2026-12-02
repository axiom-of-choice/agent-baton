<p align="center"><img src="assets/logo.svg" width="160" alt="agent-baton logo"></p>

# agent-baton

Pass the baton to the next agent: when one Claude account hits its usage limit, your Claude Code session moves on to the next. Per-folder accounts, MCP servers and skills. Built on [agent-shim](https://github.com/ExaDev/agent-shim).

![Relay: lane folder, baton run, alpha-main hits its usage limit and passes the baton to alpha-second, then the ~/.claude-api profile when the pool is out](assets/relay.svg)

The command is `baton`.

## Scope

The relay, the budget, the handoff and session sync are for Claude Code, between Claude accounts. opencode gets the same MCP servers, skills and instructions per lane (`agents: [claude, opencode]`, `baton run --agent opencode`), with no accounts or failover. Moving a session from one agent to another (Claude Code to opencode or Codex) is not supported.

## Your data and your accounts

When a session moves to another account, the whole conversation goes to that account. The pool does this between the accounts of one lane, and a subscription belongs to one lane only. `baton run --account` and `baton resume --account` are not limited to the lane's own accounts: they accept any agent-shim identity on the Mac.

Each organization or workspace has its own data terms, for example a lane's Team or Enterprise plan and a personal subscription. You decide which sessions and which context may move between accounts, especially when the data is confidential. baton does not check this.

`baton sessions sync` uploads session transcripts, and memory notes, to the bucket you configure. They are encrypted with age.

agent-shim keeps several Claude accounts side by side and switches between them. A subscription is an agent-shim identity that signs in with a Claude account.

Each lane folder gets its own setup: account, MCP servers, skills and instructions. baton writes the files and configures agent-shim, and `baton run` launches the agent for the lane that owns the current directory.

- Account failover for Claude Code: subscriptions form an agent-shim pool, and agent-shim switches between them when one hits its limit. When every subscription is out and a subscription is listed first, `baton run` asks which account to use. It lists the `profile` accounts with today's and this month's spend against their budget. `--account` skips the question.
- Budget: accounts billed by API (`profile`) can have a daily and monthly USD limit.
- A SessionStart plugin for Claude Code points at sessions in the folder that stopped on a rate limit.
- Session sync between Macs, encrypted, through an S3-compatible bucket (Cloudflare R2) or Syncthing.
- Browse Claude Code sessions of every account and resume any of them with any account.

Switching accounts has a cost. The prompt cache belongs to one account, so the account that takes over reads the whole conversation again without it. The first turn after a switch is billed (or counted against the subscription limit) as fresh input for the full history. The longer the session, the more a switch costs. Set `compact` in the lane manifest (1 to 99) to compact the session when the account reaches that percent of its quota, which leaves less history to read again. The same applies when you `baton resume` a session with a different account.

## Requirements

- Node 22+
- [Claude Code](https://claude.com/claude-code)
- agent-shim 14.12.0 or later (tested with 14.12.0 and 14.20.1)
- macOS. This is the only system it was tested on.

## Quickstart

From nothing to `baton run` for one lane with one subscription. Replace `alpha` and `alpha-main` with your own names. A coding agent can do the setup for you: once the plugin is installed, Claude Code has it as the `baton:setup` skill.

1. Install agent-shim and baton, then the Claude Code plugin.

   ```sh
   npm i -g agent-shim
   npm i -g @axiom-of-choice/agent-baton
   claude plugin marketplace add axiom-of-choice/agent-baton
   claude plugin install baton@agent-baton
   ```

   To install baton from a clone instead, see [CONTRIBUTING.md](CONTRIBUTING.md).

2. Write the config.

   ```sh
   mkdir -p ~/.config/baton ~/baton-source/lanes ~/work/alpha
   cat > ~/.config/baton/config.yaml <<'YAML'
   source: ~/baton-source
   lanesDir: lanes
   YAML
   cat > ~/baton-source/lanes/alpha.yaml <<'YAML'
   lane: alpha
   dirs:
     - ~/work/alpha
   accounts:
     - subscription: alpha-main
   YAML
   ```

3. Sign in. It creates the agent-shim identity `alpha-main` and opens the browser for you to finish the login.

   ```sh
   baton login
   ```

   If it worked, you see `[added] identity alpha-main` and then `[logged in] alpha-main`.

4. See what `sync` will change. Nothing is written.

   ```sh
   baton check
   ```

   You see lines that start with `[would create]` and `[drift]`, and the exit code is 1.

5. Apply it.

   ```sh
   baton sync
   ```

   You see lines that start with `[created]` and `[shim]`.

6. Check again.

   ```sh
   baton check
   ```

   If it worked, it prints `ok`.

7. Check which account `baton run` would use.

   ```sh
   cd ~/work/alpha
   baton which
   ```

   You see `lane: alpha` and `account: subscription alpha-main`, then the command.

8. Launch.

   ```sh
   baton run
   ```

   Claude Code starts in the folder with the `alpha-main` account.

### Add a fallback account

Add a second subscription from the lane folder (or pass `--lane alpha`):

```sh
cd ~/work/alpha
baton account add alpha-second
```

It appends the subscription to `~/baton-source/lanes/alpha.yaml`, adds the agent-shim identity and opens the browser to sign in. If it worked, you see `[added] subscription alpha-second to lane alpha`, then `[added] identity alpha-second` and `[logged in] alpha-second`, then `run "baton sync" to apply`. `baton account add alpha-second --dry-run` prints only the first line and changes nothing.

Then `baton sync` and `baton check`. The subscriptions form an agent-shim pool: when `alpha-main` hits its limit, agent-shim moves to `alpha-second`.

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

`~/.claude-api` is a Claude config folder; `baton login` signs it in if it is signed out. When all subscriptions are out, `baton run` asks whether to use the profile or wait for the pool.

## Lanes

A lane is a name for one or more folders that share the same accounts, MCP servers, skills and instructions. The folders are what tie a session to its accounts: agent-shim applies the lane's setup by directory.

## Coming from one config folder per account

A common setup is one Claude config folder per account, with an alias for each, for example `alias claude-alpha='CLAUDE_CONFIG_DIR=~/.claude-alpha claude'`. You pick the account by typing the alias. Each folder keeps its own login and history, and nothing switches account when one runs out.

baton gives you two ways to bring such a folder into a lane. You can mix them in one lane.

- Keep the folder as a `profile` account: `- profile: ~/.claude-alpha`, with an optional `budget`. baton runs `claude` with `CLAUDE_CONFIG_DIR` set to that folder, the same as the alias does. The folder is used as it is. A lane with only `profile` accounts is valid. `baton run` starts the first account directly and does not fail over to the others; pick another with `--account <n>`. It asks only when the first account is a `profile` that is over its budget, and then it lists the `profile` accounts, with no pool to wait for. The lane's `skills` list is applied through agent-shim, so it does not reach a `profile` account. The lane's MCP servers and instructions reach it through files in the lane folder.
- Move the account to a `subscription`: `baton login` creates an agent-shim identity and you sign in again. It joins the pool and agent-shim switches accounts when one hits its limit. To bring the old history along, run `baton import-sessions --from ~/.claude-alpha`. It copies the transcripts of the lane's folders from `~/.claude-alpha/projects` into the `projects` folder of the lane's first account. It never changes `~/.claude-alpha`, never overwrites a file that already exists (a different one is reported as `[conflict]`), and does not copy memory notes: it prints a `claude-share-memory` command for them. Add `--dry-run` to see what it would copy.

The order of `accounts` matters. When a `subscription` is first, `baton run` uses the pool, and the `profile` accounts are offered when the pool is out. When a `profile` is first, it is used directly and the pool is not checked.

Your aliases keep working. `baton sync` writes the generated `CLAUDE.md` and `.mcp.json` links in the lane folders, files in baton's state folder, and agent-shim's configuration. It writes nothing inside `~/.claude-alpha` or any other `profile` folder. A Claude Code session started by an alias in a lane folder sees those two links, so it lists the lane's MCP servers, but it asks you to approve them. The `approve` setting in the manifest only reaches sessions started with `baton run`. If you turn on session sync, `baton sessions sync` and `baton sessions syncthing-setup` also read and write the `projects` folder of each `profile` account.

## Configure

The config file is `~/.config/baton/config.yaml` (or the path in `$BATON_CONFIG`, or `--config <path>`). `source` is the folder that relative paths resolve against. `lanesDir` holds one manifest per lane, as YAML files.

```yaml
source: ~/baton-source
lanesDir: lanes
skillsDir: skills            # default
stateDir: ~/.local/state/baton   # default
agentShimBin: agent-shim     # default

# Optional. Only needed to sync sessions between Macs.
sessions:
  mode: bucket               # bucket or syncthing
  bucket:
    endpoint: https://<account-id>.r2.cloudflarestorage.com
    name: baton-sessions
    region: auto             # default
    credentialsFile: ~/.config/baton/r2-credentials   # default
    keyFile: ~/.config/baton/sessions.key             # default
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
agents: [claude, opencode]   # default: [claude]
```

A `profile` account is a path to a Claude config directory. baton runs the agent with it as `CLAUDE_CONFIG_DIR`.

```yaml
lane: bravo
dirs:
  - ~/work/bravo
accounts:
  - subscription: bravo-main
compact: 80                  # optional, 1 to 99
```

## Commands

`baton instructions` lists step-by-step guides: `baton instructions resume` to recover a session, `baton instructions new-mac` to set up another Mac.

Setup

- `baton sync` writes the files and configures agent-shim.
- `baton check` reports what `sync` would change, without changing anything.
- `baton account add <name> [--lane <name>] [--dry-run]` adds a new subscription (agent-shim identity) to a lane's manifest, then signs in to it. With no `--lane` it uses the lane that owns the current directory. It refuses a name already used by another lane.
- `baton login [account]` adds the missing agent-shim identities and signs in. With no argument it handles every subscription whose identity is missing and every profile that is signed out. With an account (a subscription name or a profile folder) it signs that one in again.
- `baton device` prints the device name used to pick per-device folders.
- `baton import-sessions --from <configDir> [--lane <name>] [--dry-run]` copies a lane's transcripts from an old Claude config folder into the folder its baton account uses.

Launching

- `baton run [--agent claude|opencode] [--account <n>] [--ignore-budget]` launches the agent for the lane that owns this directory. `--account` takes an account number or an agent-shim identity name. `--ignore-budget` lets `--account` use a profile that is over its budget.
- `baton which` takes the same flags and shows the agent, account and command that `run` would use.

Sessions

- `baton sessions list [--days <n>] [--stopped] [--here] [--all] [--json]` lists sessions of every account with their account, newest first. A device column follows the account: `local` for sessions first uploaded from this Mac, the Mac's name otherwise, `origin→last` when another Mac wrote the latest content, `?` when unknown. `--json` adds `device`, `lastDevice` and `local`. It reads `<stateDir>/session-devices.json`, which every sync refreshes.
- `baton resume [text] [--account <name>] [--days <n>] [--yes]` picks a session and an account and continues it from the right folder. A session running in the background (`claude --bg`) is stopped first, or opened with `claude attach`, as you choose.
- `baton sessions init` creates the age key for the bucket. It never overwrites an existing key.
- `baton sessions sync [--dry-run] [--quiet] [--timestamp]` uploads and downloads transcripts.
- `baton sessions status` shows mode, roots and counts.
- `baton sessions switch <session-id> [--to <n>] [--root <profile>]` lists a session's branches, or picks the one Claude continues.
- `baton sessions forget <session-id> [--yes] [--dry-run]` stops syncing a session.
- `baton sessions backfill-devices --others <device> [--dry-run]` is a one-time command for entries uploaded before devices were tracked: files present on this Mac get this device, the rest get `--others`. Run it once, on the Mac that never downloaded the other Mac's uploads, with `--others` set to the other Mac's name (`baton device`). Entries that already have a device are untouched.
- `baton sessions syncthing-setup [--dry-run] [--switch]` moves the `projects` folder of `~/.claude` and of each `profile` account into the Syncthing folder and leaves a symlink.

Handoff

- `baton handoff show [--cwd <dir>]` prints the sessions in a folder that stopped on a usage limit. `baton handoff read` is the SessionStart hook the plugin calls.

## Session sync

- Content is encrypted with age. Object names are HMACs, so the bucket shows no session ids or paths.
- Every write is conditional, so two Macs cannot overwrite each other.
- It never deletes. `sessions forget` marks the session forgotten in the bucket and moves local files to `<stateDir>/forgotten`.
- Every Mac must run a baton version with device tracking: older versions rebuild manifest entries and drop `device` and `lastDevice`.
- If two Macs extend the same transcript, the branches are merged. `sessions switch` shows them and picks the one Claude continues.

## Secrets

Bucket credentials and the age key live in `~/.config/baton` with mode 600. They are never in the config file. The credentials file has two lines:

```
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
```

## Troubleshooting

- `baton check` or `baton sync` prints `[missing] identity alpha-main: run "baton login alpha-main"`: the agent-shim identity does not exist yet. Run the command it names.
- `baton check` exits 1. Each line says why:
  - `[missing dir] <path>`: a lane folder does not exist. Create it, or run `baton sync` and answer `y` to `create <path> for lane <name>? [y/N]`.
  - `[drift] ...`: agent-shim differs from the manifests. Run `baton sync`.
  - `[conflict] <path>: ...`: baton wants to write a file that already exists and baton did not generate it.
  - `[error] ...`: agent-shim failed; the line carries its message.
  - `[invalid] ...` (exit 2): a config or manifest does not validate.
- `run "baton sync" first`: `baton run` found no lane manifests. Run `baton sync`.
- `no lane for <path>`: the current folder is not under any lane's `dirs`.
- The SessionStart hook does nothing in Claude Code: the plugin runs `baton handoff read`, so `baton` must be on the `PATH` of the shell that started Claude Code. Check with `which baton` in that shell.
- `baton run` asks which account to use: every subscription in the pool is out of quota and a subscription is listed first. The first line is agent-shim's own message, or `pool <name> has no member with quota`. The list shows each `profile` account with today's and this month's spend against its budget, and `wait for pool <name>`. Without a terminal it prints `no terminal to ask; pass --account <n>`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
