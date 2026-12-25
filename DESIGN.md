# AI Worker Manager — Design

## 1. Purpose

A computer can run only a few Claude sessions at a time, and each session has a limited context window.
AI Worker Manager runs a team of AI workers (Claude sessions) under these limits:

- At most **M** sessions are open at once. The others are closed and resumed when they have work.
- Workers talk to each other only through **inboxes**. A worker with nothing to do is closed.
- Context size is controlled by **compaction**. Compaction is timed against the prompt-cache lifetime so it costs as little as possible.

## 2. Glossary

| Term | Meaning |
|---|---|
| Worker | A long-lived AI agent (one Claude session) with a unique name and one role. |
| Open / Closed | Open means a live session process is running. Closed means the process has exited but its `session_id` is kept so the session can be resumed. |
| Turn | One prompt sent to a worker plus all the work it does until it stops and waits for input. |
| Idle time | `now - last_api_time`, where `last_api_time` is when the worker's last model request finished. |
| Cache warm | `idle time < C - CACHE_MARGIN`. The prompt cache is still valid, so re-reading the context is cheap. |
| Context tokens | The context size reported by the worker's last response: input + cache-read + cache-creation tokens. |

## 3. Configuration

| Name | Default | Meaning |
|---|---|---|
| `M` | 3 | Maximum number of **open** sessions (busy or idle). One exception: a single compaction-only session when keep-warm stops (§7). |
| `C` | 5 min | Prompt-cache lifetime. |
| `CACHE_MARGIN` | 30 s | Safety margin so decisions are not made right at the cache-expiry boundary. Also the window in which an idle worker over `T1` is compacted before closing (§7). Must be below `C`. |
| `W` | model's window | Context window of the model in use. |
| `T1` | 253K | Compaction threshold when the cache is cold. |
| `T2` | 393K | Compaction threshold when the cache is warm. |
| `BG_HOLD_MAX` | 30 min | Longest time an idle worker is kept open because one of its in-session background shells is still running. |
| `PREEMPT` | off | Close the least-recently-used idle worker with context below `T1` at once when all `M` slots are taken and a closed worker has mail (`preempt`, §6). |
| `SELF_COMPACT` | off | Workers decide themselves when to compact their context, with a `compact_context` tool; not below `minContextTokens` (60K) (`selfCompact`, §7). |
| `MAX_HOPS` | 20 | Message budget per thread before the thread is escalated to the human. |
| `BUSY_TIMEOUT` | 60 min | A turn running longer than this is treated as stuck. |
| `MAX_RETRIES` | 3 | Delivery attempts before a message is marked failed. |
| `NOTIFY` | on | Desktop notification for each message to the human (§11). |
| `OUTAGE_BASE` / `OUTAGE_MAX` | 5 min / 30 min | First and longest pause after an account-wide API failure (§13). |
| `DAILY_BUDGET` | none | Spend limit in USD per local day, all workers together (`dailyBudgetUsd`, §14). |
| `SHUTDOWN_SCRIPT` | none | Command line run before shutdown mode turns the computer off (`shutdownScript`, §15.5). |
| `SHUTDOWN_SCRIPT_TIMEOUT` | 30 s | The shutdown script is killed after this (`shutdownScriptTimeoutSec`, §15.5). |
| `MACHINE` | none | This computer's name on peer machines (`machine`, §17). |
| `PEERS` | none | Other machines' teams this one exchanges messages with, and how (`peers`, §17). |
| `TODO` | none | The team's todo list, the worker that keeps it, and how it is reminded (`todo`, §19). |

Validation at startup:

- `T1 < T2`.
- `T2` must be clearly below the worker's auto-compact point, with room for one full turn of growth. Otherwise the session compacts itself mid-turn before the manager does.
  - Measured (§16.4): auto-compaction triggers at `autoCompactWindow − 33K` (reported as `autoCompactThreshold` by `getContextUsage()`).
    - With `"auto"`, Opus 5.5 uses its full 1M window, so it compacts at 967K. That is far above `T2`, which is safe but much later than we want.
    - With `500000`, it compacts at 467K, which leaves 74K of headroom above `T2 = 393K` for one turn.
  - Workers set `autoCompactWindow` explicitly (§16). At startup the manager checks that `autoCompactThreshold > T2 + turn headroom`.
- `T1` and `T2` above 200K require a model with a large (for example 1M-token) context window. Store the thresholds as fractions of `W` if more than one model is supported.

## 4. Data model

### Worker

| Field | Notes |
|---|---|
| `name` | Unique. It is the worker's address. |
| `role` | Short description of what this worker is responsible for. Several workers can share a role as a pool (§6). |
| `system_prompt` | Role instructions, list of the other workers, messaging rules (§9). |
| `workdir` | The worker's own git worktree or directory (§12). |
| `notes_path` | Persistent notes/handoff file the worker maintains (§7). |
| `session_id` | Used to resume the session after it has been closed. |
| `prompt_hash` | Fingerprint of the instructions the session was started with or last given (§9). |
| `state` | `CLOSED`, `STARTING`, `IDLE`, `BUSY`, `COMPACTING`, `CLOSING` or `ATTACHED` (§5). |
| `last_api_time` | Updated after every main-thread model response, mid-turn too. Subagent responses don't count: they don't warm this session's cache. |
| `context_tokens` | Updated after every main-thread model response (input + cache writes + cache reads + output, the way Claude Code counts it). At the end of each turn and before each delivery, `getContextUsage()` replaces it. |
| `idle_since` | When the current `IDLE` period started. |
| `turn_started_at` | Used for `BUSY_TIMEOUT`. |
| `compacting_since` | Set while the SDK reports it is compacting (`system/status` `compacting`), e.g. an auto-compaction mid-turn; cleared by the next status, the compact boundary, the turn's result, or close. Shown only by `awm status`. |
| `self_compact_on` | `awm self-compact on\|off`: overrides the config's `selfCompact` (§7). Empty = follow the config. |
| `self_compact` | With `request = compact`: the worker asked for it itself, and what its summary should keep (§7). Empty when the human did. |
| `goal` | The goal set with `awm goal` and its last state (§18), or empty. |

### Message

| Field | Notes |
|---|---|
| `id` | Unique. |
| `from` | Worker name, `human`, `system`, or `<peer>/<name>` for a message from another machine (§17). **Set by the manager**, never by the worker. |
| `to` | Worker name, pool name (§6), `human`, or `<peer>/<worker>` for a worker on another machine (§17). A pool message gets its member's name when it is assigned. |
| `time` | Set by the manager when the message is queued. A scheduled message gets the time it was sent at (§11). |
| `body` | Text. |
| `reply_to` | Optional id of the message being answered. |
| `thread_id` | Copied from `reply_to`'s thread, or a new id for a new conversation. |
| `hops` | Number of messages so far in the thread (§10). |
| `status` | `queued`, `in_flight`, `done`, `failed`, `blocked` (§10), `outbound` (for another machine, waiting for the relay, §17), `scheduled` (waiting for its `due` time, §11) or `cancelled` (a scheduled message called off). |
| `attempts` | Number of delivery attempts. |
| `pool` | For a message sent to a pool: the pool's name, kept after assignment. |
| `kind` | `goal` for `awm goal` (§18): delivered alone as a bare `/goal` command. Otherwise empty. |
| `due` | For a message sent with `awm send --at/--in` (§11): when it is to be sent. Kept after that. |

An **inbox** is all messages with `to = worker` and `status = queued`, ordered by `time`.

### Storage

Use one SQLite database (`awm.db`) for workers and messages. Transactions give atomic inbox writes and status changes, even when several workers send messages at the same moment.

## 5. Worker state machine

```
          open()               deliver()            turn ends
 CLOSED ─────────► STARTING ─────────► BUSY ─────────────────► IDLE
   ▲                                    ▲                       │
   │                                    │ deliver()             │
   │         close()                    └───────────────────────┤
   └──────── CLOSING ◄───────────────────────────────────────────┘
                                         (idle > C, empty inbox, no bg job)

 IDLE/STARTING ──needCompact──► COMPACTING ──► (then BUSY via deliver)

 IDLE ──idleCompact──► COMPACTING ──► CLOSING ──► CLOSED
                                  └─► IDLE  (mail arrived meanwhile, or bg job running)

 IDLE/CLOSED ──awm attach──► (close SDK session) ──► ATTACHED ──awm detach──► CLOSED
```

Rules:

- A prompt is sent **only** to a worker in `IDLE` or `STARTING`.
- **Open count** is the number of workers not in `CLOSED`, and it never goes above `M`.
  - `ATTACHED` counts as open, because the human's interactive session uses the machine just like a worker session.
- The manager never delivers to, closes or compacts an `ATTACHED` worker (§11). Messages for it queue until it is detached.
- If a background shell finishes and wakes the worker by itself, the worker goes `IDLE → BUSY` without being prompted (confirmed, §16.4). The manager must watch for this.
  - It tracks state from the stream (a turn starts with a `system`/`init` message and ends with a `result`), not only from its own prompts.
  - It never sends a prompt while that self-started turn is still running.
- Only the scheduler changes worker state (§6). There are no independent async rules for each worker.

## 6. Scheduler

One loop, driven by events. It wakes on:

- a message being queued,
- a turn ending,
- a session finishing opening, closing or compacting,
- a background shell ending,
- a timer tick every second, which catches idle timeouts, stuck turns, the end of a retry or outage pause, scheduled messages coming due (§11), and `awm` CLI requests (attach, detach, reset, compact, stop) written to the database.

```
cacheWarm(w)   = now - w.last_api_time < C - CACHE_MARGIN
needCompact(w) = w.context_tokens >= (cacheWarm(w) ? T2 : T1)
idleCompact(w) = state == IDLE and not hasMail(w)
                 and C - CACHE_MARGIN <= now - w.last_api_time <= C
                 and w.context_tokens >= T1
                 and deliveries may start (no budget, outage or power-off pause)
                 and not tried yet for this idle period
                 and keep-warm will not refresh w's cache first (§20)
hasMail(w)     = exists message to w with status = queued
openCount      = count of workers with state != CLOSED

on wake:
  # 1. Deliver to open idle workers (they need no new slot)
  for w in workers where state == IDLE and hasMail(w):
      deliver(w)

  # 2. Bring in closed workers with mail, oldest waiting message first
  for w in workers where state == CLOSED and hasMail(w),
           ordered by oldest queued message time:
      if openCount < M:
          open(w); deliver(w)
      else:
          v = (PREEMPT only) the IDLE worker with longest idle time where
                not hasMail(v) and no running bg shell
                and v.context_tokens < T1
          if v exists:
              close(v, "preempted for w"); open(w); deliver(w)
          else:
              break                     # no slot; wait for next event (step 3 frees one)

  # 2b. Compactions asked for with awm compact or compact_context (§7): idle workers in place, closed
  #     ones in a free slot or as the one session beyond M

  # 3a. Keep caches warm (§20, keepWarm on): a resting worker whose last request is
  #     about to leave the cache -> replay it with max_tokens 0 (no slot needed).
  #     When the refreshes stop with the cache still warm, a closed worker at or
  #     over T1 is opened and compacted if a slot is free (§7)

  # 3. Close idle workers (compacting first if the cache is about to expire, §7)
  for w in workers where idleCompact(w):
      compact(w)                       # in the background, like deliver
      if hasMail(w) or running bg shell:  w.state = IDLE
      else:                               close(w)   # also when the compaction failed
  for w in workers where state == IDLE and not hasMail(w)
                     and now - w.last_api_time > C:
      if no running bg shell
         or now - w.idle_since > BG_HOLD_MAX:
          close(w)

  # 4. Stuck turns
  for w in workers where state == BUSY
                     and now - w.turn_started_at > BUSY_TIMEOUT:
      abort turn; requeue its in_flight messages; notify human

  # 5. Todo list (§19): the team has been done for TODO.quietSec and the
  #    list has open items -> queue a reminder to its keeper (limited by maxNudges)
```

### Fairness

- Closed workers are served in order of their **oldest waiting message**.
- **Preemption** (`preempt`, off by default). When slots are full and a closed worker has mail, the idle worker unused the longest is closed to make room (step 2). Only a worker that is idle, has no mail, no running background shell and context below `T1` is closed; busy, compacting and attached workers never are. A worker at or over `T1` would have to be compacted on a cold cache at its next turn, so it is left open until step 3 compacts it while the cache is still warm (§7) and closes it. The price is that the evicted worker's next turn starts with a cold cache. With `preempt` off, the waiting worker instead waits until step 3 closes an idle worker past the cache lifetime (up to `C`), and pool assignment (§6, below) does not count idle workers as free slots.
- Optional for later: a worker that has taken N turns in a row gives up its slot when others are waiting.

### Worker pools

