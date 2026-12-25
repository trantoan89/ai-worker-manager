# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

AI Worker Manager (`awm`) runs a team of long-lived Claude Agent SDK sessions ("workers") on one machine:
- At most `M` sessions are open at once (one exception: a compaction-only session, DESIGN.md §7).
- Workers talk only through SQLite-backed inboxes.
- Idle sessions are closed and resumed when they get mail.
- Context is compacted at thresholds tied to the prompt-cache lifetime (`T1` when the cache is cold, `T2` when it is warm).

`DESIGN.md` is the spec. Code comments cite it as `DESIGN.md §N`, so keep the two in sync when behaviour changes. §16.4 records SDK behaviour we measured, not just read in the docs.

## Commands

No build step: Node 24 runs the `.ts` sources directly (type stripping) and provides `node:sqlite`.

```sh
npm run typecheck                         # tsc -p . (noEmit); there is no linter
npm test                                  # node:test, scheduler tests with fake sessions, no API calls (~7 s)
node --no-warnings --test --test-name-pattern="preempt" "test/**/*.test.ts"   # run matching tests only
npm run awm -- <command>                  # same as bin/awm (bash) or bin\awm.cmd
npm run probe -- t1|t3|t4|t5|t7|t8|t9|t10|t11|t12|t13|all # SDK behaviour probes (probe/sdk-probe.ts); t9 uses a local fake API (free); t11 quick|cold|full (cache replay via a proxy); t12 [pairs] (keep-warm proxy latency, real API); t13 (bypassPermissions)
node --no-warnings probe/proxy-bench.ts [reps]   # keep-warm proxy latency against a local fake API (free, ~1 min)
AWM_CONFIG=examples/smoke/awm.config.json bin/awm start   # two-worker smoke setup: M=1, 60 s cache TTL, isolated CLAUDE_CONFIG_DIR
bin/awm supervise                         # daemon with crash restarts + rotating log; scripts/autostart.ps1 (Windows logon task) or scripts/autostart.sh (systemd user service) runs it unattended (DESIGN.md §15.4)
```

- The probes (except t9) and the smoke setup make **real API calls**, through the auth copied from the user's `~/.claude/settings.json`. Run them only when needed.
- Both use isolated config dirs under `.probe/`, so they never touch `~/.claude`.
- Tests (`test/harness.ts`) run a real `Manager` and `Store` in a temp dir with `FakeSession`, which is put in place of the real SDK session through `ManagerDeps.createSession`.
  - Timings are shrunk to milliseconds through `ManagerDeps` and small `cacheTtlSec`/`busyTimeoutSec` values.
  - A per-worker `Behavior` scripts how the fake answers each prompt: `turn()`, `compact()`, `crash()`, `sendMessage()`, `setBackground()`.
  - When you add a scheduler path, add a test here. Re-run the suite several times: the tests are timing-based, and they have already caught ordering races.
- `AWM_CONFIG` selects the config file. The default is `awm.config.json` in the repo root (gitignored; copy it from `awm.config.example.json`).

## Code constraints

- Relative imports must include the `.ts` extension (`./store.ts`), because Node runs the files unbundled.
- `erasableSyntaxOnly` is on, so these are not allowed: enums, namespaces, and constructor parameter properties. Assign fields in the constructor body instead.
- A new CLI command, option, config key or env var also goes in `src/help.ts` (`awm help`), which holds the help text and the config key descriptions.
- Check SDK APIs against `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`. Don't trust memory or the docs; several documented assumptions turned out wrong (see below).

## Architecture

**Process model.** `awm start` runs the daemon (`src/manager.ts`). It is the only process holding SDK sessions. Every other `awm` command is a short-lived process that talks to the daemon **only through the SQLite DB** (`<dataDir>/awm.db`, WAL mode):

