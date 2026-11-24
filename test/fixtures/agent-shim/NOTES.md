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

## Spike 3: transcript marker, pool with two sessions, budget controls

Setup: agent-shim 14.12.0 (npm, `--ignore-scripts`) and claude 2.1.330, everything in a temp dir (`AGENT_SHIM_HOME`, `AGENT_SHIM_CLAUDE_HOME` and `CLAUDE_CONFIG_DIR` inside it; claude under `env -u CLAUDE_CONFIG_DIR -u ANTHROPIC_AUTH_TOKEN -u AGENT_SHIM_IDENTITY`, always with `timeout`). Fake servers: 8765 answers every POST with the T3.3 429; 8766 answers a valid Messages response (JSON, or SSE when `"stream":true`; claude accepted it, model `claude-opus-5-5`, usage 10 in / 5 out). Providers fake1 -> 8765, fake2 -> 8766; identities i1 -> fake1, i2 -> fake2; `pool add pl --identity i1 --identity i2 --preference listed --resume-on-limit`.

### A. Does the transcript record the rate-limit stop?

A1, `claude -p "hi"` with `ANTHROPIC_BASE_URL=http://127.0.0.1:8765 ANTHROPIC_API_KEY=sk-ant-fake`, cwd `<T>/proj`, `< /dev/null`: exit 1, stdout `API Error: Request rejected (429) · fake limit`. The server saw one `POST /v1/messages?beta=true` (no retries). Transcript `<cfg>/projects/<cwd with / and . turned into ->/<session-id>.jsonl`: 21 lines, ends with `\n`, complete the moment the process had exited. Last 3 lines are metadata only (`last-prompt`, `atis-latch`, `cost-state` with `totalCostUSD:0`, `modelUsage:{}`). The stop is line 18, type `assistant`, cut to the relevant fields:
`{"type":"assistant","error":"rate_limit","isApiErrorMessage":true,"timestamp":"2026-11-23T16:22:55.332Z","message":{"model":"<synthetic>","role":"assistant","stop_reason":"stop_sequence","usage":{"input_tokens":0,...},"content":[{"type":"text","text":"API Error: Request rejected (429) · fake limit"}]}}`
So the marker is `isApiErrorMessage: true` plus the top-level `error: "rate_limit"` on an `assistant` entry, with `message.model == "<synthetic>"`. It is not the last line: look for the last `assistant` entry with `isApiErrorMessage`, not `tail -1`. Not measured: the `error` value for other failures (5xx, auth, overloaded), or for a 429 that is not quota (only the quota-style 429 above was sent).

A2, interactive: `tmux new -d -s spike3 -x 150 -y 50 "bash run.sh"` where run.sh is `cd <T>/proj; exec env -u ... CLAUDE_CONFIG_DIR=<cfg> ANTHROPIC_BASE_URL=... ANTHROPIC_API_KEY=sk-ant-fake timeout 120 claude --settings <T>/hooks.json`. A fresh config dir stops at onboarding: theme picker, then "Detected a custom API key ... Do you want to use this API key?" (default is No; answering Enter there goes on to the login-method screen and "Opening browser to sign in", so do not just press Enter), then the workspace trust prompt. I got past it by writing `hasCompletedOnboarding`, `theme` and `customApiKeyResponses.approved:["sk-ant-fake"]` into `<cfg>/.claude.json`, then answering the trust prompt ("Yes, I trust this folder"). After that `send-keys "hi" Enter`, 8 s wait:
- Pane: `❯ hi` / `⏺ API Error: Request rejected (429) · fake limit` / prompt `❯ Resend your message to try again`. The session stays open: still in `tmux ls` and the claude process alive after the 429.
- Transcript while the session was still open: the new session file already had the `user` entry (line 5) and the `assistant` entry with `error:"rate_limit"`, `isApiErrorMessage:true` (line 20, timestamp 16:24:04.766Z), before I sent `/exit`. After exit the file had 27 lines, ends with `\n`.
- StopFailure hook (`node -e "require('fs').writeFileSync('<T>/stopfailure-ran','x')"`, via `--settings <file>` with `{"hooks":{"StopFailure":[{"hooks":[{"type":"command","command":"..."}]}]}}`): the marker file existed at the 8 s check, mtime 13:24:04 local = same second as the transcript entry (16:24:04Z). It finished while the session was still open. I did not test a slow hook, or whether the hook payload carries the error type (not measured).

### B. agent-shim pool with two sessions