- A worker entry with `"count": N` is a **pool**: N workers `<name>-1` ... `<name>-N` with the same role and settings. Each member is an ordinary worker with its own session, notes file, state and slot.
  - `{name}` in `workdir` and `notes` becomes the member's name, so each member gets its own directory. Members may share a workdir only with `"sharedWorkdir": true` (for example read-only reviewers), and never share a notes file.
  - The manager does not create git worktrees. Create them first (`git worktree add ../wt/coder-1`); otherwise a member starts in an empty directory.
- The pool's name is an address. A message to it is queued with `to = <pool>`. At the start of a wake (before step 1) it is given to one member: `to` becomes the member and `messages.pool` keeps the pool's name. Which member:
  1. A **reply** (`reply_to` set) goes to the member that last sent or received a message in that thread, other than the sender, even while that member is busy: it has the context. So a reviewer can answer `coder` and the answer reaches the coder that asked.
  2. Otherwise a **free** member: no mail of its own, not attached, not backing off after failed opens. Open idle members first, warmest cache first. Then closed members, smallest context first, but only while a slot is free or can be made (counting closed workers already waiting for one).
  3. Otherwise the message **stays in the pool** and goes to the first member that becomes free. A member gets one new task at a time, so queued work spreads over the members instead of piling onto one.
- Nothing is assigned while no delivery may start (daily budget reached, outage pause), so the work goes to whichever member is free later.
- A member that fails to open gives its pool messages back to the pool. Messages addressed to it by name stay with it.
- Other workers see the pool as one line in their team list. Each member is told that it is one of N and to set `reply_to` when it asks about its task, so the answer comes back to it.
- Members can still be addressed by name (`coder-2`) and attached, and appear separately in `awm status` and `awm cost`. `awm status` also shows pool messages waiting for a free member; `awm log <pool>` lists the pool's messages.

## 7. Delivery and compaction

```
deliver(w):
  msgs = all queued messages to w, ordered by time   # batch, not one at a time
  mark msgs in_flight, attempts += 1
  if needCompact(w):
      w.state = COMPACTING
      compact(w)
  w.state = BUSY; w.turn_started_at = now
  prompt(w, format_batch(msgs))
  on success:
      mark msgs done
      update w.last_api_time, w.context_tokens
      w.state = IDLE; w.idle_since = now
  on failure (crash, API error, rate limit):
      mark msgs queued again (failed if attempts > MAX_RETRIES -> notify human)
      w.state = CLOSED or IDLE depending on session health
      retry with exponential backoff
```

### Batch format

```
You have 2 new messages.

--- message id=m41 from=planner time=2026-12-05T10:02:11Z thread=t7 reply_to=m39
<body>

--- message id=m42 from=human time=2026-12-05T10:03:40Z thread=t9
<body>
```

### Compaction

- **Why two thresholds:** compaction is itself a pass over the whole context.
  - With a cold cache, every new prompt already pays the full uncached price, so it is worth compacting early (`T1`).
  - With a warm cache, reading the context is cheap, so the worker can grow until `T2`.
- **Default method:** before the prompt, send `/compact` (optionally followed by focus instructions) as an ordinary prompt and wait for its result.
  - The SDK emits a `compact_boundary` system message when compaction happens, and the `PreCompact` hook reports `trigger = manual | auto`.
  - Any compaction with `trigger = auto` means `T2` or `autoCompactWindow` needs tuning. Log it.