| CLI command | How it reaches the daemon |
|---|---|
| `send` | inserts a message row (`--at`/`--in`: status `scheduled` with `due`; the daemon queues it when due, DESIGN.md §11) |
| `scheduled cancel` | sets a scheduled message `cancelled` |
| `job` / `jobs stop` | inserts / ends a `jobs` row; the detached runner (`job-run`) ends it and queues the report (DESIGN.md §8) |
| `attach` / `detach` | sets `workers.request` |
| `stop` | sets `meta.stop` |
| `shutdown-mode on\|off` | sets/clears `meta.shutdown_mode` (DESIGN.md §15.5) |
| `adopt` | refuses while the daemon runs; sets the worker's `session_id` and `session_cost` |
| `reset` | sets `workers.request = reset`; without a daemon, clears the session itself (`Store.dropSession`) |
| `compact` | sets `workers.request = compact`; the daemon clears it when the compaction has ended, and the CLI reads the outcome from the events (DESIGN.md §7) |
| `self-compact on\|off\|config` | sets/clears `workers.self_compact_on`, which the daemon reads every tick (DESIGN.md §7) |
| (`compact_context` tool) | not a command: a worker with `selfCompact` sets the same request itself, plus `workers.self_compact` (DESIGN.md §7) |
| `goal` | inserts a message with `kind = goal` (DESIGN.md §18) |
| `relay --peer <p>` | run by a peer machine over ssh: stores its pushed messages, returns ours (DESIGN.md §17) |
| `sync [<p>]` | one relay round with a peer, like the daemon's |

The daemon writes `meta.heartbeat` every tick. The CLI treats a heartbeat older than 5 s as "no daemon", and then makes the attach/detach state change itself.

**State lives in two places.** The `workers` row holds the durable state: `state`, `session_id`, `last_api_time`, `context_tokens`. The daemon's in-memory `Live` map holds per-open-session state: the `WorkerSession`, in-flight message ids, and the `compacting`/`closing` flags. On startup, `Store.resetOnStartup()` marks every worker except `ATTACHED` ones `CLOSED`, and puts `in_flight` messages back in the queue.

**Scheduler loop** (`Manager.step`, serialized via `tick()`/`kick()`). Each tick does, in order:
0. Queue scheduled messages that are due (`releaseScheduled`, `time` = now; DESIGN.md §11).
1. Handle attach/detach requests.
2. Handle stuck turns, then work out how many deliveries may start: none when today's spend has reached `dailyBudgetUsd`, during an API outage pause, or while shutdown mode is powering off, one at a time while probing after the pause, otherwise any number. If any may start, give each message sent to a pool to one member (`assignPoolMail`: thread affinity, then a free member, else it waits in the pool; DESIGN.md §6).
3. Deliver to open `IDLE` workers that have mail.
4. Open `CLOSED` workers that have mail, oldest waiting message first. When `M` is reached and `preempt` is on (default off), close the least-recently-used idle worker with context below T1 ("preempted for <name>"); otherwise wait for step 5 to free a slot.
   Then start the compactions asked for with `awm compact` (`compactRequested`), if deliveries may start: an idle worker in place, a closed one through `compactClosed` (free slot, else the one extra session beyond `M`). A worker with the request gets no mail until it ends; one try per request.
