---
name: setup
description: Install and configure baton (per-client profiles and account failover for Claude Code, on top of agent-shim; opencode gets per-client config only) on a Mac. Use when the user asks to install baton, set it up, add a client, set up session sync, or move baton to another Mac.
---

# Set up baton

Work in this order. Ask the user for anything marked "ask"; never guess account names, folders or bucket details.

## 1. Check prerequisites

```sh
node --version          # needs 22 or later
claude --version
agent-shim --version    # needs 14.12.0 or later (tested with 14.12.0 and 14.20.1)
baton --version         # already installed?
```

If agent-shim is missing, install it with `npm i -g agent-shim`. If it is older than the version above, tell the user; baton cannot work with it.

## 2. Install baton

From npm:

```sh
npm i -g agent-baton
```

Or from the repo, when the user wants an unreleased version:

```sh
git clone https://github.com/axiom-of-choice/agent-baton.git
cd agent-baton && npm install && npm run build && npm link
```

Then the plugin:

```sh
claude plugin marketplace add axiom-of-choice/agent-baton
claude plugin install baton@agent-baton
```

## 3. Write the config

Ask: where the source folder should live (default `~/baton-source`), and whether it already exists, for example in a synced folder. If the user already has a config elsewhere, link it instead of writing a new one: `ln -s <their file> ~/.config/baton/config.yaml`.

`~/.config/baton/config.yaml`:

```yaml
source: ~/baton-source
clientsDir: clients
```

Inside `source`:

```
clients/<client>.yaml       one manifest per client
skills/<name>/SKILL.md      optional, skills a client can use
instructions/<file>.md      optional, instruction files
mcp/<client>.json           optional, {"mcpServers": {...}}
```

## 4. Write one manifest per client

Ask, per client: its name (lowercase, digits and `-`), its folders, and its accounts.

```yaml
client: alpha
dirs:
  - ~/work/alpha
accounts:
  - subscription: alpha-main        # an agent-shim identity name
  - profile: ~/.claude-api          # a Claude config folder, e.g. API or Vertex billing
    budget:
      dailyUsd: 20
      monthlyUsd: 300
```

Optional fields: `instructions`, `skills` (`all` or a list), `mcp: {file, approve}`, `compact` (1 to 99), `agents: [claude, opencode]`, and `devices: {<device>: {dirs: [...]}}` when folders differ on another Mac (`baton device` prints this Mac's name). The README has the full example.

## 5. Accounts

```sh
baton account add <name> [--client <name>]   # new subscription: appends it to a client and signs in
baton login             # every missing identity and every signed-out profile
baton login <account>   # one subscription name or profile folder, even if already signed in
```

`baton account add` edits the client manifest (default: the client that owns the current directory), adds the agent-shim identity and signs it in. It refuses a name already used by another client.

Logging in needs the user at the keyboard (they finish OAuth in the browser). Tell them the command and wait; do not try to log in for them.

## 6. Apply

```sh
baton check     # what sync would change; fix every error it prints
baton sync      # writes files and configures agent-shim
baton check     # must print ok
baton which     # from a client folder: shows the account and command run would use
```

`baton sync` asks before creating a missing client folder. If it reports `[missing] identity`, go back to step 5.

## 7. Session sync between Macs (optional)

Ask which mode: `bucket` (S3-compatible, such as Cloudflare R2) or `syncthing`.

Bucket: add to the config

```yaml
sessions:
  mode: bucket
  bucket:
    endpoint: https://<account-id>.r2.cloudflarestorage.com
    name: <bucket name>
```

The user writes `~/.config/baton/r2-credentials` themselves, mode 600:

```
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
```

Then, on the first Mac only, `baton sessions init` creates `~/.config/baton/sessions.key`. Other Macs need a copy of that same key, by scp or AirDrop. Finish with `baton sessions sync --dry-run`, then `baton sessions sync`.

Syncthing: `sessions: {mode: syncthing}`, share the folder (default `~/agent-sync`) in Syncthing, then `baton sessions syncthing-setup --dry-run` and the same without `--dry-run`.

## 8. Another Mac

`baton instructions new-mac` prints the steps. In short: same config and source folder, copy the two secret files, `baton login` to sign in to every account again (logins stay in the old Mac's Keychain), `baton sync`, `baton sessions sync`.

## Rules

- Never print, commit or paste the contents of `r2-credentials` or `sessions.key`, and never upload them to the bucket.
- Never run `baton sessions init` on a Mac that should share a key with another; it creates a new key that cannot read the existing bucket.
- Run `--dry-run` or `baton check` before every command that writes, and show the user the output.
- `baton instructions` lists the guides for later: recovering a session, setting up another Mac.
