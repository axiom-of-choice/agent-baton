# agent-shim 14.12.0 spike (T2.1)

Fixtures are the raw stdout of each command. Paths inside them point at a deleted temp dir.

- CLI entry: package.json "bin" is `dist/cli.cjs`, as in the plan.
- All ten commands accepted `--json` and exited 0. No `.txt` fallbacks needed.
- `identity add i1 --json` exit 0; no browser, login or keychain access; it only creates the identity dir. `identity add --help` mentions a keychain check (`--keep-keychain-login`) but it did not interfere.
- `profile set` with `--entry`/`--category`: ADDS, does not replace (exit 0). Setting `--entry knowledge/agents=true` after the earlier entries kept all of them; `--category settings=false` kept `history=true`. To remove an entry there is no flag seen, so remove and re-add the profile.
- `pool add` on an existing name FAILS: exit 1, `A pool named "pl" already exists. Use agent-shim pool set pl ...`.
- `pool set <name>` exists: `--identity` replaces the full member list; options not passed are kept as-is.
- `pool remove`, `profile remove`, `rule remove` exist. Without a TTY they exit 2 ("Confirmation ... is required: pass --yes"); with `--yes --json` they exit 0 and print `{action:"removed",kind,name}`.
- `rule set <path>` exists (`--config-profile`, `--identity`, `--no-*`); exit 0, prints `action: "updated"`. `rule add` on an existing path fails with exit 1.
- `profile add` on an existing name fails with exit 1.
- `identity list --json` does NOT say whether there is a login: fields are only name, active, id, directory, allowAmbientCredential.
- JSON shapes: mutating commands print `{action, kind, name, value}`; `list` prints an array (profile: name, globalDefault, categories, entries; rule: path, configProfile; pool: name, identities, preference, resumeOnLimit, compactBeforeLimit, compactAtUtilisation, active). `profile show` prints one object like a list item.
- Profile with no options: `profile add p1 --json < /dev/null` exit 0, `value: {}`.
- Cleanup: no front door process was running; temp dir deleted. Note: the extra probes (set --entry/--category, ptmp profile/pool) ran after the fixtures were saved.

## Exhausted pool (T3.3)

Setup: fake Anthropic server on 127.0.0.1:8765 answering every request with 429, `anthropic-ratelimit-unified-status: rejected`, `-representative-claim: five_hour`, `-reset: <epoch+3600>`, `retry-after: 3600` and a `rate_limit_error` body. Provider `fake` (`--credential literal:sk-ant-fake --credential-target apiKey`), identity `lim` with `--provider fake`, pool `pl` with `lim`, `--preference listed`. All commands as in the plan; the same flags exist in 14.12.0 (`--no-pause`, `--[no-]wait`, `--[no-]explain`, `run [@identity|@pool:name]`). `run` is a real subcommand, `agent-shim run`.

- `run @lim --no-pause -p hi < /dev/null`: exit 1. `claude` (2.1.330, found on PATH) ran under agent-shim and hit the fake server once (`POST /v1/messages?beta=true`). stdout: `API Error: Request rejected (429) · fake limit`. No hang, no browser, no keychain. It left `lim` rejected: `agent-shim usage` showed `lim / fake: 1 request(s), 1 failed, 0 rate-limited, 1 quota-exhausted`, `quota ... status rejected`, `last limit: quota-exhausted (429) ... on the five_hour window, resets <+1h>, retry after 3600s`.
- `run @pool:pl --no-pause --no-wait --version`: exit 1, stdout empty, stderr exactly:
  `agent-shim: every member of pool "pl" is refused right now; the earliest, lim, returns at 2026-11-23T16:05:43.000Z (in 59m). Pass --wait to sleep until then.`
  So `--no-wait` exits non-zero when the pool is exhausted; T3.4's signal works. claude is not launched (`--version` prints nothing).
- `run @pool:pl --no-pause --explain --version`: exit 1, stdout empty, the same single stderr line as above (no per-member listing when every member is refused). Not tested: the default without `--no-wait`; the message says `--wait` makes it sleep.
- `pool list --json` shows `active: false` for `pl` and does not expose refusal state; the quota state is only in `usage`/`account show`.
- Each launch also prints a stderr banner (`agent-shim: Claude Code 2.1.330 has not been verified ...`) for `run @lim`; the pool refusals print only the line above.
- Note: `run` with an inherited `CLAUDE_CONFIG_DIR` prints `the identity named on the command line outranks the inherited CLAUDE_CONFIG_DIR ...` and uses the identity dir.