5. Close idle workers whose last API call is older than the cache TTL. A worker with live background tasks is held open for up to `bgHoldMaxSec`. An idle worker at or over T2 is compacted right away, while its cache is warm (its next delivery would compact it anyway); in the last `cacheMarginSec` before the TTL, one at or over T1 is. Either is then closed (`compactIdle`; it stays open if mail arrived meanwhile or background tasks run). This only happens when deliveries may start, and once per idle period (DESIGN.md §7).
   Keep-warm (`keepWarm`, only when deliveries may start) runs just before this step: replay a resting worker's last request with `max_tokens: 0` before its cache expires (see below). While it holds a worker's cache (`keptWarm`), idle compaction at T1 waits (at T2 it does not; a closed worker at or over T2 is compacted at its refresh instead of refreshed). When the refreshes stop, it compacts in the last refresh's margin instead, opening a closed worker for it (`compactClosed`): into a free slot, else as one extra session beyond `M` that closes right after (`Live.extra`).
   Right after keep-warm, `compactWarmClosed` does the same for a closed worker at or over T1 whose cache is still warm by `workers.last_api_time` and that keep-warm does not hold: typically one `awm stop` closed idle, after a restart (the proxy's stored requests are in memory only). T1 in the margin, T2 right away.
6. Todo list (`checkTodo`, `src/todo.ts`): when the team has been done (`teamDone()`: all workers `CLOSED`, no worker/pool/peer mail, no running `awm job`) for `todo.quietSec` and the list has `[ ]` items, queue a `system` reminder to `todo.worker`. After `maxNudges` reminders with the file's hash unchanged (`meta.todo_nudge`), tell the human once and stop until it changes (DESIGN.md §19).
7. Shutdown mode (`checkShutdownMode`): if it is on and the team has gone from busy to done (`teamDone()`, and no todo items still to be reminded of), wait while a message is still scheduled for a worker or peer, then first compact closed workers at or over T1 whose cache keep-warm still holds (`compactBeforeShutdown`; the team is busy again until they close), then clear the mode and start `powerOffComputer` outside the tick: the optional `shutdownScript` (`src/power.ts`, 30 s timeout), then the OS shutdown command. New turns stay paused until the countdown is over (DESIGN.md §15.5).

`deliver()` claims the batch (`inFlight` plus DB `in_flight`) **synchronously, before its first `await`**. That is what stops a concurrent tick from delivering the same batch twice.

**Turn tracking** (`src/session.ts`):
- Each turn starts with a `system/init` stream message and ends with a `result`.
- An `init` arriving while the worker is `IDLE` with nothing in flight is a **self-started turn**: a background shell finished and woke the session. Mark the worker `BUSY`.
- Compaction is sent as a `/compact` prompt. While `live.compacting` is true, `onResult` only records its cost, because `deliver()` or `compactIdle()` awaits the result via `nextResult()` (shared in `Manager.compact`).
- A successful turn that handled mail from the human but sent no message has its final text forwarded to `human` as the reply (`checkHumanReply`, `auto-reply` event; DESIGN.md §11).
- **Goals** (`src/goal.ts`, DESIGN.md §18). A `kind = goal` message is delivered alone as the bare prompt `/goal <condition>` (a slash command only runs when it is the whole prompt). Claude Code's evaluator keeps that one turn going until the condition holds. The manager learns the outcome only from the transcript's last `goal_status` record (`afterGoalTurn`): met → report to the setter; still active → the worker stopped short, report and keep `workers.goal`. A worker with a goal gets `goalTimeoutSec` instead of `busyTimeoutSec`, and its turn is interrupted at `dailyBudgetUsd`.
- Account-wide API failures (`accountWideError`: rate limit, auth, overloaded, unreachable) pause all deliveries instead of using up the messages' retries (`enterOutage`/`endOutage`, DESIGN.md §13). The error label comes from the turn's synthetic assistant message and reaches `onResult` as `apiError`.
- Cost: every result adds a `usage` row (`Manager.recordUsage`) with the turn's kind; the context size at the turn's end is filled in a moment later (`setUsageContext`) and is what `awm context` (`src/context-report.ts`) reports. `total_cost_usd` is a running total per session that continues across resume, so the turn's cost is the increase over `live.costBase`, which starts from `workers.session_cost` on resume.

**Workers are isolated from the human's Claude Code settings** (`Manager.options`, `workerEnv` in `src/config.ts`):
- `settingSources: ["project"]`: the user's hooks, permission mode and so on are never loaded.
- Only `apiKeyHelper` and `ANTHROPIC_BASE_URL` are copied from `~/.claude/settings.json`.
- A worker's own `mcpServers` (config) go in next to the in-process `awm` server, and `mcp__<server>` is added to its `allowedTools` (DESIGN.md §12).
- `permissionMode` (config, top level or per worker, `permissionModeFor`): `dontAsk` by default; `bypassPermissions` lets a worker do anything, and awm then ignores its `allowedTools` and `disallowedTools` (DESIGN.md §12). A `PreToolUse` hook (`src/hooks.ts`) allows `Read`/`Write`/`Edit` of the worker's own notes file whatever its `allowedTools`.
- Per-model `autoCompactWindow` / `effortLevel` go in through the inline `settings` option.
- `workerEnv` strips the parent's `CLAUDECODE` / `CLAUDE_CODE_*` variables. This matters when the daemon is started from inside a Claude Code session.
- `workerEnv` applies the top-level `env`, then the worker's own `env` (`null` removes a key), then `AWM_WORKER`/`AWM_CONFIG`, which no `env` may set (DESIGN.md §12).
- `workerEnv` sets `AWM_WORKER`, which `awm send` uses as the sender and `awm job` as the job's owner.

**Keeping caches warm** (`src/keepwarm.ts`, DESIGN.md §20, off by default). When a worker has `keepWarm` on, `options()` points its `ANTHROPIC_BASE_URL` at `CacheProxy` (127.0.0.1, path `/w/<worker>`), which forwards to the real base URL and keeps the worker's last main-thread request in memory. `Manager.keepWarm` re-sends it with `max_tokens: 0` every `cacheTtlSec − cacheMarginSec` while the worker is closed or idle, up to `maxIdleMin` (default: the model's break-even, 24 refreshes on Opus 5.5), and not when the team is done unless the worker's newest message went to the human. A refresh moves `workers.last_api_time` (so `deliver()` takes the later of it and the session's time) and adds a `usage` row with kind `keep-warm`, priced by the `PRICES` table. Compaction, attach and reset invalidate the stored request. Tests fake the proxy through `ManagerDeps.cacheProxy` and `Harness.onApi`.

