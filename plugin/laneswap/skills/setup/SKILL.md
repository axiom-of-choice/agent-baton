---
name: setup
description: Install and configure laneswap (per-lane profiles and account failover for Claude Code, on top of agent-shim; opencode and Codex get per-lane config and handoff pickup) on a Mac. Use when the user asks to install laneswap, set it up, add a lane, set up session sync, or move laneswap to another Mac.
---

# Set up laneswap

Work in this order. Ask the user for anything marked "ask"; never guess account names, folders or bucket details.

## 1. Check prerequisites

```sh
node --version          # needs 22 or later
claude --version
agent-shim --version    # needs 14.12.0 or later (tested with 14.12.0 and 14.20.1)
laneswap --version         # already installed?
```

If agent-shim is missing, install it with `npm i -g agent-shim`. If it is older than the version above, tell the user; laneswap cannot work with it.

## 2. Install laneswap

From npm:

```sh
npm i -g agent-laneswap
```

Or from the repo, when the user wants an unreleased version:

```sh
git clone https://github.com/axiom-of-choice/agent-laneswap.git
cd agent-laneswap && npm install && npm run build && npm link
```

Then the plugin:

```sh
claude plugin marketplace add axiom-of-choice/agent-laneswap
claude plugin install laneswap@agent-laneswap
```

## 3. Write the config

Ask: where the source folder should live (default `~/laneswap-source`), and whether it already exists, for example in a synced folder. If the user already has a config elsewhere, link it instead of writing a new one: `ln -s <their file> ~/.config/laneswap/config.yaml`.

`~/.config/laneswap/config.yaml`:

```yaml
source: ~/laneswap-source
lanesDir: lanes
```

Inside `source`:

```
lanes/<lane>.yaml       one manifest per lane
skills/<name>/SKILL.md      optional, skills a lane can use
instructions/<file>.md      optional, instruction files
mcp/<lane>.json           optional, {"mcpServers": {...}}
```

## 4. Write one manifest per lane

Ask, per lane: its name (lowercase, digits and `-`), its folders, and its accounts.

```yaml
lane: alpha
dirs:
  - ~/work/alpha
accounts:
  - subscription: alpha-main        # an agent-shim identity name
  - profile: ~/.claude-api          # a Claude config folder, e.g. API or Vertex billing
    budget:
      dailyUsd: 20
      monthlyUsd: 300
```

Optional fields: `instructions`, `skills` (`all` or a list), `mcp: {file, approve}`, `compact` (1 to 99), `agents: [claude, opencode, codex]` (default `[claude]`), and `devices: {<device>: {dirs: [...]}}` when folders differ on another Mac (`laneswap device` prints this Mac's name). The README has the full example.

## 5. Accounts

```sh
laneswap account add <name> [--lane <name>]   # new subscription: appends it to a lane and signs in
laneswap login             # every missing identity and every signed-out profile
laneswap login <account>   # one subscription name or profile folder, even if already signed in
```

`laneswap account add` edits the lane manifest (default: the lane that owns the current directory), adds the agent-shim identity and signs it in. It refuses a name already used by another lane.

Logging in needs the user at the keyboard (they finish OAuth in the browser). Tell them the command and wait; do not try to log in for them.

## 6. Apply

```sh
laneswap check     # what sync would change; fix every error it prints
laneswap sync      # writes files and configures agent-shim
laneswap check     # must print ok
laneswap which     # from a lane folder: shows the account and command run would use
```

`laneswap sync` asks before creating a missing lane folder. If it reports `[missing] identity`, go back to step 5.

## 7. Codex, usage warnings and handoff (optional)

Codex: ask whether the lane should use it. If yes, add `codex` to the lane's `agents`, then `laneswap sync` writes the lane's own Codex home (`AGENTS.md` and the MCP servers in `config.toml`). Each lane signs in on its own, and the user finishes the browser login:

```sh
laneswap login --agent codex [--lane <lane>]
laneswap run --agent codex
```

Usage warning: the plugin runs `laneswap usage check` on every prompt. When the session's account passes `usageWarnAt` (default 0.8, a share from 0 to 1) of its 5-hour or 7-day limit, it warns once per session and window. To change it, set `usageWarnAt: 0.9` in `~/.config/laneswap/config.yaml`. `laneswap usage` prints the numbers; it reads what agent-shim stored and makes no network call.

Handoff: before stopping, or when a session hits a limit, run `laneswap handoff` from the lane folder. It writes a redacted note with the last task, the git status and the diff. Then `laneswap pickup --to claude|opencode|codex` starts that agent on the note. The conversation itself does not move.

## 8. Session sync between Macs (optional)

Ask which mode: `bucket` (S3-compatible, such as Cloudflare R2) or `syncthing`.

Bucket: add to the config

```yaml
sessions:
  mode: bucket
  bucket:
    endpoint: https://<account-id>.r2.cloudflarestorage.com
    name: <bucket name>
```

The user writes `~/.config/laneswap/r2-credentials` themselves, mode 600:

```
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
```

Then, on the first Mac only, `laneswap sessions init` creates `~/.config/laneswap/sessions.key`. Other Macs need a copy of that same key, by scp or AirDrop. Finish with `laneswap sessions sync --dry-run`, then `laneswap sessions sync`.

Bucket mode syncs at session start and end. For a background sync every N minutes on macOS, run `laneswap sessions auto-sync install --every 15m`; it saves `sessions.autoSync` in the config.

Syncthing: `sessions: {mode: syncthing}`, share the folder (default `~/agent-sync`) in Syncthing, then `laneswap sessions syncthing-setup --dry-run` and the same without `--dry-run`.

## 9. Another Mac

`laneswap instructions new-mac` prints the steps. In short: same config and source folder, copy the two secret files, `laneswap login` to sign in to every account again (logins stay in the old Mac's Keychain), `laneswap sync`, `laneswap sessions sync`.

## Rules

- Never print, commit or paste the contents of `r2-credentials` or `sessions.key`, and never upload them to the bucket.
- Never run `laneswap sessions init` on a Mac that should share a key with another; it creates a new key that cannot read the existing bucket.
- Run `--dry-run` or `laneswap check` before every command that writes, and show the user the output.
- `laneswap instructions` lists the guides for later: recovering a session, setting up another Mac.