- **Notes file:** each worker keeps `notes_path` up to date with goals, decisions, current state and open items. This keeps the important details that compaction loses.
- **Alternative** (config `compact_mode = fresh`): above the threshold, start a **new session** and seed it with the notes file instead of compacting. This is cheaper and more predictable, but the worker must keep its notes in good shape.
- The manager checks thresholds before delivery, when a worker goes idle over `T2`, and once more when an idle worker's cache is about to expire (below). Growth during a turn is handled by the session's own auto-compaction, which is why `T2` must sit below it.
- **Idle compaction.** An idle worker with no mail whose context is at or over `T1` is compacted in the last `CACHE_MARGIN` before its cache expires (`now - last_api_time` between `C - CACHE_MARGIN` and `C`), and then closed (`Manager.compactIdle`).
  - Why: once the cache expires, its next delivery would compact anyway, with the context read at the cache-write price. Just before expiry, the same compaction reads it at the cache-read price. Waiting until the cache stops counting as warm keeps the `T2` allowance for mail that arrives in time.
  - Cost: it is wasted only when the worker never gets mail again (the context read at cache-read price plus the summary's output). Mail days later still benefits, because the session resumes already compacted.
  - The worker closes right after: keeping the slot for a small compacted context's cache is not worth delaying a waiting worker by another `C`. Exceptions: mail arrived during the compaction (delivered next, on the warm compacted context), or a background shell runs (closing would stop it; it closes on the normal schedule).
  - A failed or timed-out idle compaction logs `compact-failed` and closes the worker too (unless a background shell runs); it is tried once per idle period.
  - It starts only when a delivery could (not during a daily-budget, outage or power-off pause), never for an `ATTACHED` worker or one with a pending request. An attach request made during it waits until it ends.
  - A human who attaches later sees the compacted conversation.
- **Over `T2`, right away.** An idle worker with no mail at or over `T2` whose cache is still warm (more than `CACHE_MARGIN` left) is compacted at once, not in the margin, and then closed like any idle compaction (`compactIdle(…, "T2")`, `compact-start` says `T2`, `close` says "compacted while idle, over T2").
  - Why: its next delivery compacts it anyway (warm, it is over `T2`; cold, over `T1`), and so does idle compaction if no mail comes. Waiting only keeps a context that will be thrown away warm, by keep-warm refreshes or by holding the slot. Same cache-read price now as at the delivery, and the next mail starts without the compaction's delay.
  - It does not wait for keep-warm (§20). A closed worker at or over `T2` whose refresh comes due (one that closed before this rule, or whose context was measured over `T2` only later) is compacted on that cache instead of refreshed (`compactClosed(…, "T2")`, `keep-warm-end` "over T2, compacted instead"); without a free slot it is opened beyond `M` as below. After a failed idle compaction keep-warm does not open it for this again until a turn succeeds.
  - It assumes `/compact` reuses the main thread's cache prefix, which the `T1`/`T2` reasoning above assumes too. The `usage` row of a warm compaction (`kind = compact`) shows it: `cache_read_tokens` should be close to the context size.
  - **With keep-warm (§20)** the cache expires only when the refreshes stop, so that is when it is compacted. While keep-warm will refresh the worker's cache before it expires (`Manager.keptWarm`), idle compaction waits, and the worker closes at its own cache lifetime as usual. When the refreshes stop at a due point (horizon reached, or the team is done) with under `CACHE_MARGIN` left on the last refresh's cache, or right away when shutdown mode is about to power off (§15.5), an open worker is compacted by step 3, measured from that refresh. A closed one at or over `T1` is opened, compacted and closed again (`Manager.compactClosed`), if it would resume the same session (transcript present, own instructions unchanged). It takes a free slot that no closed worker with mail waits for. **Exception to `M`:** without one, it is opened anyway, beyond `M` (`Live.extra`, `compact-start` says "opened beyond M"). Only one such session at a time, it does not count toward `M` (so no waiting worker is delayed), and it closes right after the compaction, even if mail came meanwhile (the mail reopens it through a slot). With `M = 2` and a busy team the slots are rarely free (heron, 2026-12-11: qa at 302K reached its horizon with both slots busy and was compacted cold 4 minutes later); a cold compaction of such a context costs far more than one extra session for a minute. A second worker whose refreshes stop while the extra session runs gets it next if its cache still has time left (below), else it is compacted cold at its next delivery. Where keep-warm does not refresh the worker (unknown price, below `minContextTokens`, team done from the start, a failed refresh), idle compaction runs as above.
- **Closed, but still warm** (`Manager.compactWarmClosed`, each tick just after keep-warm). A closed worker at or over `T1` whose cache is still warm by `workers.last_api_time`, and that keep-warm does not hold, is compacted on that cache like an idle one: at `T1` in the last `CACHE_MARGIN`, at `T2` right away, through `compactClosed` (free slot, else the one session beyond `M`), then closed.
  - Why: `awm stop` closes idle workers as they are, before their idle compaction is due, and keep-warm's stored requests do not survive the restart (§20). Seen on cinecast, 2026-12-13: backend at 326K and qa at 295K were closed by `awm stop` 2 minutes after their last turn, the daemon was started again 17 s later, and nothing compacted them before their caches expired; they would have been compacted cold at their next mail.
  - It also retries a worker whose keep-warm ended without the compaction it should have had (the extra session was in use, team done before any refresh), while its cache lasts.
  - Same limits as idle compaction: only when a delivery could start, not for a worker with a request pending, not again after a failed idle compaction until a turn succeeds.
- **On request** (`awm compact <worker|pool>...` or `--all`, `Manager.compactRequested`). The human compacts workers now, whatever their context size and cache, for example before a new piece of work.
  - The CLI sets `workers.request = compact` (not for an `ATTACHED` worker, one with another request, or one with no session) and needs the daemon, which holds the sessions. While the request is pending the worker gets no mail.
  - An `IDLE` worker is compacted in its open session, a `BUSY` one when its turn ends. Both then close like after an idle compaction, or stay open for mail or a background shell. A `CLOSED` one goes through `compactClosed`: a free slot that no other closed worker with mail waits for, else the one session beyond `M`. With neither free, it waits for a later tick, so many closed workers on a full machine are compacted one after another.
  - A closed worker that would not resume its session (transcript gone, own instructions changed) has nothing to compact: `compact-skipped`.
  - It is an API call, so it starts only when a delivery could (budget, outage and power-off pauses). After an outage's pause it may be the probe (§13): the worker's own mail waits behind it, so holding it back until the outage ends could hold both forever.
  - One try: the request is cleared when the compaction ends, well (`compact-done`) or not (`compact-failed`), so a failure does not hold the worker's mail. Any other compaction that finishes meanwhile answers it too. It survives a daemon restart, and `awm attach` or, without a daemon, `awm reset` replaces it.
  - The CLI waits and prints each outcome from the events. With `--no-wait`, or run by a worker (`AWM_WORKER`), it returns at once: a worker's own compaction only starts after the turn that asked for it.
- **By the worker itself** (`selfCompact`, top level or per worker, off by default; `src/self-compact.ts`). Only the worker knows when it is done with what it has read; the thresholds only know the size. With it on, the worker gets:
  - a tool `compact_context(keep?, next?)` in its `awm` MCP server,
  - a prompt section on when to compact (a finished task, a concluded investigation) and when not to (mid-step),
  - its context size with every delivery ("Your context is about 213K tokens."), since a session does not see its own.
  - The tool only records the request, as `awm compact` does (`workers.request = compact`, with `workers.self_compact` = `keep`), so everything under *On request* applies: it runs when the turn ends, needs no slot, waits for budget and outage pauses, and is tried once. `keep` goes to `/compact` as its focus text, on one line.
  - `next` is for a worker that still has work. It is queued at once as mail from `system` to the worker (`kind = continue`). Mail waits while the request is pending, so it arrives right after the compaction, in the same session. It also arrives when the compaction fails, or after a daemon restart. Without `next` the worker closes.
  - Refused: below `minContextTokens` (little to gain, and it stops a compact-and-continue loop that does no work in between), while a goal is set (§18: its turn does not end until the goal is met), when already asked for, and while another request is pending. A refused call queues nothing.
  - A turn that ends this way with `next` has not answered the human yet, so its final text is not forwarded as the reply (§11). The human's mail counts for the turn after the compaction.
  - `T1`, `T2` and idle compaction stay as they are, as the safety net for a worker that never compacts.
  - Turning it on changes only the shared part of the prompt (§9), so a worker keeps its conversation and gets the new text with its next delivery.
  - **At run time:** `awm self-compact on|off [worker|pool...]` sets `workers.self_compact_on`, which wins over the config until `awm self-compact config` clears it. It is durable, so a restart keeps it. The daemon reads it every tick.
    - A session's tools and prompt are fixed when it opens. So an open worker whose session has the other setting is closed and resumed at its next delivery (`close` says "self-compact turned on, reopening"), and gets the new instructions with that delivery (§9). While background tasks run, it is not reopened, since closing would stop them; a later delivery does it.
    - Between the two (`Manager.reopen`) it stays `CLOSING`, keeping its slot, until the old process has saved its cost total in the transcript, at most 3 s. The process writes it as it exits (§14). Resumed 40 ms after `close()`, the session once took the older total as its base, and a $0.02 turn was counted as $0.19 (measured 2026-12-23).
    - Off does not wait for that: the tool checks the setting at each call and refuses. A compaction already asked for still runs, and its `next` note is delivered.
    - A worker cannot run the command (`AWM_WORKER`): the switch is the human's.
    - Switching kept the prompt cache in that test: the first turn after each reopening wrote about 2K tokens of a 30K context.
  - Checked with the real API (2026-12-23): Claude Code takes the focus text, and a worker told to compact midway kept what it named in `keep` and went on from `next`.

## 8. Closing and background work

- **Recommended pattern:** workers do not keep long jobs as in-session background shells. They run them **detached** with `awm job <name> '<command>'` (`src/jobs.ts`), and the job's end arrives as mail. The worker can then be closed while the job runs and is woken by its inbox when the job finishes. See *Detached jobs* below.
- **Safety net:** if a worker still has an in-session background shell running, the manager keeps it open (it is not chosen as a victim in step 2) for up to `BG_HOLD_MAX` after it became idle. After that it is closed and the shell dies.
- **The manager never prompts a worker to ask whether it can stop.** With a cold cache, that question costs a full uncached context pass, and asking it again every `C` minutes repeats the cost.
- Closing means the session process exits and `session_id` is kept. Opening resumes from `session_id`.
- Facts from the SDK docs and our tests (§16.4):
  - The Bash tool's `run_in_background` works in the SDK. In unattended runs a background command has a 30-minute default limit (2 h maximum).
  - **Detecting running shells:** the stream emits `background_tasks_changed` with the full set of live background tasks every time that set changes, so the manager just stores the latest set. `task_started` and `task_notification` (`completed`/`failed`/`stopped`) mark each task's start and end.
  - **An idle session wakes up by itself** when a background shell finishes. It starts a new turn, which costs tokens and counts as `BUSY`.
  - **`close()` does not kill background shells (tested on Windows).** The shell process keeps running as an orphan, and its result is lost. Background tasks are also not restored on resume; the transcript only notes that they did not finish.
- So before closing a worker whose background-task set is not empty, the manager must do one of two things:
  - keep the worker open (up to `BG_HOLD_MAX`), or
  - call `stopTask(task_id)` for each task and wait for its `task_notification`, then close.
- These findings are why detached jobs that post to the inbox are the recommended pattern.

### Detached jobs (`awm job`)

Before `awm job`, the prompt told workers to run `nohup sh -c '<command> > <log> 2>&1; ...; awm send --to <self> "job finished"' &`. That worked, but the manager could not see the job: `awm status` showed the worker `IDLE` with `BG 0` while a push or a test suite ran, and the team counted as done, so shutdown mode could power off mid-job (§15.5) and the todo keeper could be reminded (§19). `awm job` keeps the pattern and records the job.

- `awm job [--log <file>] <name> <command...>` inserts a `jobs` row (owner = `$AWM_WORKER`, else `human`; `status = running`), starts the runner `awm job-run <id>` **detached** (its own session and process group via `setsid` on Linux/macOS, its own hidden console on Windows; stdio ignored), records the runner's pid, prints the id and the log path, and returns. The Bash call that ran it ends at once.
- The runner appends a header, the command's output and a footer to the log (default `<dataDir>/jobs/<id>-<name>.log`). It runs the command through `/bin/sh -c` in the caller's directory; on Windows through the Git Bash found on `PATH` (the shell a worker's Bash tool uses; the WSL launcher in System32 is skipped), else `cmd.exe`. It ignores SIGHUP and SIGTERM, so a hangup or a plain kill of the runner leaves the command to finish and be reported.
- When the command exits, the runner records the end (`finishJob`: only when the row is still `running`) and queues a message from `system` to the owner with the exit code (or signal), the duration and the log path, in one transaction (`endJob`). The owner is woken like any mail. An owner no longer in the config gets it as `human`.
- `awm jobs stop <id|name>` kills the runner's process group (`taskkill /t /f` on Windows), then records the job `stopped` and tells the owner. `awm jobs [--all]` lists running jobs and those that ended in the last 24 h.
- **Lost jobs.** Every `jobSweepMs` (10 s) the daemon checks each running job's runner (`runnerAlive`: the pid exists and, on Linux, its `/proc/<pid>/cmdline` holds the job id, so a pid reused after a reboot does not count). A job whose runner is gone without recording an end (a reboot, `kill -9`), or whose pid was never recorded after 60 s, becomes `lost`, and its owner is told that the command's outcome is unknown (`job-lost` event).
- A running job is **work**: `teamDone()` is false while any job runs, so shutdown mode (§15.5) and todo reminders (§19) wait for it. It does not hold the owner's session open: the worker closes on the normal schedule, which is the point.
- `awm status` shows a `JOBS` column (running jobs per worker) next to `BG` (in-session background tasks), and lists the running jobs.

## 9. Messaging tool and worker system prompt

### Tool

Expose it as a custom tool (Agent SDK / MCP) named `send_message`, and also as a CLI command for detached jobs:

```
send_message(to: string, body: string, reply_to?: string) -> message_id
awm send --to <name> [--reply-to <id>] "<body>"
```

With `selfCompact` on, the same server also has `compact_context(keep?, next?)` (§7).

The tool handler is not told which session called it.

- The manager therefore builds **one in-process MCP server per worker**, created by `create_sdk_mcp_server` / `createSdkMcpServer`.
- That server's handler has the worker's name built in.
- Each worker gets only its own server, so `from` is always correct.

The manager:

- sets `from` (from the worker the server was built for), `time`, `thread_id` and `hops`,
- rejects an unknown `to` with an error listing the valid names,
- writes the message in a single transaction.

### System prompt template

It is appended to the Claude Code preset (`systemPrompt.append`) and is **not** repeated in every prompt.

```
You are <name>. Your role: <role>.

Other workers you can message:
- <name>: <role>
- ...
- human: the person overseeing this team; message them for decisions,
  approvals, final results, or when you are blocked.

Rules:
- To ask or tell another worker something, call send_message(to, body, reply_to?).
  Do not wait or poll for an answer: end your turn. Replies arrive as new messages.
- Nobody reads your text outside tool calls: every answer, even a one-line
  reply to a quick question, goes through send_message.
- You cannot ask questions interactively (AskUserQuestion is unavailable).
  To ask the human anything, send_message(to="human", ...) and end your turn.
- Answer a message by sending a reply with reply_to set to its id.
- Every message costs its recipient a turn: no acknowledgements, thanks or
  "please wait" messages.
- Keep <notes_path> up to date with goals, decisions, current state and open
  items, at milestones rather than after every message.
- Run long jobs with `awm job <name> '<command>'`: it returns at once, the job
  survives the session closing, and its end arrives as a message (§8). Do not
  leave background shells running.
- Work only inside <workdir>.
```

### When the instructions change

The SDK records a session's system prompt on its first request and sends that record again on every later request and on resume (`systemPrompt.snapshot`, on by default). A different `append` passed when a session is resumed is **ignored** until the session is compacted (§16.4). So after a config change, a resumed worker would keep its old instructions. Tool permissions are not affected: `allowedTools`/`disallowedTools` are process options and apply at once.

The manager therefore stores `promptHash()` (`src/prompt.ts`) in `workers.prompt_hash`: `<own>:<full>`.
- `own` hashes what the human sets for this worker: `role`, `instructions`, `pool`. With `instructionsFile`, `instructions` is that file's text (read when the config is loaded, line endings normalized), so editing the file counts as changing the instructions.
- `full` hashes the whole appended text. The peer directories (§17) are left out, because they change with relay rounds.

When `open()` would resume a session, it compares the stored value with the current one:

| Stored vs current | What happens | Event |
|---|---|---|
| equal, or nothing stored (a database from before this) | resume as usual | – |
| `own` differs | start a new session; the first delivery says the instructions changed and tells the worker to read its notes file (the same path as a missing transcript, §13) | `instructions-changed` |
| only `full` differs (team, other machines, the manager's own text) | resume, and put the whole new text before the first delivery, saying that it replaces the old instructions. This keeps the conversation when, for example, a teammate is added. The next compaction makes it the recorded prompt. | `instructions-updated` |

The new value is stored once that first delivery has been sent, so a session that closes before then gets the same treatment at its next open. `awm adopt` (§11) stores `<own>:adopted`: a session the human started never had the worker's instructions, so its first delivery carries them.

Any new session whose notes file is not empty also starts with a pointer to that file. This covers `awm reset` (§11) and a session id cleared by hand.

## 10. Loop protection

- Each message carries `thread_id` and `hops` (the previous message in the thread's hops + 1).
- When `hops > MAX_HOPS`, the message is not delivered. The manager instead sends a `system` message to `human` with a summary of the thread.
- A daily spend limit for all workers together (`dailyBudgetUsd`, §14).
- Optional: a token or cost budget for each thread and for each worker per day.

## 11. The human

- `human` is a reserved address. Messages to `human` appear in the manager's UI or log and can trigger a notification.
- Notification (`notify`, default on; `src/notify.ts`): the daemon notifies once per message to `human` when it prints it, including `system` messages about failures.
  - On Windows it starts a hidden Windows PowerShell 5.1 process that shows a toast through WinRT (title `AI Worker Manager - from <sender>`, the first 200 characters of the body) and beeps. Other platforms: nothing yet.
  - Windows shows only about four lines of a toast body, whatever the text length. So the full message is also written to `<dataDir>/notify/<message id>.txt` (UTF-8 with BOM, CRLF, a `From`/`Time`/`Id` header), and clicking the toast or its "Open full message" button opens that file in the default text editor. Only the newest 200 files are kept. If the file can't be written, the failure is logged and the toast is shown without a click action.
  - **A click marks the message read.** Opening a message from its toast takes it out of `awm inbox` (status `done`, as `awm inbox` does); a toast that is not clicked leaves its message in the inbox. A toast can only launch a URI, so the click goes through a URI scheme of our own (`registerOpenHandler`, checked by hand):
    - At the first clickable toast of each run, the daemon registers the scheme `awm-<8 hex>` (a hash of the notify dir, so daemons with different data dirs keep apart) under `HKCU\Software\Classes`, no elevation, with the command `"<dataDir>\notify\awm-open.exe" "%1"`, overwriting any earlier registration. If registering fails, that is logged once and toasts open the `file:` URI as before, without marking anything read.
    - `awm-open.exe` is a small windowless .NET Framework program. The daemon compiles it on this machine from `awm-open.cs` (PowerShell `Add-Type -OutputType WindowsApplication`, a few seconds) when the program is missing or its source changed. It can't be a script run by a Windows program: a toast click launches its URI through WinRT `Launcher.LaunchUriAsync`, which refuses a scheme whose handler is a program in System32 (`wscript.exe`, even `notepad.exe`) but runs one elsewhere (`node.exe`, our program). The shell (`Start-Process`, `start`) runs both, so only a real click, or `LaunchUriAsync`, shows the difference (measured 2026-12-13; the first version used `wscript` and clicks did nothing).
    - The toast launches `awm-<hash>:<file stem>`. Any program or web page can launch that URI too, so the program accepts only a bare file stem (`[A-Za-z0-9_-]`), and only if `<stem>.txt` exists in its dir does it open the file and then leave an empty mark `notify/read/<stem>`. It runs nothing else and writes nowhere else.
    - The daemon takes the marks every tick (`applyToastReads`): each queued message to `human` with a mark is set `done` (event `read-from-toast`), and every mark is deleted. `awm inbox` and `awm status` take them first too, so a click while the daemon is down still counts.
    - The summary toast below opens the folder and marks nothing read.
  - The PowerShell script is a fixed constant (`-EncodedCommand`). The title, body, click URI and button label reach it only through the `AWM_NOTIFY_TITLE` / `AWM_NOTIFY_BODY` / `AWM_NOTIFY_LAUNCH` / `AWM_NOTIFY_ACTION` environment variables and are XML-escaped inside the script, so message text is never part of a command line or of code.
  - Before that, one sanitizer (`toastFields`, behind both `toastText` and the summary toast's `summaryToastText`) removes the characters XML 1.0 does not allow (C0 controls other than tab, LF and CR; lone UTF-16 surrogates; U+FFFE, U+FFFF), then cuts the body. Emoji (valid surrogate pairs) are kept.
  - Burst limit: at most 2 toast processes run at once. A notification arriving while both are running starts no process and is held as pending (count and distinct senders). When a slot frees, a single pending notification is shown as usual; two or more become one summary toast (`AI Worker Manager - N more messages`, body `from coder, reviewer`; clicking it opens the `notify` folder, which still has every message's file), and pending is cleared.
  - A slot is freed exactly once: when the process closes or errors, when spawn throws, or after our own 30 s timer, which tries to kill the process and frees the slot even if the kill fails or the process ignores it.
  - Fire-and-forget: the scheduler never waits for it, and a failure (spawn error, non-zero exit, timeout) is logged as one line and otherwise ignored.
- The human starts work by sending a message to a worker, for example `awm send --to planner "..."`.
- **Answers left in the final text.** A worker sometimes answers a quick question in its turn's final text instead of with `send_message`, and that text reaches no one (seen 2026-12-07: a Sonnet planner answered "where is your todo list?" that way). The prompt says so (§9), and as a safety net (`Manager.checkHumanReply`): when a successful turn handled mail from `human` or `<peer>/human` and the worker sent no message at all since the batch was claimed, the manager sends the turn's final text (`result`) to `human` from that worker, `reply_to` the last human message of the batch, prefixed with a note that it was forwarded, and logs `auto-reply`. With no final text it only logs `no-reply`. A turn that sent anything (passed the work on, answered someone) is left alone, and mail only from workers is never forwarded: a worker often rightly ends a turn without answering them (a "job finished" wake-up).
- Messages from the human are delivered like any others, with `from = human`.

### Scheduled messages

`awm send --at <time>` or `--in <delay>` sends a message later, for example a nightly "start the release checks" or a reminder to look at CI in an hour (`src/schedule.ts`). `--at` takes a local time: `14:00` is the next 14:00 (today, or tomorrow once it has passed), `tomorrow 9:00`, or a day and time (`2026-12-24 09:00`); a day without a time is refused, as midnight is rarely meant, and so is a time in the past. `--in` takes a delay (`90s`, `30m`, `1.5h`, `2d`, `1h30m`).

- **Checked now, sent later.** `sendMessage` checks the recipient, `reply_to` and the hop budget (§10) when the message is written, and stores it with `status = scheduled` and `due`. It is not in any inbox yet: the scheduler, `awm inbox`, the human's notifications and `teamDone()` do not see it.
- **Release.** At the start of every tick the daemon turns each scheduled message with `due <= now` into a `queued` one (`outbound` for `<peer>/<worker>`), sets `time` to now, and logs `scheduled-due` (`releaseScheduled`). From there it is ordinary mail: a pool message is assigned to a member, a closed worker is opened, a message to `human` is printed and notified. So a message is sent up to one tick late, and later if deliveries are paused (budget, outage). The worker sees `time` = when it was sent, not when it was written.
- **No daemon at that time.** Only the daemon releases messages. One whose time passes while no daemon runs is sent at the daemon's next start.
- **`awm scheduled`** lists the messages not sent yet, soonest first; `awm scheduled cancel <id...>` sets them `cancelled` (they stay in `awm log`). `awm status` shows how many there are and the next one.
- **Shutdown mode** (§15.5) does not power off while a message is still scheduled for a worker, a pool or a peer: that work was asked for, and the computer being off would delay it to the next boot. A scheduled reminder for `human` does not hold it.
- Workers can schedule with `awm send --at` from their shell if their `allowedTools` let them run `awm`; the `send_message` tool has no time option.

### Talking to a worker directly (attach/detach)

SDK sessions are stored in the same place as the CLI's sessions (`<config dir>/projects/<encoded-cwd>/<session-id>.jsonl`). So the human can open a worker's session in an interactive terminal:

```
awm attach planner             # manager: wait for the turn to end, close the session,
                               #          state = ATTACHED (holds a slot), print session_id
claude --resume <session_id>   # human chats with the worker in the CLI
awm detach planner             # manager: state = CLOSED; queued messages are delivered
                               #          on the normal schedule (resumes the same session)
```

- **Only one process may use a session at a time.** The docs warn that two processes resuming the same session write into one transcript, and messages can go missing. The SDK has no lock, so the `ATTACHED` state is that lock. The manager must not resume an attached worker.
- If `attach` is run while the worker is `BUSY`, it waits for the turn to end. `awm attach --interrupt` interrupts the turn first.
- To look at a worker without taking it over, use `claude --resume <session_id> --fork-session`. This creates a separate copy, so the worker's session is unaffected.
- If workers use their own `CLAUDE_CONFIG_DIR` (§16), the human must set the same `CLAUDE_CONFIG_DIR` before `claude --resume`. `awm attach` prints the full command for this.
- Optional: `awm detach` asks the human for a one-line summary of what was done and delivers it to the worker as a `system` message, so the worker's notes stay current.

### Adopting an existing session

`awm adopt <worker> <session-id> [--force]` makes a session the human started in the CLI the worker's session, so the worker keeps that conversation (`src/adopt.ts`). It is attach in reverse: the next delivery resumes the session under the manager.

- **The daemon must be stopped** and the worker `CLOSED`, so no process is using the worker's session. The human must also close any Claude Code window that still has the adopted session open (§11: one process per session).
- **The transcript must be in the worker's workdir's project folder** (`projects/<workdir with every non-alphanumeric character replaced by "->`). A session can only be resumed from the directory it was started in, so `adopt` refuses a session from another directory instead of failing at open. For workdir paths longer than 200 characters Claude Code shortens the folder name with a hash; `adopt` then skips this check.
- **Cost base.** The session's earlier spend must not count as awm spend. Claude Code appends a `cost-state` record (`totalCostUSD`) to the transcript and continues the total from it on resume (§14). `adopt` reads the last such record, reading backwards from the end in 1 MB chunks (transcripts can be hundreds of MB), and stores it in `workers.session_cost`. Without one, the base is unknown and the first turn counts the whole earlier spend.
- `last_api_time` is set to the transcript's mtime, so cache warmth is judged as for any closed worker; `context_tokens` is cleared and measured at the first delivery, which compacts first if the session is over T1/T2 (§7).
- Refused: a session id that is not a UUID, a missing transcript, a session another worker already has, and replacing the worker's own different session without `--force`.

### Resetting a worker's session

`awm reset <worker>` drops the worker's session, for example after the worker read a secret into its context. Its next session starts fresh, pointed at its notes file (§9).

- With the daemon running, it sets `workers.request = reset`. The daemon closes an idle worker at once. A busy worker finishes its turn first, and gets no new mail while the request is pending. The daemon then clears `session_id`, `context_tokens` and `prompt_hash` (event `reset`).
- Without a daemon, the CLI clears them itself.
- Both paths clear them in one statement that also checks the worker is `CLOSED` with no other request, so a daemon cannot open the worker in between (`Store.dropSession`).
- Refused while the worker is `ATTACHED` or another request is pending. `awm attach` is refused while a reset is pending.
- The old transcript stays under `<config dir>/projects/`. If its content must go, delete that file too.

## 12. Workspace and permissions

- Each worker gets its own git worktree, or a clearly owned set of directories, so two workers don't edit the same files at once.
- Workers run unattended, so a permission prompt would hang a turn forever.
  - By default each worker runs with `permission_mode = "dontAsk"` and a **pre-approved permission allowlist** (`allowed_tools`) for its role.
  - `disallowed_tools` holds dangerous patterns, which are denied even if allowed (not under `bypassPermissions`, below).
  - In `dontAsk`, anything that would prompt is denied instead of waiting.
  - `BUSY_TIMEOUT` catches anything that still hangs.
- **Workers that may do anything** (`permissionMode: "bypassPermissions"`, top level or per worker; the worker's own value wins; default `dontAsk`). Opt-in, for people who accept the risk: nothing is asked and nothing is denied. Measured in probe t13 (§16.4, test 13): writes outside the `workdir` and under `.claude/` and `.git/` go through.
  - awm ignores the worker's `allowedTools` and `disallowedTools` in this mode (`Manager.options`), so the lists can stay in the config while the mode is switched. The SDK itself would ignore only the first: a `disallowedTools` passed to it still denies (§16.4, test 13), so awm passes an empty list.
  - Set at the top level, the mode also reaches read-only roles; one that must stay limited needs its own `"permissionMode": "dontAsk"`.
  - The system prompt still tells the worker to work only inside its `workdir`. That is an instruction, not a limit.
  - The mode is a process option, like the tool lists (§9): it applies at the next open after a daemon restart, and the session is resumed. It is not part of `prompt_hash`.
  - Claude Code refuses the mode as root on Linux and macOS ("cannot be used with root/sudo privileges"), so the worker's session would fail to open.
- **A read-only role cannot run ad-hoc code.** A reviewer allowed only `npm test` cannot run `node -e` or a script, and allowing any interpreter (`Bash(node:*)`) would let it run anything, including file writes and `git commit`, in the coder's tree. So a reviewer that needs to run code to check something asks the coder for a test that shows it, then runs that test through `npm test` (pilot finding; see the reviewer in `awm.config.example.json`). A reviewer with full `Bash` in its own worktree is future work (§21).
- **Extra MCP servers per worker** (`mcpServers` on a worker entry, JSON: stdio `command`/`args`/`env`, or `type` `http`/`sse` with `url`). They are passed to the SDK next to the in-process `awm` server, whose name is reserved. Giving a worker a server is the opt-in to its tools, so `mcp__<server>` is added to that worker's allowlist; `disallowedTools` can still deny single tools (`mcp__<server>__<tool>`). Other workers get no such server. Example: a QA worker with a browser (`@playwright/mcp`, headless, isolated profile) for manual testing of a web app.
- **Per-worker environment** (`env` on a worker entry). The worker's process gets the daemon's environment (minus Claude Code session variables), then the top-level `env`, then the worker's own `env` over it; a `null` value removes the key, so e.g. one worker can drop the team's `CLAUDE_CODE_SUBAGENT_MODEL` and get Claude Code's default. The SDK's `env` option replaces the process environment rather than merging with it, so a removed key is really unset. `AWM_WORKER` and `AWM_CONFIG` are applied last, and `loadConfig` rejects them in any `env`. Options are rebuilt at every open, so a changed `env` applies at the next open; it is not part of `prompt_hash` (§9), so the session is resumed.
- **The notes file is always writable.** A `PreToolUse` hook (`src/hooks.ts`) returns `permissionDecision: "allow"` for `Read`/`Write`/`Edit` of the worker's own notes file (and, for the worker that keeps it, the todo list, §19), whatever the role's `allowed_tools`. Without it, a read-only role (a reviewer with only `Read`/`Grep`) is denied in `dontAsk` mode and loses its only recovery path (§13). Every other path falls through to the normal rules. Verified by probe t8 (§16.4).

## 13. Failure handling

| Failure | Handling |
|---|---|
| Session fails to open or resume | Retry with backoff (15 s, doubling, at most 10 min). After `MAX_RETRIES` failures in a row, notify human once. The messages stay queued and the retries go on, so no mail is lost; the human fixes the cause (or removes the worker from the config). A missing transcript is handled separately (below). |
| Turn fails for a reason tied to the message (bad request, tool error, interrupted) | Put the messages back in the queue and retry that worker with exponential backoff. After `MAX_RETRIES`, mark them `failed` and notify human. |
| Turn fails account-wide: rate or usage limit, bad credentials, API overloaded, gateway unreachable | See "Account-wide API failures" below. The messages go back in the queue **without** using up an attempt. |
| Turn exceeds `BUSY_TIMEOUT` | Abort the turn, put the messages back in the queue, notify human. |
| Manager restarts | On startup, treat all sessions as `CLOSED` (keep `ATTACHED` as is) and set `in_flight` messages back to `queued`. |
| Session transcript missing (deleted by cleanup, §16) | Start a fresh session seeded from the worker's notes file, store the new `session_id`, and log it. |

### Account-wide API failures

The SDK retries a failed API request by itself first (`CLAUDE_CODE_MAX_RETRIES`, emitting `api_retry` messages). When it gives up, the turn ends with a `result` that has `is_error: true`, `terminal_reason: "api_error"` and the HTTP status in `api_error_status`, preceded by a synthetic assistant message whose `error` names the cause. The session stays open (probe t9, §16.4).

- **Account-wide** means the `error` is `rate_limit`, `overloaded`, `server_error`, `authentication_failed`, `billing_error`, `oauth_org_not_allowed`, `account_on_hold` or `cloud_credential_error`, or else the status is 401, 402, 403, 429 or 5xx. A 529 and a refused connection both arrive as `server_error`; a refused connection has no status. Anything else (for example `invalid_request`, 400) is a per-message failure.
- On an account-wide failure the manager pauses **all** deliveries, for every worker, for `OUTAGE_BASE` (5 min). The human gets one `system` message with the reason.
- When the pause ends, the manager delivers **one** batch at a time as a test. If it fails again, the pause doubles, up to `OUTAGE_MAX` (30 min). The test rotates between workers that have mail, so one message that keeps failing cannot hold up everyone.
- The first turn that succeeds ends the pause, and the human is told.
- Turns that were already running when the pause began do not extend it. Messages never use up attempts during an outage, so nothing is marked `failed` however long it lasts.
- A `rate_limit_event` with status `rejected` and `resetsAt` (sent only for claude.ai sign-ins, not with an API key) sets the end of the pause to that time instead. Not measured: our setup uses an API key.
- `awm status` shows the outage and the next try.

Because of this, a message may be delivered **at least once**. Workers should treat a repeated message id as already handled.

## 14. Observability

- An append-only event log: state changes, deliveries, compactions, closes, failures.
- `awm status`: each worker's state (with `(compacting)` while the SDK reports it is compacting, e.g. `BUSY (compacting)` during an auto-compaction mid-turn; the manager's own `/compact` shows as `COMPACTING`), inbox size, context tokens, idle time, whether its cache is warm, and today's spend; pool messages waiting for a free member. Per peer machine (§17): the last successful round (or contact, for a passive peer), the messages waiting for it, and the failure count and last error.
  - In a color terminal, the context size is colored against the threshold that applies now (T2 while the cache is warm, else T1): green, yellow within 10% below it, red at or over it (the next delivery compacts first). States, non-zero inboxes, the budget and warnings are colored too. Piped output or `NO_COLOR` gives plain text.
- `awm log <worker|pool|thread>`: message history.
- `awm cost [-d days]`: spend per day and worker, split into what it paid for (see Cost): CACHED INPUT (cache reads), NEW INPUT (cache writes and uncached input), OUTPUT, KEEP-WARM (§20) and OTHER, then COST, and with keep-warm a SAVED column (§20). Each token column shows the turns' tokens and their price; a total line adds the columns up, a keep-warm line nets SAVED against the refreshes, and a legend explains them.
- `awm context [worker|pool...] [--since <when>] [--until <when>] [--summary]`: the context size at the end of each turn, per worker, over a period (default the last 24 hours), from `usage.context_tokens` (see Cost). Each turn shows when it began and ended and how long it ran, its kind (an `auto-compact` turn adds the size just before and after the compaction, e.g. `auto-compact 467K→45K`: the turn went on after it, so its end size can be far above the post size), size, change since the previous turn (`new` when the session changed), cost and a bar; each worker gets a line with its last, average and peak size and its compactions. `--summary` prints only those lines, as a table.
  - Colors: sizes green under T1, yellow from T1 (the next delivery compacts if the cache is cold), red from T2 (it compacts anyway); the bar is split into the same bands, with ┆ marking T1 and T2. A change is cyan when the context shrank, yellow from half `turnHeadroom` and red from all of it (one such turn near T2 could reach auto-compaction). Kinds: `compact` magenta, `auto-compact` red, `self` cyan.

### Cost

- Every `result` (including `/compact` turns and failed turns) adds one row to the `usage` table: time (the result), start time (the turn's `system/init`; else the result's `duration_ms` before it), worker, session id, cost in USD, the turn's token usage, its kind (`turn`, `self` for a turn the worker started by itself, `compact` for the manager's `/compact`, `auto-compact` for a turn during which the SDK compacted by itself) and the context size at its end (`getContextUsage()` right after the result, written a moment after the row; rows from before this column have none; the same goes for the start time). An `auto-compact` row also has `compact_pre`/`compact_post`: the `pre_tokens`/`post_tokens` of the turn's (last) `compact_boundary`.
- `total_cost_usd` in a result is a **running total for the session**, and a resumed session continues from the total saved in its transcript. So the cost of a turn is the increase since the previous result. The manager keeps the last total per worker (`workers.session_cost`) and uses it as the base when it resumes that session. A total lower than the base (a fresh session) counts in full.
- Claude Code writes the `cost-state` record as its process exits, and `close()` kills the process, so the record can miss the session's last turns (seen once: a $1.99 turn not saved). The resumed total then starts below `workers.session_cost`, and the next turn would look like a reset and count the session's whole total ($820 for a $1.62 turn). So on resume the manager reads the transcript's last `cost-state` (`resumeCostBase`) and, when it is lower than `workers.session_cost`, uses it as the base (event `cost-base`). A higher one is spend in an attached session and keeps the old base (next bullet).
- An adopted session (§11) starts from the total in its transcript's last `cost-state` record, so its earlier spend is not counted.
- Spend in an attached session (§11) is part of the transcript's total, so it is counted with the worker's next turn under the manager. The daily total is right; that one turn looks expensive. Measured: two interactive turns ($0.36, mostly re-caching a cold 66K context) appeared in the next manager turn's $0.41.
- The SDK computes the cost from its own price table, so it is an estimate, not a bill.
- The result's `usage` (the row's tokens) covers the **main loop only**: Task subagents, sidechains and helper calls on other models are in `total_cost_usd` but not in those tokens (sdk.d.ts; `modelUsage` has them per model). `awm cost` therefore prices the row's tokens itself, at list prices (`PRICES`, src/keepwarm.ts) for the worker's model as configured now, and shows what is left of COST as OTHER. Measured on a team whose subagents run on Sonnet: a worker that delegates little had OTHER about 6% of its turns' cost, a reviewer that delegates a lot about half. A worker whose model has no list price (an alias, Haiku 5.5, a worker no longer in the config) is not split. Changing a worker's model reprices its history.
- **Daily budget** (`dailyBudgetUsd`, optional): when today's spend (local day, all workers) reaches it, the scheduler starts no new deliveries and opens no sessions until midnight. Turns already running finish, and a background shell can still wake an open session. The human gets one `system` message per day. To continue the same day, raise the limit and restart the daemon.

## 15. Agent SDK mapping

Build on the **Claude Agent SDK** (Claude Code as a library) instead of driving the interactive CLI.
Language: **TypeScript** (recommended; see §15.3).

### 15.1 Manager action → SDK call

| Manager action | TypeScript | Python |
|---|---|---|
| Open or resume a worker | `query({ prompt: inputStream, options: { resume: sessionId, ... } })` (streaming-input mode) | `ClaudeSDKClient(options=ClaudeAgentOptions(resume=...))`, then `connect()` |
| Deliver a batch | push an `SDKUserMessage` into the input stream | `await client.query(text)` |
| Detect start of a turn | each turn begins with a `system`/`init` message (observed); `session_state_changed` exists in the types but was never emitted in our tests | same stream messages |
| Detect end of turn | message with `type === "result"` (check `subtype`) | `ResultMessage` from `receive_response()` |
| Detect a turn the worker started by itself | an `init` message while the worker is `IDLE` and has nothing in flight | same stream messages |
| Get the `session_id` to store | result message `session_id` | `ResultMessage.session_id` |
| Context tokens (for `T1`/`T2`) | `query.getContextUsage()` | `await client.get_context_usage()` |
| `last_api_time` | timestamp of the last assistant message with `parent_tool_use_id === null` | same |
| Compact | send `"/compact"` as a prompt | same |
| Notice auto-compaction | `compact_boundary` system message, `PreCompact`/`PostCompact` hooks | `compact_boundary`, `PreCompact` |
| Abort a stuck turn | `query.interrupt()`, then drain to the result | `await client.interrupt()` |
| Close | `query.close()` | `await client.disconnect()` |
| Detect running background shells | latest `background_tasks_changed` payload (the full set of live tasks) | same stream messages |
| Stop a background shell | `query.stopTask(taskId)` | `stop_task(task_id)` |
| `send_message` tool | `tool()` + `createSdkMcpServer` (one per worker) | `@tool` + `create_sdk_mcp_server` |
| Per-worker directory | `cwd` option | `cwd` option |

Notes:

- `continue` (most recent session in the cwd) must **not** be used, because several workers may share a directory. Always resume by id.
- After `interrupt()`, read messages until the result arrives before sending the next prompt.
- Token usage in a resumed session includes earlier spend. Use `getContextUsage()` for the context size, not summed usage.

### 15.2 Manager CLI

`awm start`, `awm supervise`, `awm stop`, `awm send` (`--at`/`--in` and `awm scheduled`, §11), `awm job`/`awm jobs` (§8), `awm self-compact` (§7), `awm status`, `awm cost`, `awm context`, `awm inbox`, `awm log`, `awm events`, `awm watch`, `awm attach`, `awm detach`, `awm adopt`, `awm reset` (§11), `awm compact` (§7), `awm shutdown-mode` (§15.5), `awm sync`/`awm relay` (§17), `awm goal` (§18).

`awm send` with no `--to` in a terminal shows the workers, pools and the workers peers have listed, and the human picks one with the arrow keys (`src/compose.ts`). With no text, it creates an empty Markdown draft (`<tmp>/awm-send-<time>.md`) and opens it in `$VISUAL`, else `$EDITOR`, else Notepad on Windows and vim elsewhere. When the editor exits, the file's text, trimmed, is the message. An empty draft or a non-zero exit (vim's `:cq`) sends nothing. If `sendMessage` refuses the message, the draft is kept and its path printed, so the text is not lost.

`awm watch [<worker|pool>...] [-f]` (`src/watch.ts`) shows what workers are doing, step by step: mail received, tool calls, assistant text, errors, compactions. The daemon does not report this; Claude Code appends every step to the session transcript as the turn runs, so `watch` reads the transcript of each worker's `session_id` (from the DB). It only reads files, so it works mid-turn, while a worker is attached, and with no daemon. The history comes from the end of the file, read backwards in growing chunks (transcripts can be hundreds of MB); `-f` then polls for appended lines, reading only complete ones, and moves to the new transcript when the worker's `session_id` changes. Subagents write their own files (`<session>/subagents/`), which are not read: only the `Agent` call shows.

`awm help` (`src/help.ts`) lists the commands, the environment variables and the config keys with their defaults; it works without a config. `awm help <command>` (or `awm <command> --help`) shows a command's options and defaults, `awm help config` every config key with its default and the value in the current config.

### 15.3 Why TypeScript

- Note: `backgroundTasks()` does **not** list running shells. It moves foreground tasks into the background, the same as pressing Ctrl+B. Running shells are detected through `background_tasks_changed` (§8).
- TypeScript has more lifecycle hooks: `SessionStart`, `SessionEnd`, `PostCompact`, `StopFailure`, `PermissionDenied`, `TaskCreated`/`TaskCompleted`.
- New SDK options tend to appear in TypeScript first (for example `persistSession`, custom system prompt objects).
- `node:sqlite` is built into recent Node versions, so storage needs no extra dependency.
- Python would also work. It has a cleaner long-lived client (`ClaudeSDKClient`), but resuming with that client is not shown in the docs.

### 15.4 Running unattended

- `awm supervise` (`src/supervise.ts`) runs `awm start` as a child process and appends its output, without ANSI codes, to `<dataDir>/logs/awm.log`. The log rotates at 10 MB, and 5 old files are kept.
- When the daemon exits with a non-zero code (a crash, or the process was killed), the supervisor restarts it after 10 s. The delay doubles for each crash in a row, up to 5 min; a run of 10 min or more resets it.
- Before a restart it waits for the dead daemon's heartbeat to go stale (`awm start` refuses while it is fresh). If the heartbeat stays fresh for 15 s, another daemon is running, and the supervisor exits.
- Exit code 0 (after `awm stop`, or Ctrl+C) ends supervision. If a daemon is already running when the supervisor starts, it exits without starting one.
- `scripts/autostart.ps1 install|uninstall|status` registers a Task Scheduler task that runs `awm supervise` in a hidden PowerShell window at the human's logon:
  - interactive and not elevated, because toasts need the human's session;
  - no execution time limit (the default is 72 h);
  - runs on battery;
  - one instance at a time.
  `install -DryRun` prints the task without registering it. `uninstall` runs `awm stop` first.
- Stop the daemon with `awm stop`, not by ending the task. Ending the task kills only the PowerShell window, and the node processes keep running. Logging off kills the daemon and its sessions; on the next logon, startup recovery (§13) resets the workers and requeues in-flight messages.
- On Linux, `scripts/autostart.sh enable|disable|status` installs a systemd user service (`~/.config/systemd/user/<name>.service`) that runs `awm supervise`:
  - `enable` turns on lingering (`loginctl enable-linger`) unless given `--no-linger`, so the service starts at boot and survives logout and the end of SSH sessions;
  - `PATH` and the absolute `node` path are captured at `enable` time, because a user service gets only a minimal environment, and workers' Bash needs the human's tools;
  - `ExecStop` runs `awm stop` and waits for the supervisor (`$MAINPID`) to exit, with `TimeoutStopSec=120`. A plain SIGTERM goes to the whole cgroup, so it would also kill the workers' `claude` processes mid-turn. On SIGTERM `supervise` only stops restarting; it does not stop the daemon;
  - `Restart=on-failure` covers the supervisor itself crashing. After `awm stop` it exits 0, so systemd does not restart it;
  - `OOMPolicy=continue`: the workers' tools (a Playwright browser, a test run) run in the service's cgroup. With the default policy (`stop`), the kernel OOM killer killing one of them makes systemd stop the whole unit with SIGTERM. The daemon then exits 0, as after `awm stop`, so neither the supervisor nor systemd restarts it. The same happens to a daemon started by hand in a terminal or tmux, whose scope systemd also stops;
  - the daemon's output is already in `awm.log`, so stdout goes to `/dev/null`, and stderr goes to the journal.
  `enable --dry-run` prints the unit without writing it. `disable` stops the daemon gracefully and leaves lingering as it was.

### 15.5 Shutdown mode

`awm shutdown-mode on|off` (no argument prints the current setting) turns the computer off when the team has finished: for example, start a long job in the evening and let the machine power off when it is done. The CLI sets or clears `meta.shutdown_mode`, so the daemon picks it up on its next tick. `awm status` shows it while it is on.

- **Done** means: every configured worker is `CLOSED` with no attach/detach request, no session is open, no queued message is addressed to a worker or a pool, no message waits for a reachable peer machine this one connects to (§17), and no job started with `awm job` runs (§8). Mail for `human` does not count; it stays in `awm inbox`. So an `ATTACHED` worker, mail held back by the daily budget or an API outage, or mail waiting for a worker's open backoff all keep the computer on. Open todo items the keeper will still be reminded of count as work too (§19). A message still scheduled for a worker, a pool or a peer (§11) holds off the power-off once the mode is armed, without arming it by itself.
- **Armed first.** The daemon powers off only when the team becomes done after it saw the team not done while the mode was on (`Manager.shutdownArmed`, in memory). Turning the mode on while everything is already closed, and a daemon start (startup marks every worker `CLOSED`), therefore never power off by themselves; the next work that finishes does.
- Workers close on the normal schedule (idle past the cache lifetime, §8; a worker over `T1` is compacted and closed slightly earlier, §7), so the power-off comes about `cacheTtlSec` after the last turn.
- **Kept-warm workers are compacted first.** With keep-warm (§20), a worker over `T1` closes uncompacted and is compacted only when its refreshes stop (§7). The power-off would come first (seen on heron, 2026-12-11: qa at 265K and reviewer at 292K, in mid-refresh, were left to be compacted cold the next day). So when the team is done, before powering off, each closed worker at or over `T1` whose cache keep-warm still holds is opened and compacted on that cache, then closed (`Manager.compactBeforeShutdown`, through `compactClosed`: free slots, else one session beyond `M`). This includes a worker that waits for the human: no answer comes once the computer is off. Its open session makes the team busy again, so the computer goes off when it has closed; one left over for lack of a slot is tried at that point. Not during a daily-budget or outage pause.
- **One-shot.** When it fires, the daemon clears the mode, logs a `shutdown-computer` event, runs the shutdown script if one is configured, and then runs `shutdown.exe /s /t 60`. On Linux it runs `shutdown -h +1` directly as root. Otherwise it tries `sudo -n /usr/sbin/shutdown -h +1` first, which works when a sudoers rule allows exactly that (`ntt ALL=(root) NOPASSWD: /usr/sbin/shutdown -h +1, /usr/sbin/shutdown -c`; `-n` fails at once instead of prompting). If sudo refuses, it runs plain `shutdown -h +1`, which logind allows for a user logged in at the machine but not over SSH or from a service. The human gets a `system` message (and a toast on Windows) saying how to cancel: `shutdown /a` (Linux: `sudo shutdown -c`, or `shutdown -c` as root). If the command fails (every attempt, on Linux), the daemon logs `shutdown-failed` and tells the human, with each attempt's error and, when sudo was tried, the sudoers rule to add; the mode stays off.
- **Shutdown script** (`shutdownScript`, optional; `src/power.ts` `runScript`): a command line run through the shell (`cmd.exe` on Windows, `/bin/sh` elsewhere) from the config file's directory, with the daemon's environment plus `AWM_CONFIG`, so it can call `awm` (for example `awm send --to human ...`). Use it for a backup, a `git push`, or a final report.
  - After `shutdownScriptTimeoutSec` (default 30) the script and every process it started are killed (`taskkill /t /f`; elsewhere the script's process group).
  - A failed or timed-out script does not stop the shutdown: the daemon logs `shutdown-script-failed` with the exit code and the last lines of output, and the human's shutdown message says it failed. Success is logged as `shutdown-script-done`.
  - If `awm stop` stops the daemon while the script runs, the shutdown command is not run.
- **No new turns while powering off.** From the moment it fires until 90 s after the shutdown command started (the 60 s countdown plus 30 s), no delivery starts and no worker opens. Mail that arrives meanwhile stays queued, so the script's last view of the team is final. The script runs outside the scheduler tick, so the heartbeat keeps going and the CLI still sees the daemon. `awm status` shows the step (`meta.power_off`: script, command, or the countdown with its power-off time). If the daemon is still running after the 90 s, the human cancelled the countdown: it logs `shutdown-cancelled` and the team works as before.
- Clearing the mode keeps a later reboot or the next day's work from powering off unexpectedly while the human is at the machine.

## 16. Worker configuration

### 16.1 Do not inherit the human's user settings

The SDK loads `~/.claude/settings.json` by default (`settingSources` defaults to `["user", "project", "local"]`). The human's interactive settings contain things that are wrong for workers:

| User setting | Problem for workers |
|---|---|
| `hooks.Stop` (beep, task-watcher exe) | Runs at the end of every turn of every worker. Noisy, and the external task watcher was presumably written for one interactive session. |
| `permissions.defaultMode: "auto"` | If `permission_mode` is ever left unset, workers run in auto mode, using an `autoMode.environment` written for a different repo. |
| `modelSettings.<model>.autoCompactWindow: "auto"` | Opus 5.5 auto-compacts at 967K (measured), far later than our `T1`/`T2`. Workers need an explicit value (§3). |
| `Notification` hooks (`idle_prompt`, `permission_prompt`) | Don't fire in SDK sessions under `dontAsk`. Harmless; the manager does this job. |
| UI keys (`tui`, `theme`, `voice`, …) | Interactive only. Harmless. |

There is no way to load only some keys from a source. So workers use:

- `settingSources: ["project"]`, so the worker repo's `CLAUDE.md` and project settings still load, and
- everything else they need passed explicitly:

```ts
const workerSettings = {
  apiKeyHelper: "type C:\\Users\\<user>\\.config\\<gateway>\\token",  // same helper as the human's
  modelSettings: {
    "claude-opus-5-5": { effortLevel: "high", autoCompactWindow: 500_000 },  // compacts at 467K = T2 + 74K headroom
  },
};

const options = {
  cwd: worker.workdir,
  resume: worker.sessionId ?? undefined,
  model: "claude-opus-5-5",
  settingSources: ["project"],
  settings: workerSettings,
  env: {
    ...process.env,
    ANTHROPIC_BASE_URL: "<gateway url>",           // same gateway as the human's settings
    ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "",
    // CLAUDE_CONFIG_DIR: "<workers config dir>",  // optional, see 16.3
  },
  permissionMode: "dontAsk",                       // or "bypassPermissions" + allowDangerouslySkipPermissions, §12
  allowedTools: [...worker.allowedTools, `mcp__awm__send_message`, ...serverNames.map((s) => `mcp__${s}`)],
  disallowedTools: [...worker.disallowedTools],
  mcpServers: { ...worker.mcpServers, awm: makeAwmServer(worker.name) },   // §12
  systemPrompt: { type: "preset", preset: "claude_code", append: worker.rolePrompt },
  hooks: managerHooks,   // manager's own hooks, registered in code
};
```

Precedence: the `settings` option overrides user, project and local settings for single values. Only managed policy settings rank higher.

### 16.2 Effort

- Top-level `effortLevel` is ignored for Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2 and newer.
- Set effort per model under `modelSettings.<model>.effortLevel`.
- Opus 5.5 defaults to `medium` if nothing is set.

### 16.3 Transcript retention

- `cleanupPeriodDays` deletes session transcripts older than the configured age. The default is 30 days.
  - Measured (§16.4): age is counted from the **last write** (mtime), not from creation.
  - SDK sessions run the cleanup sweep at startup too.
  - So a worker whose transcript has not been written for longer than the setting loses that transcript.
- Worker sessions live in the same `projects/` folder as the human's interactive sessions. Any Claude Code process sweeps that folder with its **own** settings, so worker transcripts can be deleted by the human's interactive CLI even if the workers are configured otherwise.
- A deleted transcript cannot be resumed. Options:
  1. Raise `cleanupPeriodDays` in the human's user settings (for example 365). Simplest.
  2. Give workers their own `CLAUDE_CONFIG_DIR` through `env`. This isolates them, but the human must set the same variable to `claude --resume` a worker, so `awm attach` prints the command.
- Either way, §13 covers a missing transcript: start a fresh session from the notes file.

### 16.4 Test results

Tested on 2026-12-05 with `probe/sdk-probe.ts` (Agent SDK 0.3.337, Claude Code 2.1.337, Windows 10, `claude-opus-5-5`). Every test ran in an isolated `CLAUDE_CONFIG_DIR` with `settingSources: []`. Raw results are in `.probe/result-*.json`.

| # | Question | Result |
|---|---|---|
| 1 | Do `apiKeyHelper` and `modelSettings.<model>.autoCompactWindow` passed via the `settings` option take effect? | **Yes.** `init.apiKeySource = "apiKeyHelper"`, the turn succeeded through the gateway, and `getContextUsage()` reports `autocompactSource: "settings"`. Auth works with the human's user settings not loaded at all. |
| 2 | Where does auto-compaction trigger? | **At `window − 33K`.** `500000` → `autoCompactThreshold = 467000`. `"auto"` → 967000 on Opus 5.5. The idle session's context is about 16.6K tokens (system prompt and tools). |
| 3 | Cleanup age basis, and does the SDK run the sweep? | **Last write (mtime).** With `cleanupPeriodDays: 1`, transcripts with an old mtime were deleted whatever their creation time, and those with a recent mtime were kept. The sweep ran during an SDK session. |
| 4 | Does an idle session wake up when a background shell finishes? | **Yes.** About 14 s after the turn ended, `task_notification(completed)` arrived, then a new `init` and an unprompted assistant turn with a `result`. |
| 5 | Background shells on `close()` | **They survive** (Windows). The heartbeat file kept growing after `close()`. The process is orphaned and its result is lost. |
| 6 | Python `resume` with `ClaudeSDKClient` | N/A: we chose TypeScript. |
| 7 | SDK session → `claude -p --resume <id>` → SDK `resume` again | **Works, and the session id stays the same.** The final SDK turn recalled facts from both the SDK turn and the CLI turn, and all of them are in one transcript file. Interactive `claude --resume` was then checked by hand through `awm attach`/`detach`: the human's turns went into the same transcript file under the same session id, and the manager's next turn recalled a code word given in the interactive session. |
| 8 | Can a `PreToolUse` hook let a `dontAsk` worker with no `Read`/`Write`/`Edit` allowed write and edit one specific file? | **Yes.** `permissionDecision: "allow"` for the notes path let `Write` and `Edit` succeed; a `Write` to another path in the same turn was still denied. |
| 9 | What does a turn look like when the API refuses every request? (A local fake API answered 429, 529, 401, or nothing was listening; no real API calls.) | After the SDK's own retries (`api_retry` messages, `CLAUDE_CODE_MAX_RETRIES=2` in the test): a synthetic assistant message with `error` = `rate_limit` (429), `authentication_failed` (401), `server_error` (529, and also connection refused), then a `result` with subtype `success`, `is_error: true`, `terminal_reason: "api_error"`, `api_error_status` = the HTTP status (`null` when the connection was refused), `total_cost_usd: 0`. The session stays open. No `rate_limit_event` was sent (API key). |
| 10 | How does `/goal` behave in an SDK session? (probe t10, 2026-12-08) | `/goal <condition>` as the whole prompt sets the goal (a synthetic assistant message "Goal set: …") and starts working toward it in the **same turn**. Each evaluator check that fails shows up mid-turn as a synthetic user message "Stop hook feedback: [condition]: reason", and the worker goes on: 3 checks were still **one `init` and one `result`**. No `active_goal` message was emitted. The state is recorded only in the transcript, as `goal_status` attachments (set: `met:false, sentinel:true`; check: `met`, `reason`, and once met `iterations`; clear: `met:true, sentinel:true`). After close and resume, `/goal` showed the goal still active; `/goal` and `/goal clear` ran with no API call (`num_turns: 0`, cost 0). §18. |
| 11 | Can a hook or an allow rule let a `dontAsk` worker write under `.claude/`? (seen on the heron team, 2026-12-08, Claude Code 2.1.337) | **No.** The todo keeper's `Edit` of `<repo>/.claude/todo/<x>/TODO.md` was refused ("Permission to use Edit has been denied because Claude Code is running in don't ask mode") despite the §12 hook and explicit `Edit(//<path>/**)` allow rules. Claude Code's file-edit safety check treats writes in `.git`, `.vscode`, `.idea`, `.claude`, `.husky`, `.cargo`, `.devcontainer`, `.yarn`, `.mvn` and `.claude-science` as sensitive and asks a person, and no rule or hook overrides it; `.claude/commands`, `.claude/agents` and `.claude/skills` are exempt. So `loadConfig` rejects a todo list or notes file in one of them (`protectedDir`, `src/hooks.ts`). |
| 12 | Can the manager keep a session's prompt cache warm by replaying its last request? (probe t11, 2026-12-10, real calls through a recording localhost proxy set as `ANTHROPIC_BASE_URL`) | **Yes.** See §20. Claude Code kept the per-worker path prefix (`http://127.0.0.1:<port>/w/probe` → `/w/probe/v1/messages?beta=true`). Every request carries `x-claude-code-session-id`. Main-thread requests have the tools and the appended system prompt; the helper request of each turn has neither. The last main request, re-sent as is with `stream` removed and `max_tokens: 0` (its `context_management`, `thinking: adaptive` and `output_config` included), returned 200 with `content: []`, `stop_reason: "max_tokens"`, a cache read of the whole prefix (19,085 tokens), no cache write and no output. Replays at 2 s, 242 s and 512 s after the turn all read the whole prefix, so a replay restarts the 5-minute TTL. A session resumed after the replays, both at once and at 335 s (when Claude Code itself takes the cache for cold), sent the same prefix and read all of it (cache write 15 tokens). Claude Code's tool-result clearing (`[KEEP-RECENT MC]`) runs when the API rejects a request for its context size, not when the cache is cold. |
| 13 | What may a `bypassPermissions` worker do? (probe t13, 2026-12-25: a `dontAsk` session whose `Write` was denied, resumed with `permissionMode: "bypassPermissions"` and `allowDangerouslySkipPermissions: true`, `allowedTools: ["Glob"]`, `disallowedTools: ["Bash(touch:*)"]`) | **Anything not in `disallowedTools`.** The resumed session kept its id and ran in the new mode. `Write` worked inside the `cwd`, outside it, and in `.claude/todo/` and `.git/` (which test 11 found closed to `dontAsk`), though `allowedTools` did not list it. `touch` was still denied. The session had no `AskUserQuestion` tool, and no step waited for a person. |

Later measurement (2026-12-07, Claude Code 2.1.337, `claude -p` with Haiku):
- A session started with `--append-system-prompt "The codeword is ALPHA."` and resumed with `--append-system-prompt "The codeword is BETA."` still answered ALPHA.
- A worker whose `instructions` had been changed in the config reported its old ones after resume.
- `sdk.d.ts` (0.3.337) documents this as `systemPrompt.snapshot`: on by default, and the recorded prompt is kept until compaction. Recording "is rolling out", and where it is off (Bedrock, Vertex, Foundry) each launch renders the prompt again. §9 handles both cases.

Two claims from the docs research were corrected by these tests:
- `"auto"` compacts at 967K on Opus 5.5, not about 400K.
- `backgroundTasks()` does not list running shells (§15.3).

## 17. Peer machines

Teams on several computers, each run by its own `awm` daemon with its own database, can message each other's workers. Only the workers a config lists cross machines (for example the planners); the others stay local. The machines are linked in pairs, and each pair is configured on both sides.

### Links

- The link is SSH, started by **one side** only: the one that can reach the other (for example a Windows PC with no sshd connects to a Linux desktop). It has the peer's `ssh` destination in its config. The other side has `"passive": true` and does nothing on its own; it is reached when the connecting side runs a round.
  - Rejected: a shared SQLite database over the network, an HTTP listener in awm (a firewall rule and its own auth), and `ssh ... awm send --from human` (the far team would take it as the human's approval).
- A machine can have several peers, each connecting or passive. `machine` (top level) is this computer's name on the others: the connecting side tells the far side who it is with it (`--peer <machine>`, per peer `as` to override). Peers are not routed through each other: two machines talk only when they are linked directly.
- **Any machine may be off at any time.** Each link has its own state and its own round, run outside the scheduler tick, so a machine that is off, asleep or hanging in an ssh connect holds up only the mail addressed to it. The links between the other machines go on as usual. Since nothing is relayed through a third machine, no machine is a hub whose shutdown cuts the others off. So link directly every pair of machines that must keep talking while another is off. For example, two Linux desktops link to each other (one connects to the other's sshd), not only to the PC.

### Addresses

- A worker on another machine is `<peer>/<worker>`, for example `desktop/planner`. `send_message`, `awm send --to` and `awm log` take it.
- The receiving machine always writes the sender as `<its peer name for the sender>/<sender>`. So a machine can speak only for its own workers, and nothing from another machine is ever `human` or `system` here. `pc/human` is the human writing on `pc`; workers are told so.
- `peers.<p>.workers` lists the local workers or pools that may message `p` and that `p` may message (a listed pool brings its members). Anyone else gets "may not message". The human may always write to a peer's workers.
- Each round carries the sender's list of reachable workers with their roles (the **directory**, `peers.directory`). With it, sending checks the remote name at once and the system prompt of each allowed worker lists the remote workers with their roles (§9), plus how slow the link may be. Before the first round, any well-formed name is accepted and the far side refuses a wrong one.

### Storage and the relay round

- A message to a peer address is stored here with status `outbound`. It is never in a local inbox.
- One **round** is one `ssh -T -o BatchMode=yes <dest> <fixed command>` with one JSON request on stdin and one JSON reply on stdout (`src/peers.ts`, protocol version 1). The fixed command is `AWM_CONFIG=<config> <awmDir>/bin/awm relay --peer <machine>` (or `command`). Message text is only ever in the JSON, never on a command line.
  - Request: `{v, workers, push, ack, human}`: the outbound messages, the ids the previous round fetched, and whether to forward the peer's mail for its human.
  - The far side (`awm relay`, `serveRelay`), in one transaction: stores each pushed message unless it is already there (by id), refuses the ones it cannot take (recipient not listed, bad sender, an id already used by a different message), and marks acked messages `done`. It replies `{v, workers, accepted, rejected, outbound}`, `outbound` being its messages for us, offered again every round until acked.
  - The connecting side marks accepted messages `done` and refused ones `failed`, telling each refused message's sender why (a `system` message). It stores the fetched messages unless already there and acks them in the next round, which it runs at once (not a `pollSec` later). Fetched messages it cannot take are acked anyway, so they are not offered forever, and the human is told.
  - Ids, `thread_id` and `reply_to` cross unchanged, so threads and replies work on both sides. A stored message gets the local arrival time.
- **Exactly one effect.** A round can break at any point: the far side may have stored the pushed messages while the reply was lost, or the ack may not arrive. Every round repeats what is not confirmed, and both sides store by id once, so nothing is lost or doubled.
- **Timing.** The daemon of the connecting side starts a round at start, every `pollSec` (default 45 s), and at once when a new message for the peer is queued. A round runs outside the scheduler tick; at most one per peer runs at a time; an ssh call running past `timeoutSec` (default 60 s) is killed. `awm sync [<peer>]` runs a round by hand (two when the first fetched something), also without a daemon; use it to check a new link.
- **Failures.** A failed round (host down or asleep, ssh refused, bad reply) is retried every `pollSec`. It logs `relay-failed` once, and `relay-ok` when a round works again; `awm status` shows the failure count and the last error. Nothing is lost, and nothing tells the human: the other machine being off for hours is normal.
- **Loop protection** (§10). `hops` crosses with the message, and each side stores the larger of the sender's count and its own count for that thread + 1. Each side blocks a thread over its `maxHops` and tells its human. A message blocked on the receiving side is still accepted (it was handled), so it is not resent.
- `forwardHuman` (connecting side): the round also fetches the far side's unread messages for its human (from its workers and its `system`), and the ack marks them read there. They reach this machine's `awm inbox`, printout and toast as from `<peer>/<sender>`. The human answers with `awm send --to <peer>/<worker> --reply-to <id>`. Useful when the far side has no one watching (no desktop notifications on Linux).

### Security

- The passive side's `awm relay` takes the peer name from its command line, never from the request. With a dedicated key, an `authorized_keys` forced command fixes it, and the key can do nothing else:

  ```
  command="AWM_CONFIG=/data/proj/awm.config.json /data/awm/bin/awm relay --peer pc",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 AAAA... awm-relay
  ```

  The connecting side's command is then ignored, so `command` / `awmDir` in its config do not matter for that key.
- The far side checks every message: the recipient must be listed for that peer, the sender a plain name (never `system` towards a worker), the ids well formed, the body non-empty.
- `BatchMode=yes`: ssh never prompts. Connect once by hand first so the host key is known.

### Shutdown mode (§15.5)

- On the connecting side, outbound mail for a reachable peer is unfinished work: the computer stays on until it is sent. Mail for a peer whose last round failed does not hold it (it goes the next time both are on), nor does mail for a passive peer, which fetches it itself.
- A round under way delays the power-off until it ends, since it may bring mail, but a round alone never arms shutdown mode (it runs every `pollSec`).

## 18. Goals

`awm goal <worker|pool> <condition>` makes a worker keep working until a condition holds, using Claude Code's `/goal` (`src/goal.ts`). While a goal is set, a separate evaluator model checks the condition each time the worker stops. If the condition does not hold yet, the evaluator gives its reason as "Stop hook feedback" and the worker goes on. Without a goal, a worker ends its turn whenever it thinks it is done.

**How Claude Code runs `/goal` in an SDK session** (probe t10, §16.4):
- The command runs only when it is the whole prompt. Inside a delivery batch (§7) it is just text, which is why a goal sent with `awm send` never took effect.
- `/goal <condition>` sets the goal and at once starts working toward it, in the same turn. All evaluator checks happen **within that one turn**: one `init`, one `result`. So a goal run is one long `BUSY` turn.
- When the condition is met, the goal clears itself and the turn ends.
- The SDK stream carries no goal state: the `active_goal` messages in `sdk.d.ts` were never emitted. The transcript does record it, as `goal_status` attachments:

  | Record | Fields |
  |---|---|
  | set | `met: false, sentinel: true` |
  | check | `met`, `reason`; once met also `iterations`, `durationMs` |
  | clear | `met: true, sentinel: true` |

- The goal is kept in the transcript: after close and resume, `/goal` (status, no API call) still shows it.
- `/goal` (status) and `/goal clear` are local commands: one `init` and one `result`, no API call, no cost.
- When the worker stops with a reason the evaluator accepts as a blocker, or the API refuses a request, the goal **pauses**. The next message continues it (strings in the Claude Code binary; not probed).

**Delivery.** A goal is a message with `kind = goal`, so it is scheduled like any mail: slots, budget, outages, pools (a free member gets it).
- It is delivered **alone, as the bare command** `/goal <condition>`; mail queued before it goes first, in a batch of its own (`deliver()`). The condition is put on one line.
- If the session has a note pending (§9: transcript lost, instructions changed), the note goes first, as a turn of its own (`live.prep`; its result is awaited like `/compact`), because a slash command cannot carry it.
- The condition `clear` (`awm goal <worker> --clear`) sends `/goal clear`. A clear must name a worker, not a pool.
- Once the `/goal` has run (a `goal_status` record newer than the delivery), the message is `done` however the turn ended. Sending it again would start the goal over. A goal whose turn failed before the command ran is retried like any message.

**Tracking** (`workers.goal`, JSON `WorkerGoal`: condition, setter, goal message id, when set, last reason, when it last stopped short). It is set when the goal is delivered. After every turn of a worker that has a goal, the manager reads the last `goal_status` record (backwards from the end of the transcript, at most 8 MB):
- **met**: the goal is cleared and the setter gets a message from the worker: "met its goal after N check(s)", the last check's reason, and the turn's final text. Event `goal-met`.
- **still active**: the turn ended with the goal unmet. The worker stopped short (gave a reason and the goal paused), or the turn was interrupted or failed. The goal stays set with `stoppedAt` and the last reason, and the setter is told the same way, with how to continue (any message) or drop it (`--clear`). Event `goal-stopped`.
- **cleared**: forgotten, no report. Event `goal-cleared`.
- `/goal` did not set anything (no new record, e.g. a condition Claude Code refuses): the setter is told, with the turn's text. Event `goal-not-set`.

More details:
- Reports go to whoever set the goal: the human, or a worker (`awm goal` run by a worker reads `$AWM_WORKER`). They answer the goal message (`reply_to`), so a reply continues the thread.
- A goal message from the human gets no auto-reply (§11); the report replaces it.
- **On open** (`syncGoal`):
  - A resumed session follows its transcript: a goal set with `/goal` while attached is picked up as set by the human (event `goal-found`), and one cleared there is forgotten.
  - A new session replacing one that had a goal (its transcript was lost or the instructions changed) gets the goal queued again after the mail that opened it (event `goal-requeued`).
  - `awm reset` forgets the goal with the session (`Store.dropSession`).
- **Time and money.** A worker with a goal may run one turn up to `goalTimeoutSec` (default 4 h) instead of `busyTimeoutSec`. Its turn is also interrupted once `dailyBudgetUsd` is reached, since `dailyBudgetUsd` otherwise only stops new turns and a goal's turn could run on for hours. Interrupting pauses the goal, and the setter is told.
- `awm goal` without a condition shows goals (set, stopped short, queued); `awm status` lists them under the worker table.

**Writing conditions.** The evaluator judges from the conversation, not by running anything. Write conditions it can check from what the worker showed, e.g. "`npm test` exits 0 and its output is shown". In probe t10 the evaluator refused "the file has 3 lines" until the worker ran `wc -l`.

## 19. Todo list

Sometimes every worker stops before the work is finished. Each one ended its turn, nobody has mail, and the team sits idle. The optional `todo` config names a todo list and the worker that keeps it. When the team has stopped and the list still has open items, the manager reminds that worker to continue (`src/todo.ts`, `Manager.checkTodo`).

```json
"todo": { "file": "../my-project/TODO.md", "worker": "planner", "prompt": "...", "quietSec": 60, "maxNudges": 2 }
```

**One keeper.** Only `worker` edits the list. The others report progress to it by message, as they report to a planner anyway. This avoids two sessions editing one file at once, and keeps re-planning with one worker. `worker` is one worker, not a pool.
- Its system prompt gets a "Todo list" section: where the file is, the format, and that it is reminded when the team stops. The other workers' prompts say who keeps the list and that they report to it instead of editing it. Both change only the `full` part of `promptHash` (§9).
- Like its notes file, it may always read, write and edit the list, whatever its `allowedTools` (the `PreToolUse` hook, §12), and the file's directory is in its `additionalDirectories`.
- The list (and any notes file) must not be inside a directory Claude Code protects, such as `.claude/` or `.git/`: no rule or hook lets a `dontAsk` worker write there (§16.4, test 11), so `loadConfig` rejects it. A symlink from such a place to the real file is fine for people; the worker must use the real path.

**Format.** A Markdown file with one checkbox per item (`- `, `* `, `+ ` or `1. ` before the box). Every other line is ignored, so headings and notes are free.

| Box | Meaning | Wakes the team |
|---|---|---|
| `[ ]` | open | yes |
| `[~]` | waiting for a job or another machine | no |
| `[!]` | waiting for the human | no |
| `[x]` | done | no |

The two waiting states solve what the manager cannot see by itself. An idle team that waits for the human's answer, a job on another machine, or a job not started with `awm job` looks the same as a stalled one, so the keeper marks those items and the manager leaves them alone. (A running `awm job` already keeps the team from counting as done, §8.)

**When it reminds.** `checkTodo` runs each tick, before shutdown mode:
- The team is **done**, as shutdown mode defines it (§15.5): every worker `CLOSED` without a request, no session open, no mail for a worker, pool or reachable peer, no `awm job` running, and no relay round under way. Workers close on the normal schedule (§8), so this is about `cacheTtlSec` after the last turn.
- It has been done for `quietSec` without a break.
- The file has at least one `[ ]` item. A missing file has none. A file that cannot be read is logged once (`todo-unreadable`).
- New turns may start: no daily budget pause, outage pause or power-off. Like any mail, the reminder waits.

The reminder is a message from `system` to the keeper, delivered like any mail. `prompt` is its text; `{file}`, `{open}` (the open items, at most 30), `{nudge}` and `{maxNudges}` are filled in. The default asks the keeper to continue and to record its decision in the file. Event `todo-nudge`.

**Loop protection.** §8 rules out asking a closed worker whether it can stop, because each such prompt reads its whole context without the cache. A reminder is that kind of prompt, so it is limited by whether the file changes:
- `meta.todo_nudge` holds the file's hash at the last reminder and how many reminders went out with that hash. It survives a daemon restart.
- A changed file (by the keeper or the human) starts the count over.
- After `maxNudges` reminders with the file unchanged, the human gets one `system` message saying the list is stuck. Event `todo-stalled`. There are no more reminders until the file changes. This notice does not need new turns, so it also comes during a budget pause.
- A daemon start with open items reminds the keeper after `quietSec`, unless the list is already stuck.

**Shutdown mode** (§15.5) treats open items as unfinished work, like queued mail. The computer stays on while the keeper will still be reminded, and powers off once the list is done or reported stuck.

`awm status` shows the counts (open, waiting, done) and the reminders sent since the file last changed.

## 20. Keeping caches warm

A worker idle for longer than the cache lifetime starts its next turn cold: the whole context is written to the cache again. Re-sending the worker's last request with `max_tokens: 0` before the cache expires keeps it warm for the price of one cache read.

### When it pays

Opus 5.5 and Sonnet 5.5 price a cache read at 0.05× the input price and a 5-minute cache write at 1.25×. For a context of `C` tokens:

| | Cost |
|---|---|
| Next turn cold | write `C` at 1.25× |
| Next turn warm | read `C` at 0.05× |
| One refresh | read `C` at 0.05× |

One cold start costs as much as (1.25 − 0.05) / 0.05 = **24 refreshes, whatever `C` is**. With one refresh every `cacheTtlSec − cacheMarginSec` (270 s), keeping warm pays if mail comes within about 108 minutes. On models with 0.1× reads the limit is 11.5 refreshes (about 52 minutes).

**Rule:** keep refreshing until the refreshes have cost one cold start, then let the cache expire. Whenever the mail comes, this costs at most twice what the best choice in hindsight would have cost (the "ski rental" bound).

**Measured on a real team** (heron, 4 workers, `M = 2`, 2026-12-07 to 12-10, $824 spent):
- About 300 turns started cold after an idle gap of 5–60 minutes; most gaps were 5–15 minutes. That cost about $155 more than warm starts.
- Replaying those 3 days, "refresh up to `H`" would have saved $146 (`H` = 15 min), $167 (30 min), $189 (60 min) or $195 (120 min) net of refresh cost. These figures are an upper bound, because they count every gap over 5 minutes as a full cold start.
- Every worker came out ahead at 60 minutes: coder +$96, reviewer +$60, planner +$17, qa +$16.
- Gaps that began while the worker waited on something (it had sent mail to another worker in its last turn, or owned a running `awm job`) gave $155 of the $189. The rest still gave +$34.
- The 1-hour cache TTL (Claude Code's `promptCacheTtl: "1h"` setting) would have saved only $57 net. It prices every cache write at 2× instead of 1.25×, and active workers write a lot.

### How: a replaying proxy

Built in `src/keepwarm.ts` (`CacheProxy`) and `Manager.keepWarm`.

- When any worker has `keepWarm` on, the daemon starts an HTTP proxy on 127.0.0.1 (a random port; if it fails to start, the workers run without it). Such a worker's `ANTHROPIC_BASE_URL` is `http://127.0.0.1:<port>/w/<worker>`. A base URL in the `settings.env` config is replaced too, because Claude Code applies it over the process env. With an HTTP(S) proxy in the environment, `127.0.0.1` is added to `NO_PROXY`.
- The proxy forwards everything unchanged to the base URL the worker would have used (from the user's settings, `env` or `settings.env`), else `https://api.anthropic.com`. It does not itself go through an HTTP(S) proxy.
- It keeps each worker's last successful main-thread `/v1/messages` request in memory: the body plus the headers (auth included), never written to disk. A main-thread request has `tools` and the worker's own system prompt ("run by AI Worker Manager"); subagent and helper requests are skipped. A request that started before the last `invalidate` (below) is not kept.
- A refresh re-sends that request with `stream` removed and `max_tokens: 0`. The prefix is the same, so the refresh costs one cache read, no output, and leaves the transcript alone (§16.4, test 12).
- A refresh needs no session and no slot. A closed worker is kept warm too: the cache lives on the server, and a resumed session sends the same prefix.
- The stored requests live in the daemon's memory: after a restart, nothing is refreshed until each worker's next request. A worker at or over `T1` that `awm stop` closed while warm is compacted on that cache before it expires instead (§7, `compactWarmClosed`).
- Cost to the worker (measured 2026-12-10 on Windows; `probe/proxy-bench.ts` against a local fake API, probe t12 against the real one). The proxy reads the whole request before forwarding it and pipes the response through unbuffered, so it delays only the start of a turn's API call: about 1 ms with a 50 KB request, 3 ms at 1 MB, 17–28 ms at 3.9 MB (close to a full 967K context). Spacing between streamed events is unchanged. When other workers send near-full requests through the proxy at the same time, a stream can stall for up to about 10 ms. Against the real API (19K-token context, 15 pairs), direct and proxied calls had the same median time to first byte, within the 800–1,800 ms spread of the API's own latency.

A short prompt sent into the session instead was rejected:
- it needs an open session, which takes one of `M` slots;
- it adds text to the context;
- it pays for output and thinking;
- the model may act on it.

### Which worker, for how long

Each tick, just before idle close and idle compaction (§6 step 3, which needs to know which caches keep-warm holds), the manager refreshes a worker whose stored request (or last refresh) started `cacheTtlSec − cacheMarginSec` ago, if all of these hold:
- New turns may start: no daily budget pause, outage pause or shutdown power-off. A cache that expires during a pause is let go.
- The worker is closed, or open and idle with nothing in flight (not busy, compacting, closing or attached), and has no request pending. Mail waiting for a slot does not stop it: that worker needs its cache soon.
- The stored request belongs to the worker's current session (`x-claude-code-session-id`, which is the SDK session id). A fresh session (reset, changed prompt, lost transcript) does not start from it.
- The model's price is known (`PRICES`; event `keep-warm-skip` once per unknown model).
- Its context (`workers.context_tokens`) is at least `minContextTokens`.
- Fewer refreshes than its horizon have been made for this request.
- The team is not done (§15.5), or the worker's newest message is one it sent to the human: an answer may come soon. When the team is done otherwise, nothing will wake the worker.

**The horizon.** `maxIdleMin` minutes, as `floor(maxIdleMin · 60 / (cacheTtlSec − cacheMarginSec))` refreshes. Unset, it is the model's break-even point above (24 refreshes, about 110 minutes, on Opus 5.5 and Sonnet 5.5).

**Events.** `keep-warm-start` at a request's first refresh (tokens read, price per refresh, horizon); `keep-warm-end` when it stops: the worker worked again (the refreshes paid off), the horizon was reached, the team is done, or the context changed; `keep-warm-failed`; `keep-warm-miss` when a refresh wrote more than it read (the prefix had left the cache).

**Interactions.**
- Idle compaction (§7) waits while keep-warm holds the cache and runs when the refreshes stop, before the last refresh's cache expires (a closed worker is opened for it, beyond `M` if no slot is free). Measured from the stored request's start, a refresh is due a little before the session's own cache margin. Before this, idle compaction ran a few seconds after the first refresh, on a cache with 5 more minutes to live. Any compaction (manual, idle or auto) invalidates the stored request: the compacted prefix is cached only by the next real turn, so the worker is not kept warm until then. Attach and reset invalidate it too.
- A refresh sets `workers.last_api_time` to its start (never back). The manager's other writes of it (closing, the session ending, a turn's or compaction's end) keep the later of the session's time and the row's (`Manager.apiTime`). Otherwise closing a worker 30 s after its first refresh put back the session's older time: `awm status` showed the cache cold, and mail before the next refresh was compacted at `T1` on a warm cache (seen 2026-12-11 on heron-coder, 356K). That is what it is: an API call on this session's cache. So warm or cold (`T1`/`T2` in `deliver()`, which takes the later of the session's and the row's time; `awm status`) still comes from the timestamp alone.
- Idle close (§6 step 3) keeps using the open session's own last API time. Otherwise refreshes would hold the slot.
- Each refresh adds a `usage` row (`kind = keep-warm`, no `context_tokens`, so `awm context` leaves it out), priced from the response's `usage` with the per-model price table, because the SDK does not price these requests. It counts toward `dailyBudgetUsd`. `awm cost` shows the refreshes' count and share in a KEEP-WARM column and does not count them as turns or in the token columns.
- `awm cost` also estimates what refreshes saved (`Store.keptWarmByDay`, SAVED column). A turn counts as kept warm when it began more than `cacheTtlSec` after the worker's previous turn ended (its cache would have expired) but within `cacheTtlSec` of a refresh made since. Its saving is that refresh's prefix written again at 1.25x input instead of read: an upper bound, since a cold start may still find shared parts cached. In brackets, and in the keep-warm line, is how COST compares with no keep-warm (no refreshes, those cold starts paid): (refreshes − saved) / (COST − refreshes + saved), e.g. -23%; the keep-warm line counts only the days and workers it ran for. Measured on the heron team over its first 29 hours: such turns wrote 0.18x their context to the cache, like turns less than 5 minutes after the previous one (0.14x), against 0.95x for cold turns; 98 turns saved up to $75 for $14 of refreshes.
- Any failed refresh (an error status, such as expired auth from `apiKeyHelper`, or no answer within 60 s) stops refreshing that request until the worker's next one (event `keep-warm-failed`).

**Config** (off by default; `awm help config`):

```json
"keepWarm": { "enabled": true, "maxIdleMin": 60, "minContextTokens": 30000 }
```

A worker entry may set `"keepWarm": true` / `false`, or an object whose keys override the top-level ones. Changing it takes effect at the worker's next session open (its base URL is set then).

**Not built yet:** `"maxIdleMin": "auto"`, a horizon per worker from replaying its recent idle gaps (`usage`, `messages` and `jobs` tables), so a worker that usually rests for hours is never kept warm.

## 21. Future work

- Message priorities.
- Turn-count time slices for fairness (§6).
- A reviewer worktree: the coder's diff applied to a separate worktree where a reviewer may run any code without touching the coder's files (§12).
- Per-thread and per-worker cost budgets (a daily total exists, §14).
- Routing between peer machines that are not linked directly (§17), for example through a hub.