**Self-compaction** (`src/self-compact.ts`, DESIGN.md §7, off by default). With `selfCompact` on, the worker's `awm` server also has `compact_context(keep?, next?)`. It only sets `workers.request = compact` and `workers.self_compact` (= `keep`, the focus text of `/compact`), so `compactRequested` runs it once the turn has ended. `next` is queued at once as a `kind = continue` message, which the pending request holds back until after the compaction. `awm self-compact` overrides the config at run time: `syncSelfCompact` copies `workers.self_compact_on` to `WorkerConfig.selfCompactOverride` every tick, the tool checks it at each call, and an open worker whose session was opened with the other setting (`live.selfCompact`) is closed and resumed at its next delivery (`Manager.reopen`, which waits for the old process to save its cost total). `checkHumanReply` skips a turn that ended this way and counts its human mail for the next one (`live.owedReply`). Tests: `test/self-compact.test.ts`, which calls the tool through the registered MCP server.

**Detached jobs** (`src/jobs.ts`, DESIGN.md §8). `awm job <name> '<cmd>'` records a `jobs` row and starts `awm job-run <id>` detached (own process group / session), which runs the command with output to a log, then ends the row and mails the owner in one transaction (`endJob`; only the first end counts, so a stop, a sweep and the runner cannot both report). The daemon's `sweepJobs` (every `jobSweepMs`) marks jobs whose runner died `lost`. Running jobs make `teamDone()` false. Tests fake runner liveness via `ManagerDeps.jobAlive`.

**Messaging.** The `send_message` tool (`src/tools.ts`) creates **one in-process MCP server per worker**, with the worker's name built into the handler. The SDK does not tell a tool handler which session called it. `src/messages.ts` holds the shared send rules (threads, hop budget with escalation to `human`, batch formatting), used by both the tool and the CLI. A worker entry with `count` is expanded by `expandPools` (src/config.ts) into members `<name>-1..N` with `pool` set; the pool name is an address, and `pools(cfg)` maps it to its members.

**Peer machines** (`src/peers.ts`, DESIGN.md §17). A message to `<peer>/<worker>` is stored `outbound`. The daemon of the side that connects (`peers.<p>.ssh`) runs one round per `pollSec` (`Manager.relayPeers`): one ssh call with a JSON request on stdin (push, ack of the last fetch, directory) and a JSON reply on stdout. The passive side's `awm relay` answers it (`serveRelay`). Both sides store by message id, so a repeated round changes nothing. The receiver always writes the sender as `<peer>/<name>`. Tests link two `Harness`es with an in-process `ManagerDeps.relay`.