`--resume-on-limit` as `pool add --help` says: "Keep an interactive session of this pool going when its identity runs out of quota: the launcher stops it and resumes the same conversation under the next ranked member, on the same terminal." `--compact-before-limit` needs it. The package has no docs/ folder, only README.md and dist; the README does not mention it. In `dist/cli.cjs`, `supervisesLaunch` is `pool.resumeOnLimit === true && !isClaudeSubcommand(passthrough)`, and `runSupervised` returns without supervising when stdin/stdout is not a TTY. The code that decides a session hit its quota (`quotaHitOf`) only counts usage records with `route === "anthropic"`; reading the code, a custom `--provider` route like fake1 would not count. That is from the source, not from a run.

B1, `run @pool:pl --no-pause -p hi < /dev/null` (fresh state): `pool pick`/`--explain` ranks `1. i1 [unknown] ... (picked)`, so with `--preference listed` the first listed identity is used. Banner `identity i1 (argv)`, `provider fake1`. Result: exit 1, stdout `API Error: Request rejected (429) · fake limit`; server 1 got 1 request, server 2 got 0. It does NOT move to i2 in the same run. `usage` afterwards: `i1 / fake1: 1 request(s), 1 failed, 0 rate-limited, 1 quota-exhausted`. A second identical run: exit 0, stdout `hello from fake`, banner `moved     i1 -> i2 (this directory last ran as i1 0m ago)`, server 2 got 1 request. So the move happens at the next launch, not within the run. That was with `-p`, which is not supervised (no TTY); the supervised interactive case is B2.

B2, two interactive sessions at once, same folder `<T>/proj`, two tmux sessions each running `timeout 300 agent-shim run @pool:pl --no-pause` (front door state wiped first so both start on i1; onboarding pre-set in `home/identities/{i1,i2}/.claude.json`, plus `projects[<cwd>].hasTrustDialogAccepted`). Both started as `identity i1`. Sent `hi` in both: each pane showed `API Error: Request rejected (429) · fake limit`; after 32 s neither had moved: still on i1, no resume, server 1 got 2 requests, server 2 got 0. `usage`: `i1 / fake1: 2 request(s), 2 failed, 0 rate-limited, 2 quota-exhausted`, `quota ... status rejected`. `frontdoor status`: `sessions: 2 registered`. No `moved` line. So in this setup `--resume-on-limit` did not fire. Likely because of the `route === "anthropic"` condition above (not confirmed). Resume under a real subscription identity: not measured.

B3, both members refused (i2 switched to provider fake1, then `run @i2 -p hi` got the 429 and was marked; i1 was already refused):
- `run @pool:pl --no-pause --no-wait -p hi`: exit 1, stderr `agent-shim: every member of pool "pl" is refused right now; the earliest, i1, returns at 2026-11-23T17:26:06.000Z (in 57m). Pass --wait to sleep until then.`
- `run @pool:pl --no-pause -p hi` (no flag, `timeout 15`): returned in 1 s with exit 1 and the same line. The default does NOT sleep; only `--wait` does.
- `run @pool:pl --no-pause --wait -p hi` (`timeout 10`): printed `agent-shim: every member of pool "pl" is refused; waiting until 2026-11-23T17:26:06.000Z for i1` and was still sleeping when the timeout killed it after 10 s (its exit code was lost in my pipe).
- `usage --resets` printed `no quota windows recorded yet` even with two `rejected` windows in `usage`.

### C. Budget controls

claude 2.1.330: `claude --help` has `--max-budget-usd <amount>  Maximum dollar amount to spend on API calls (only works with --print)`. So print mode only; no interactive equivalent in `--help`. Tested with `-p` against server 2 and `--output-format json`:
- `--max-budget-usd 0.0000001`: exit 1, JSON `"subtype":"error_max_budget_usd"`, `"terminal_reason":"budget_exhausted"`, `"is_error":true`, `"errors":["Reached maximum budget ($1e-7)"]`, `total_cost_usd 0.00014` (10 in / 5 out at list price for claude-opus-5-5). The check runs after the turn, so the first call is always spent; it is not a pre-flight block.
- `--max-budget-usd 5`: exit 0, `"subtype":"success"`, `"terminal_reason":"completed"`, same cost.
- Other budget-like flags: a grep of `--help` for budget, cost, max-, spend, usd and turns matched only `--max-budget-usd`. A settings.json key for a spend cap: not found. The binary strings contain `maxBudgetUsd`, but only next to the flag, the error text and `error_max_budget_usd`; I found no settings or docs reference (not conclusive, and no docs are bundled in the install).