## Verified SDK behaviour

Measured with Agent SDK 0.3.337 and Claude Code 2.1.337 on Windows. Details are in DESIGN.md §16.4.

- Auto-compaction fires at `autoCompactWindow − 33K` (`AUTO_COMPACT_BUFFER`). `"auto"` means about 967K on Opus 5.5. `loadConfig` rejects configs where this point is below `t2 + turnHeadroom`.
- `query.backgroundTasks()` does **not** list running shells; it moves foreground tasks to the background. To see what is running, use the latest `background_tasks_changed` payload.
- When the API refuses a request (after the SDK's own retries), the turn still ends with a `result`: subtype `success`, `is_error: true`, `terminal_reason: "api_error"`, `api_error_status` (null if the connection was refused). The session stays open. 529 and connection refused are both labelled `server_error` (probe t9, a local fake API, no real calls).
- A `PreToolUse` hook returning `permissionDecision: "allow"` overrides a `dontAsk` denial for that one call (probe t8). It does **not** override Claude Code's safety check for writes under `.claude/` (except `commands`/`agents`/`skills`), `.git/`, `.vscode/` and similar; allow rules don't either. `loadConfig` rejects a todo list or notes file there (`protectedDir`, src/hooks.ts).
- Under `bypassPermissions` (needs `allowDangerouslySkipPermissions: true`), `allowedTools` limits nothing, `disallowedTools` passed to the SDK still denies (so awm passes none), and writes under `.claude/` and `.git/` work. A `dontAsk` session can be resumed in it (probe t13). Claude Code refuses it as root.
- `close()` does **not** kill background shells; they keep running as orphans. Call `stopTask` before closing (`WorkerSession.stopBackgroundTasks`).
- Re-sending a session's last main-thread `/v1/messages` request with `stream` removed and `max_tokens: 0` is accepted. It reads the whole cached prefix, writes nothing, produces no output, and restarts the 5-minute TTL. A resumed session sends the same prefix, even after Claude Code takes its cache for cold. `ANTHROPIC_BASE_URL` may carry a path prefix, and every request has `x-claude-code-session-id`, equal to the SDK session id (probe t11; the keep-warm feature, DESIGN.md §20).
- `session_state_changed` is in the types but was never emitted, so don't depend on it. The same goes for `active_goal`.
- `/goal <condition>` as the whole prompt sets the goal and works toward it in the same turn. Every evaluator check runs inside that turn (one `init`, one `result`; a failed check arrives as a synthetic "Stop hook feedback" user message). The goal's state is written only to the transcript, as `goal_status` attachments, and the goal survives close and resume. `/goal` and `/goal clear` cost nothing (probe t10).
- On resume, the session keeps the system prompt recorded on its first request (`systemPrompt.snapshot`, on by default). A new `append` is ignored until compaction. `open()` compares `workers.prompt_hash` (`promptHash()` in `src/prompt.ts`) with the current value. If the worker's own role, instructions or pool changed, it starts fresh from notes. If only the shared parts changed, it resumes and sends the new text with the first delivery (DESIGN.md §9).
- Transcript cleanup (`cleanupPeriodDays`) ages files by **mtime** and also runs in SDK sessions. A missing transcript on resume makes the manager start a fresh session seeded from the worker's notes file.
- A transcript's last `cost-state` record holds the session's `totalCostUSD`; resume continues from it. It is written as the process exits, and `close()` can kill the process before that, so it may miss the last turns; `open()` then takes the base from it, not from `workers.session_cost` (`resumeCostBase`). `awm adopt` (`src/adopt.ts`) reads it to set `workers.session_cost`, so a CLI session taken over by a worker does not count its history as spend.
- `claude --resume <id>` on an SDK-created session keeps the same session id, both with `-p` and interactively (checked by hand). That is what makes `awm attach`/`detach` work. Spend during an attach shows up in the worker's next manager turn, because `total_cost_usd` continues from the transcript.