agent-shim: no spend limit, budget or cap in `--help` of the top level, `identity`, `usage`, `pool`, `run`, `job`, `provider`, `account`, `model`, `route`. What exists:
- `usage` (`--identity`, `--provider`, `--since`, `--refresh`, `--resets`, `--json`): requests, failures, limit counts, token counts and the latest quota window, last 7 days. It reports tokens, not cost. Real output (fake2 identity):
  `{"identity":"i2","provider":"fake2","requests":1,"failed":0,"limits":{"rate-limited":0,"quota-exhausted":0},"tokens":{"inputTokens":10,"outputTokens":5,"cacheCreationInputTokens":0,"cacheReadInputTokens":0},"firstAt":"...","lastAt":"...","models":["claude-opus-5-5"]}`; a refused identity has `snapshots[].providers.fake1.lastLimit.kind:"quota-exhausted"`, `retryAfterSeconds:3600`, `window:"five_hour"`.
- `model price <ref> --input <usd> --output <usd>` sets USD per million tokens, "for the cheapest mode" of virtual-model routing. It is a routing input, not a cap. Whether `usage` then shows cost: not measured.
- `--compact-before-limit` / `--compact-at-utilisation` on pools shrink context before a quota is spent; they are not a spend cap either.
- Quota-aware picking (`score`, `listed`) and `--no-wait`/`--wait` are the only controls that react to limits.

### Not measured
- resume-on-limit on a real subscription (`route: anthropic`) identity; B2 only shows it does not fire with a fake API-key provider.
- Exit code of `run --wait` when interrupted.
- StopFailure with a slow hook, or the hook's stdin payload; `error` values other than `rate_limit`.
- Any claude settings.json key for budget (none found); interactive budget cap (none in `--help`).
- Whether `agent-shim usage` reports cost after `model price`.
- Two sessions started with i1 healthy, then i1 failing mid-conversation on a real account.

## Spike 4: where transcripts land (T4.7)

Setup as in Spike 3 (agent-shim 14.12.0, claude 2.1.330, all state in a temp dir T, claude under `env -u CLAUDE_CONFIG_DIR -u ANTHROPIC_AUTH_TOKEN -u AGENT_SHIM_IDENTITY`, `timeout`, onboarding flags pre-written in `<cfg>/.claude.json`, server 1 = always 429, server 2 = valid response). Fixtures: `test/fixtures/transcripts/stopped.jsonl` (21 lines, the 429 run from cwd `/T/a.b`) and `two-turns.jsonl` (30 lines, two turns against server 2). Both are raw output with the temp path replaced by `/T` (and its dash-encoded form by `-T`).

### 1. Project folder name
`claude -p hi` against server 1 from `<T>/a.b`, `<T>/c_d`, `<T>/e f`: folders created under `<cfg>/projects/` were `...-spike4-a-b`, `...-spike4-c-d`, `...-spike4-e-f`. The rule is `cwd.replace(/[^a-zA-Z0-9]/g, "-")`, confirmed: `.`, `_`, space and `/` each become one `-`, nothing is collapsed (`/-Users` gives `--Users`; the leading `/` gives a leading `-`). Not tested: non-ASCII characters, very long paths (Claude may truncate/hash those).

### 2. Identity run
Profile `p` (`--category history=true`), rule `<T>/proj -> p`, identity `i` with `--provider fake1` (server 1). `A run @i --no-pause -p hi` from `<T>/proj`: banner `profile p (directory-rule)`, exit 1, stdout `API Error: Request rejected (429) · fake limit`. The transcript landed in the identity directory only: `<AGENT_SHIM_HOME>/identities/i/projects/<encoded cwd>/<session-id>.jsonl` (the `directory` field of `identity list --json`, plus `/projects/...`). `<AGENT_SHIM_CLAUDE_HOME>` stayed empty. Repeated from `<T>/proj2` (no rule, so no `history=true`): same place, `identities/i/projects/<encoded proj2>/`. In both runs `projects/` was a real directory, not a symlink. So for an agent-shim run with `@identity`, the transcript is under the identity's directory, with the same encoding as point 1. Not measured: `history=true` with a pool run, with an identity without provider, or a profile whose rule applies to an interactive session (the rule run above did apply the profile and still left the file in the identity dir). Stop condition of the plan (no predictable directory): not hit.

### 4. Cost state
`claude -p hi` then `claude -p --continue again` against server 2 (10 in / 5 out each): one file, one session id, 30 lines, 2 `cost-state` entries, one at the end of each turn (lines 22 and 30), written after the turn, so the last one in the file is the latest. Fields: `type`, `sessionId`, `totalCostUSD`, `totalAPIDuration`, `totalAPIDurationWithoutRetries`, `totalToolDuration`, `totalLinesAdded`, `totalLinesRemoved`, `totalDuration` (ms), `startTime` (epoch ms), `modelUsage` (map model -> `inputTokens`, `outputTokens`, `thinkingTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `cacheCreationEphemeral5mInputTokens`, `cacheCreationEphemeral1hInputTokens`, `webSearchRequests`, `costUSD`), `hasUnknownModelCost` (bool). No `timestamp` field. The cost is cumulative for the session, in USD: `totalCostUSD` 0.00014 after turn 1, 0.00028 after turn 2; `modelUsage` tokens 10/5 then 20/10. With `--continue` the counter kept going in the same session file. In the 429 run the single `cost-state` has `totalCostUSD:0`, `modelUsage:{}`.
The 429 `assistant` line (fields only): `parentUuid, isSidechain, type, uuid, timestamp, message, apiErrorIsTransient, error, isApiErrorMessage, apiErrorStatus, apiErrorType, perTurnEffort, failedResponseHadNoToolCall, madeBy, userType, entrypoint, cwd, sessionId, version, gitBranch`; `message` has `diagnostics, id, container, model, role, stop_details, stop_reason, stop_sequence, type, usage, content, context_management`. Values: see `stopped.jsonl`.

### 5. Real transcripts in ~/.claude-gcp/projects (read-only)
The folder holds 1 `.jsonl` file (last modified Aug 2026, entry types: queue-operation, user, attachment, assistant, last-prompt). 0 files have a `"type":"cost-state"` line, so there is no real example; that profile's transcripts predate the entry (or it was never written there). The shape in point 4 comes from the fake-server runs only. Real-account cost values (non-zero models, `hasUnknownModelCost`) are not measured.

## Spike 6: what --resume needs

Setup as in Spike 3 and 4 (claude 2.1.330, temp dir T, `env -u CLAUDE_CONFIG_DIR -u ANTHROPIC_AUTH_TOKEN -u AGENT_SHIM_IDENTITY`, `timeout 60`, `< /dev/null`, `ANTHROPIC_API_KEY=sk-ant-fake`, onboarding flags pre-written in every `<cfg>/.claude.json`). Server 2 (valid Messages response, JSON or SSE) also appended every request body to `<T>/bodies.log` under a `=== REQUEST <path> ===` line; `bodies.log` was emptied before each of steps 2 to 5. A request "has the history" if PELICAN appears in it while the prompt of that run (`what word?`) does not contain it. PELICAN was never in the `system` field. Session id `86421353-...`, `<slug>` = cwd with every non-alphanumeric turned into `-` (Spike 4 rule). Note: claude resolves `/tmp` to `/private/tmp`, so the slug starts `-private-tmp-...`.

### 1. Baseline in cfgA
`cd <T>/proj; claude -p "remember the word PELICAN"` exit 0, then `claude -p --continue "what word?"` exit 0 (both print `hello from fake`). One session file, 30 lines. bodies.log: 2 requests, 2 lines with PELICAN (one per request; the second one is the history). Files and folders changed or created in cfgA (relative, `find -newer` a mark taken after seeding `.claude.json`):
- `.claude.json` (rewritten by claude)
- `backups/` and `backups/.claude.json.backup.<epoch-ms>`
- `plugins/`, `plugins/store/`, `plugins/store/cc-plugin-agents-md_builtin-<hash>.json`
- `projects/<slug>/`, `projects/<slug>/<session>.jsonl`, `projects/<slug>/memory/` (empty dir)
- `sessions/` (empty dir)
Only the `.jsonl` carries the conversation.

### 2. cfgB: onboarding only, plus the `.jsonl`
Copied only `projects/<slug>/<session>.jsonl`. `claude -p --resume <session> "what word?"` from `<T>/proj`: exit 0, stdout `hello from fake`. It starts, and the request body (1 request) contains PELICAN in an earlier user turn followed by the earlier assistant turn, then `what word?`. The same file grew from 30 to 37 lines (appended; no second session file).

### 3. cfgB3: the `.jsonl` plus everything else that changed in step 1
Copied the plugins store, the empty `memory/` dir (not `backups/`, `sessions/` or `.claude.json`, which stays the seeded one). Same result as step 2: exit 0, 1 request, PELICAN present, file 30 to 37 lines. No difference found; the extra files are not needed for `--resume`.

### 4. cfgB4: other folder (`<T>/proj2`)
Transcript placed under the `proj2` slug, run from `<T>/proj2`: exit 0, PELICAN present in the 1 request. The file stayed under the `proj2` slug (30 to 39 lines; no file created under the `proj` slug). So `--resume` works after a folder change as long as the file is under the slug of the cwd where it runs. Not tested: the transcript left under the old slug while running from `proj2` (the plan asked for the slug of `proj2`), and whether the `cwd` field inside old entries matters.

### 5. cfgC: `projects` symlink
`<T>/cfgC/projects -> <T>/shared/projects` (transcript inside `shared`), run from `<T>/proj`: exit 0, PELICAN present in the 1 request. `cfgC/projects` is still a symlink afterward and the same `.jsonl` in `shared` grew from 30 to 37 lines; `shared/projects/<slug>/memory/` was created. Writes land in `shared`.

### Not measured
- Interactive `--resume` / `/resume` picker (only `-p --resume <id>`).
- Transcripts with tool calls, attachments or sidechains; very long sessions.
- Two Macs using one shared folder at the same time (no concurrent writers tested).
- A `projects/<slug>/` with several session files, or `--continue` choosing by mtime across a synced folder.

## Spike 8: bucket (T7.1)

Measured 2026-11-23. Everything local ran on 127.0.0.1; no Cloudflare account was touched.

### 1. R2 conditional PutObject
Supported. https://developers.cloudflare.com/r2/api/s3/api/ lists If-Match, If-Modified-Since, If-None-Match and If-Unmodified-Since as supported PutObject headers and says: "The conditional headers on `PutObject` (such as `If-Match` and `If-None-Match`) are evaluated atomically", against the committed bucket state. On a lost race: "at most one write succeeds while its object exists" and every other write "fails with `412 PreconditionFailed`".
https://developers.cloudflare.com/r2/api/s3/conditional-operations/ (as summarised by search, not read in full): `If-None-Match: *` limits a write to keys that do not exist; a failed If-Match is error code 10031 `PreconditionFailed` (HTTP 412); If-Match uses strong comparison, so weak ETags (`W/"..."`) never match; a bucket lock can turn the 412 into a 409; a 412 from a failed If-None-Match is billed as a Class A operation.
Not verified against real R2: If-Match on a key that does not exist (both local servers return 404 NoSuchKey, not 412), and the exact R2 response headers on a 412. T7.10 should check both.

### 2. Local servers
Both tested with raw signed PutObject (boto3, `aws4fetch`, and AWS SDK v3). Status codes, identical on both:

| request | moto 5.2.6 | MinIO (RELEASE.2025-10-15T17-29-55Z) |
|---|---|---|
| new key, `If-None-Match: *` | 200 | 200 |
| same key again, `If-None-Match: *` | 412 PreconditionFailed | 412 PreconditionFailed |
| `If-Match` current ETag | 200 | 200 |
| `If-Match` old ETag | 412 PreconditionFailed | 412 PreconditionFailed |
| `If-Match` on missing key | 404 NoSuchKey | 404 NoSuchKey |

Differences: the 412 from MinIO carries the current ETag header, moto's does not (R2 not checked). moto rejects region `auto` and bucket name `b` (use `us-east-1` and a 3+ char name); MinIO was not tested with `auto`. MinIO is a real multi-process Go server with real ETag/locking semantics, moto is a Python in-process mock.
The official MinIO darwin-arm64 binary can no longer be downloaded: dl.min.io answers 410 Gone ("archived and no longer maintained... no longer served"), so there was no published sha256 to check. Instead MinIO was built from source with `go install github.com/minio/minio@RELEASE.2025-10-15T17-29-55Z` (module checksums verified by the Go checksum database; binary kept in T, not checksummed against a vendor value).
Best match for R2: MinIO (atomic conditional writes on a real object store, real MD5 ETags, `--address 127.0.0.1`), but it is no longer distributed and needs Go to build, so for T7.9 moto is the practical choice (pip install, in-process, same status codes). Pick moto for T7.9 unless a binary MinIO is already at hand.

### 3. Libraries
All measured in scratch packages outside the repo.

| package | version | published | installed size | packages installed (incl. self) | npm audit |
|---|---|---|---|---|---|
| `@aws-sdk/client-s3` | 3.1175.0 (latest) | 2026-11-21 | 19M | 27 | 0 |
| `@aws-sdk/client-s3` | 3.1162.0 (latest older than 2 weeks) | 2026-11-04 | 19M | 27 | 0 |
| `aws4fetch` | 1.0.20 | 2024-08-28 | 84K | 1 | 0 |
| `age-encryption` | 0.3.1 | 2026-08-28 | 6.0M (140K own code) | 9 (@noble/*, @scure/base) | 0 |

Conditional headers through each client, against both servers:
- `aws4fetch` (headers set by hand on `PUT`): the exact table above on both moto and MinIO, including GET and ListObjectsV2.
- `@aws-sdk/client-s3` 3.1162.0 (`IfNoneMatch`, `IfMatch` params): the same codes on moto. On MinIO, an `IfMatch` PUT that follows a 412 on the same client hangs until `TimeoutError` (reproduced 3 of 3 runs, and the object is not written); the same sequence without the earlier 412 works. Probably a keep-alive problem after the 412; not investigated.
- Both clients need path-style or an explicit endpoint; `aws4fetch` needs `service: "s3"` and the bucket in the path.

age interop: `age` CLI v1.3.2 (not on PATH; built into T with `go install filippo.io/age/cmd/...`). Encrypted by the CLI for a recipient from `age-encryption`, decrypted in JS: OK. Encrypted in JS, decrypted by `age -d -i`: OK.

Recommendations:
- S3 client: `aws4fetch` 1.0.20. Zero dependencies, MIT, 84K versus 19M and 26 dependencies, and it behaves the same on both servers. Its API is just signed `fetch`, so T7.4 must build the URLs, parse ListObjectsV2 XML (needs a small parser or regex; not tested) and map 412 to `PreconditionFailed` itself. If Isaac prefers the SDK, pin 3.1162.0 (3.1175.0 is under two weeks old).
- age: `age-encryption` 0.3.1. Audit clean, older than two weeks, interoperates with the Go CLI in both directions.

### Not measured
- Real R2 (T7.10), including large-object ETags (multipart ETags are not MD5) and 412 headers.
- `aws4fetch` ListObjectsV2 pagination and XML parsing.
- Streaming or large bodies; transcripts were not used, only 1-byte bodies.

## Spike 10: merging diverged transcripts

Measured 2026-11-23 with claude 2.1.331 (the install had moved on from 2.1.330 of Spikes 3 to 8), isolation as in Spikes 3 and 6: temp dir T, `env -u CLAUDE_CONFIG_DIR -u ANTHROPIC_AUTH_TOKEN -u AGENT_SHIM_IDENTITY`, `timeout 60`, `< /dev/null`, onboarding flags pre-written in each `<cfg>/.claude.json`, a fake server that answers `claude-opus-5-5` (JSON or SSE) and appends each request body to a log. Each merge test started from a fresh config dir holding only onboarding plus the one `.jsonl`. Session `1e240292-...`. "Request body" below means the `messages` array of the last logged request.

### 1. Two diverged copies
`claude -p "remember PELICAN"` (22 lines), config dir copied twice, then `--resume <id> "say ALPHA"` in cfgA and `"say BRAVO"` in cfgB (3 s apart). Both copies are 30 lines and begin with the 22 base lines byte for byte. The 8 lines each copy appended:

| line | cfgA | cfgB |
|---|---|---|
| 1-2 | `queue-operation` x2 (timestamp, no uuid) | same |
| 3 | `user` "say ALPHA", uuid f17759c1, parent 6cf4c474 | `user` "say BRAVO", uuid d3237bcd, parent 6cf4c474 |
| 4 | `api-request` (timestamp, no uuid) | same |
| 5 | `assistant` fb13ff6e, parent f17759c1 | `assistant` 3781bc13, parent d3237bcd |
| 6 | `last-prompt` leafUuid fb13ff6e, no timestamp | `last-prompt` leafUuid 3781bc13, no timestamp |
| 7 | `mode` (no timestamp, no uuid) | identical content |
| 8 | `cost-state` (no timestamp, no uuid) | same, different values |

Yes, the fork point is clear: both new `user` entries have parentUuid 6cf4c474-716e-4d1c-82b9-228bf6b9f073, the last `attachment` of the base. That uuid is the last message in the common prefix. Timestamps 19:58:25.8Z (ALPHA) and 19:58:29.0Z (BRAVO). The base file ends with `last-prompt` (leaf 6cf4c474), `atis-latch`, `cost-state`; those are inside the common prefix.

### 2. Merge script (not in the repo, `node merge.js A.jsonl B.jsonl > merged.jsonl`)
```js
const fs=require('fs');
const rd=p=>fs.readFileSync(p,'utf8').split('\n').filter(l=>l!=='');
const [a,b]=[rd(process.argv[2]),rd(process.argv[3])];
let n=0;while(n<a.length&&n<b.length&&a[n]===b[n])n++;
const idOf=l=>{const j=JSON.parse(l);return j.uuid?'u:'+j.uuid:'c:'+l};
const cmp=(x,y)=>x<y?-1:x>y?1:0;
const kc=(x,y)=>cmp(x.ts,y.ts)||cmp(x.uu,y.uu)||x.seq-y.seq||cmp(x.l,y.l);
const seen=new Set(a.slice(0,n).map(idOf)),best=new Map();
for(const side of [a,b]){let ts='',uu='',seq=0;
 for(const l of side.slice(n)){const j=JSON.parse(l),id=idOf(l);
  if(j.timestamp){ts=j.timestamp;uu=j.uuid||'';seq=0}else seq++;
  if(seen.has(id))continue;
  const it={ts,uu,seq,l},o=best.get(id);
  if(!o||kc(it,o)<0)best.set(id,it)}}   // duplicate: keep the smallest key, so input order cannot matter
const items=[...best.values()].sort(kc);
process.stdout.write(a.slice(0,n).concat(items.map(i=>i.l)).join('\n')+'\n');
```
Result: 37 lines = 22 prefix + 15. The `mode` line is identical in both tails (dedup by content), `cost-state` differs (kept both), `queue-operation` and `api-request` lines differ by timestamp (kept). Order: ALPHA block, then BRAVO block (timestamps), each with its no-timestamp lines right after the line that precedes them.
Order independence: my first version kept the first duplicate it met, so the identical `mode` line landed at a different spot in merge(A,B) and merge(B,A) (the files differed at line 29). Fixed by keeping the duplicate with the smallest sort key. With the fix `cmp merge(A,B) merge(B,A)` gives identical bytes (sha1 of both equal). A tie-break on the full line text is needed as the last key. Not tested: more than two copies, copies where one side's tail has timestamps older than the common prefix's last line.

### 3. Resume of the merged file
Fresh cfgM with only the merged file under the right slug: `claude -p --resume <id> "what words do you know?"` exit 0, stdout `hello from fake`, 1 request. Request body: `user` (first turn, contains PELICAN once; the `system-reminder` and prompt are in that message), `assistant` (reply to PELICAN plus a second `hello from fake` block), `user "say BRAVO"`, `assistant`, `user "what words do you know?"`. So: BRAVO only. ALPHA appears 0 times in the body. PELICAN present. No error or warning about the fork. The file grew from 37 to 45 lines (appended in place, no new session file).
The two `hello from fake` blocks in the first assistant message are the fake server's constant text, not ALPHA content (ALPHA and BRAVO counts are over the whole body).

### 4. Which leaf does Claude pick
A line exists: `{"type":"last-prompt","lastPrompt":"say ALPHA","leafUuid":"<assistant uuid>","sessionId":"..."}`, written after every turn, no timestamp. Variants, all built by hand from the two tails and resumed from a fresh config dir (branch read from the request body):

| variant | file order | timestamps | `last-prompt` lines in the tails | branch used |
|---|---|---|---|---|
| merged (step 3) | A, B | B newer | A's, B's (B's is last) | BRAVO |
| v1 | B, A | B newer | both (A's last) | ALPHA |
| v2 | A, B | A newer (+1 h) | both (B's last) | BRAVO |
| v3 | A, B | B newer | none (only the prefix's, leaf 6cf4c474) | BRAVO |
| v4 | A, B, then A's `last-prompt` appended last | B newer | A's last in file | ALPHA |
| v5 | A, B, then B's `last-prompt` last | B newer | B's last | BRAVO |
| v6 | B, A | B newer | none | ALPHA |
| v7 | A, B | A newer (+1 h) | none | BRAVO |

So: the leaf is not chosen by timestamp (v1, v2, v6, v7 all follow the file, against the timestamps). With a `last-prompt` at the end of the file, its `leafUuid` wins even over a later message (v4). Without a tail `last-prompt` it falls to the last message in the file (v6, v7); the prefix's old `last-prompt` (leaf 6cf4c474) does not pull it back to the fork point (v3, v6, v7). v1 and v2 do not separate the two rules (both pointed the same way); v4 and v6 do. Not tested: a `last-prompt` in the middle of the file with later messages of the other branch and no later `last-prompt`; whether `leafUuid` pointing at a missing uuid falls back.
Consequence for the merge script: it must decide the leaf itself. Putting the chosen branch's block last (and its `last-prompt` last) is what makes it win; the timestamp sort alone gives "newest block last", which happens to be right here.

### 5. Parent of the new turn
In the merged file (step 3) the new `user` "what words do you know?" (be720591) has parentUuid 3781bc13 = the BRAVO `assistant`; its `assistant` parents the new user. The new turn is appended to the end of the file with its own `last-prompt` (leaf = the new assistant). The ALPHA branch is still in the file but nothing points at it any more. Same in v1: new turn parents to fb13ff6e (ALPHA assistant, the file-last branch).

### 6. Reaching the other branch
`claude --help` (2.1.331): `--fork-session` ("When resuming, create a new session ID instead of reusing the original"), `-r/--resume`, `-c/--continue`. No flag takes a message id in `--help`. The binary contains the strings `--resume-session-at`, `--rewind-files`, `--fork-point`, `--resume-from` (hidden or internal; not documented here).
- `--fork-session` alone on the merged file: exit 0, new file `3bd769c7-...jsonl` (29 lines), the original unchanged (37 lines). It still continues from the same leaf: BRAVO in the body, ALPHA 0. It does not pick a branch.
- `--resume <id> --resume-session-at <assistant uuid of ALPHA>` (fb13ff6e): exit 0, the new user turn parents fb13ff6e, so it does continue the ALPHA branch. But the request body lost the ALPHA user prompt: ALPHA 0, BRAVO 0, PELICAN 1, and the history is `user(PELICAN)`, `assistant`, `assistant` (the ALPHA reply), `user "which?"`. Same with BRAVO's assistant uuid on the v1 file. The same flag on the single-branch cfgA file kept "say ALPHA" (control), so it is the fork in the file that drops the user prompt of the chosen branch. With `--fork-session` added, the new file (a0aea84f) holds the ALPHA assistant with parentUuid rewritten to 6cf4c474 and the ALPHA user line missing: so the prompt is lost on disk too in the fork copy, while the original file was not changed (37 lines). Also without `--fork-session`, the original gained 2 lines (45 to 47) with the new turn.
- Passing a `user` uuid (f17759c1) to `--resume-session-at`: `No message found with message.uuid of: f17759c1-...`; only assistant uuids are accepted. The base's last attachment (6cf4c474) is accepted and gives PELICAN only.
- Not tried: interactive `/rewind`, the `/resume` picker, and `--rewind-files`. Print mode only.
Other way, which works without any flag: write a file whose last message line (and last `last-prompt`) belongs to the wanted branch, as in v1/v2/v4/v5. So a tool can offer "continue the other branch" by rewriting the tail order, and the original is untouched if it works on a copy.

### Answer
Can a merged file be resumed without losing either branch? Yes on disk and no in the conversation. `--resume` starts (exit 0) and neither branch is deleted from the file, but Claude follows only one: the leaf given by the last `last-prompt` or else the last message line. The other branch stays in the file, is not in the request body, and no turn after that parents to it. PELICAN (the common prefix) is always kept.
Getting to the other branch: nothing in `--help` does it (`--fork-session` keeps the same leaf). `--resume-session-at <assistant uuid>` reaches it but drops that branch's user prompt. The reliable way is to reorder the merged file so the wanted branch and its `last-prompt` come last, then `--resume`. T7 should store the merged file with the branch chosen by a rule (not timestamps unless the script orders the blocks that way) and offer a "switch branch" action that rewrites the tail.

### Not measured
- Interactive resume and `/resume` / `/rewind` in the TUI.
- Transcripts with tool calls, sidechains or compaction entries, where uuids from the two copies can interleave.
- More than two copies; real accounts; `leafUuid` pointing at an unknown uuid.

## Spike 11: dueño de la sesión

Fecha 2026-11-24. `personal` y `alpha` estaban agotadas (5h y semanal), así que solo `bravo` respondió. Una cuenta agotada igual escribe el turno y el `session-owner`, y eso bastó.

Corrida 1: `agent-shim run @alpha -p "di HOLA"` en una carpeta temporal (respuesta: aviso de límite). Corrida 2: `agent-shim run @bravo -p --resume <id> "di CHAU"` (respuesta real: "CHAU"). También se probó al revés: sesión creada con `@bravo`, retomada con `@alpha` (agotada).

- **El archivo es el mismo.** `--resume` agrega al mismo `<id>.jsonl`; no creó archivo nuevo ni id nuevo. Todas las líneas llevan el `sessionId` original.
- **Conteos** (sesión alpha, retomada con bravo): 34 líneas tras el primer turno, 65 tras el segundo. `session-owner`: 2 en el turno 1 y 2 en el turno 2, 4 en total. Orden: turno 1 `session-owner`, `user`, `session-owner`, `assistant`; turno 2 `user`, `session-owner`, `assistant`, `session-owner`. Cada turno escribe 2: uno antes del `assistant` y otro al final; el primer turno agrega el del inicio del archivo.
- **Las 4 líneas tienen el mismo `accountUuid` y `organizationUuid`: los de la cuenta que CREÓ la sesión (alpha).** La cuenta que retomó (bravo) no aparece en ninguna línea; el uuid de bravo no está en el archivo. Al revés (bravo crea, alpha retoma) pasa igual: las 4 líneas quedan con bravo.
- **Regla.** `session-owner` es el dueño original, no el de la cuenta del último turno. "La cuenta de una línea es la del último `session-owner` antes de ella" NO sirve para saber quién retomó. Del transcript sale solo la cuenta que creó la sesión. Buscado sin éxito: ningún otro campo de `user`/`assistant`/`cost-state`/`api-request` lleva la cuenta.
- **Para la UI (T8.2).** `accounts` tendrá un solo elemento; `lastAccount` es la creadora. La cuenta del último turno hay que sacarla de otra fuente (por ejemplo, el perfil con el que baton lanzó el resume, registrado aparte).
- Fixture: `test/fixtures/transcripts/owner-switch.jsonl` (solo líneas `session-owner`/`user`/`assistant`, cuentas `acct-A`/`org-A`, cwd `/T/spike11`). Solo existe `acct-A`: no hay línea de la segunda cuenta porque no se escribe.
