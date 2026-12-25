# AI Worker Manager

Runs a team of Claude Agent SDK workers on one machine, with at most `M` sessions open at once. Workers talk to each other only through inboxes. The manager closes idle sessions, resumes them when they get mail, and compacts their context at the right moment for the prompt cache. See [DESIGN.md](DESIGN.md).

## Requirements

- Node.js 24 or newer. TypeScript and SQLite run natively, so there is no build step.
- A working Claude Code login. By default, workers copy `apiKeyHelper` and `env.ANTHROPIC_BASE_URL` from `~/.claude/settings.json`. Everything else in your user settings, including hooks and permission mode, is **not** given to workers.

## Setup

```sh
npm install
cp awm.config.example.json awm.config.json   # then edit the workers
```

The example sets every config key, most of them to their defaults. `null` means "unset", i.e. the default. Before you start, drop or edit the parts you don't use: the `peers` entry (otherwise the daemon tries to reach `desktop` over ssh), the `todo` path, and the `researcher` pool. That pool needs `examples/prompts/researcher.md`, and on Windows its Playwright MCP server runs through `cmd /c`. `awm help config` describes each key.

Each worker has a `name` (its address), a `role`, a `workdir`, and optionally `model`, `effort`, `instructions` (or `instructionsFile`), `allowedTools`, `disallowedTools`, `mcpServers`, `env` and `notes`. Workers run with `permissionMode: "dontAsk"` by default, so anything not in `allowedTools` is denied, never asked.

To let workers do anything, set `"permissionMode": "bypassPermissions"` at the top level, or in one worker's entry (`"dontAsk"` there keeps that worker limited). Such a worker can run any command and any tool, and write any file your user account can, also outside its `workdir` and under `.git/` and `.claude/`, with nobody asked. awm ignores the worker's `allowedTools` and `disallowedTools` in this mode, so a deny like `Bash(git push:*)` no longer holds; you can leave both lists in the config, and they apply again when you switch back to `dontAsk`. Set at the top level, this includes read-only roles such as a reviewer, unless they have their own `"permissionMode": "dontAsk"`. Use it where a mistake is affordable (a VM, a container, a machine with backups). Claude Code refuses this mode as root on Linux. The change applies after a daemon restart; sessions are resumed. See DESIGN.md §12.

Long instructions are easier to read and edit in their own file: use `"instructionsFile": "prompts/planner.md"` (relative to the config file) instead of `"instructions"`. The file is read when the daemon starts, so restart it after editing; a worker whose instructions changed starts a new session from its notes file (DESIGN.md §9).

`env` sets environment variables for one worker, over the top-level `env` that every worker gets: the worker's value wins, and `null` leaves a team key out (so Claude Code's default applies). For example, subagents on Sonnet for the team but on Opus for the reviewer: top level `"env": {"CLAUDE_CODE_SUBAGENT_MODEL": "sonnet"}`, reviewer `"env": {"CLAUDE_CODE_SUBAGENT_MODEL": "opus"}`. A changed `env` applies the next time the worker's session opens (after a daemon restart); the session is resumed, not restarted. `AWM_WORKER` and `AWM_CONFIG` are set by awm and can't be overridden.

`mcpServers` gives one worker extra MCP servers, in the same JSON form as Claude Code's `.mcp.json` (`command`/`args`/`env`, or `type` `http`/`sse` with `url`); their tools are allowed for that worker. For example, a browser for a QA worker (on Windows `npx` needs `cmd /c`):

```json
"mcpServers": {
  "playwright": { "command": "cmd", "args": ["/c", "npx", "-y", "@playwright/mcp@0.0.86", "--browser", "chrome", "--headless", "--isolated"] }
}
```

To run several workers in one role, add `"count"` to the entry: `{"name": "coder", "count": 3, "workdir": "../wt/{name}", ...}` makes the workers `coder-1`, `coder-2` and `coder-3`, each in its own directory (create the git worktrees yourself). A message to `coder` goes to a free member; a reply in a thread goes to the member already working on it. See DESIGN.md §6, "Worker pools".

Messages to `human` are printed by `awm start`. With `"notify": true` (the default) each one also pops up a Windows toast with the sender and the start of the message, plus a short beep. Clicking the toast opens the full message and takes it out of `awm inbox`; a message whose toast you don't click stays there. (The click goes through a URI handler the daemon registers for your user, `awm-<hash>` under `HKCU\Software\Classes`, which runs a small program it compiles into `<dataDir>/notify/awm-open.exe`.) Set `"notify": false` to turn that off. On other platforms there is no notification yet.

Every turn's cost (as reported by the SDK) is recorded. Set `"dailyBudgetUsd"` to stop starting new turns once all workers together have spent that much today (local time); running turns finish, and you get one message. If the API refuses turns account-wide (rate or usage limit, bad credentials, API or gateway down), all deliveries pause and are retried one message at a time with a growing wait (5 to 30 min); queued messages are kept and you get one message when it starts and one when it is over. Each worker can always read and write its own notes file, even with a read-only `allowedTools`.

To let workers decide when to compact their own context, set `"selfCompact": true` at the top level, or in one worker's entry (`false` there leaves that worker out). The worker then sees its context size with each delivery and gets a `compact_context` tool. It says what the summary must keep, and can leave itself a note to go on with right after. The compaction runs when its turn ends. Contexts below 60K tokens are refused; `{"enabled": true, "minContextTokens": 100000}` changes that. The `t1`/`t2` thresholds still apply. To switch it without a restart, use `awm self-compact on|off [worker...]`; that wins over the config until `awm self-compact config`. See DESIGN.md §7.

If the workers tend to stop before the work is finished, give the team a todo list: `"todo": {"file": "../my-project/TODO.md", "worker": "planner"}`. The planner keeps the list (the others report to it), one Markdown checkbox per item: `- [ ]` open, `- [~]` waiting for a job, `- [!]` waiting for you, `- [x]` done. When every worker has closed, nothing is waiting, and `[ ]` items are left, the planner gets a reminder to continue (after `quietSec`, default 60). If the file has not changed after `maxNudges` reminders (default 2), you get one message and the reminders stop until the file changes. `prompt` sets the reminder's text. Don't put the list (or a notes file) under `.claude/` or `.git/`: Claude Code never lets a worker write there, so the config is rejected. See DESIGN.md §19.

Add `bin/` to your PATH, or call `bin/awm` (bash) or `bin\awm.cmd` (cmd/PowerShell) directly. `AWM_CONFIG` selects another config file.

## Commands

| Command | What it does |
|---|---|
| `awm help [<command>\|env\|config]` | Commands, options and their defaults; environment variables; every config key with its default and your value. `awm <command> --help` works too. |
| `awm start` | Run the scheduler daemon in the foreground. Stop it with Ctrl+C or `awm stop`. |
| `awm send --to <worker> "text"` | Send a message as the human (`--reply-to <id>` to answer one). Plain `awm send` lets you pick the recipient from a list and write the message in an editor (`$EDITOR`; default Notepad on Windows, vim elsewhere). |
| `awm goal <worker|pool> "condition"` | Make a worker keep working until the condition holds (Claude Code's `/goal`): an evaluator checks it each time the worker stops and sends it back while it does not hold. You get a message when the goal is met, or when the worker stops short (any message then makes it continue). `--clear` drops the goal; with no condition it shows goals. Write a condition the evaluator can check from the conversation, e.g. `"npm test exits 0 and its output is shown"`. A goal sent with `awm send "/goal ..."` does nothing: it arrives as text. |
| `awm status` | Each worker's state, inbox size, context size, cache warmth, background tasks, detached jobs and today's spend. |
| `awm job <name> '<command>'` | Run a long command detached (its own process group, output in a log file). It survives the worker's session closing; when it ends, its owner (the worker that ran it, else you) gets a message with the exit code and log. Workers are told to use it for test suites, builds and pushes. While a job runs, shutdown mode and todo reminders wait. |
| `awm jobs [--all]`, `awm jobs stop <id\|name>` | List running and recent jobs; stop one (kills its process group, tells its owner). |
| `awm cost [-d 7]` | Spend per day and worker, split into cached input, new input, output, keep-warm refreshes and other (subagents), with what keep-warm saved and a legend. |
| `awm context [worker\|pool...] [--since 24h] [--until <when>] [-s]` | Context size at the end of each turn, per worker, with its change, cost and a bar colored against T1/T2. `<when>`: `30m`, `6h`, `2d`, `1w`, `today`, `14:00`, `2026-12-05 14:00`. `-s`: one summary row per worker. |
| `awm inbox [--peek]` | Read messages addressed to you (marks them read). |
| `awm log [<worker>] [--thread <id>] [-n 30]` | Message history. |
| `awm events [<worker>] [-n 40]` | Manager event log: open, close, deliver, compact, failures. |
| `awm attach <worker> [--interrupt]` | Take over a worker's session. Prints the `claude --resume` command to run. |
| `awm detach <worker>` | Give the worker back to the manager. |
| `awm compact <worker\|pool>... [--no-wait]`, `awm compact --all` | Compact the context of one or more workers now, whatever its size, and print the size before and after. A busy worker is compacted when its turn ends; an idle or closed one at once, then closed. Needs the daemon. With a cold cache it reads the whole context at full price. |
| `awm self-compact [on\|off\|config] [worker\|pool...]` | Let workers decide when to compact their own context, or stop it, while the daemon runs (default: all workers). Off applies at once, on from the worker's next delivery. The setting wins over the config's `selfCompact` and survives a restart; `config` drops it. With no argument it shows each worker's setting. |
| `awm adopt <worker> <session-id> [--force]` | Make a session you started in Claude Code the worker's session (daemon stopped). The worker's `workdir` must be the directory the session was started in. Its earlier spend is not counted. |
| `awm supervise` | Run the daemon and restart it after a crash; output goes to `<dataDir>/logs/awm.log`. |
| `awm shutdown-mode [on\|off]` | Shut the computer down (60 s countdown, cancel with `shutdown /a`) once the workers have finished and are all closed with no mail waiting and no `awm job` running. It fires once, then turns itself off. With no argument it prints the current setting. To run something first (backup, push, report), set `"shutdownScript"` in the config: a command line run from the config's directory, killed after `"shutdownScriptTimeoutSec"` (default 30); the computer shuts down even if it fails. |
| `awm sync [<peer>]` | Run one relay round with a peer machine now (see below). Shows what was sent and received and whom you may message there. |

### Running unattended (Windows)

`scripts/autostart.ps1` registers a Task Scheduler task that runs `awm supervise` hidden at your logon. It runs as you, not elevated, only while you are logged on, with no time limit.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 install -DryRun     # show what would be registered
powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 install -StartNow   # register and start now
powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 status
powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 uninstall           # awm stop, then remove the task
```

Options: `-Config <file>` (default: `AWM_CONFIG`, else `awm.config.json`) and `-TaskName <name>` (one task per config). Stop the daemon with `awm stop`; it starts again at the next logon or with `Start-ScheduledTask -TaskName "AI Worker Manager"`. Don't end it from Task Scheduler: that leaves the node processes running.

### Running unattended (Linux)

`scripts/autostart.sh` installs a systemd user service (`~/.config/systemd/user/awm.service`) that runs `awm supervise`. It also turns on lingering for your user, so the service starts at boot and keeps running after you log out or close your SSH session. Use `--no-linger` to run it only while you are logged in. Node 22.18 or later works; 24 is recommended.

```sh
scripts/autostart.sh enable --dry-run   # show the unit that would be written
scripts/autostart.sh enable --now       # install, enable and start (restart if running)
scripts/autostart.sh status
scripts/autostart.sh disable            # graceful stop, then remove the unit (lingering is left on)
```

Options: `--config <file>` (default: `AWM_CONFIG`, else `awm.config.json`) and `--name <unit>` (one unit per config). `awm stop` and `systemctl --user stop awm` both stop gracefully, letting running turns finish. After `awm stop` the service stays stopped until the next boot or `systemctl --user start awm`. The daemon's log is `<dataDir>/logs/awm.log`; supervisor errors go to `journalctl --user -u awm`. Desktop notifications are Windows-only.

Shutdown mode on Linux runs `sudo -n /usr/sbin/shutdown -h +1` and cancels with `sudo shutdown -c`. If sudo refuses, it falls back to plain `shutdown -h +1`, which works only for a user logged in at the machine. To let the daemon power off over SSH or from the service, allow exactly those two commands without a password:

```sh
echo "$USER ALL=(root) NOPASSWD: /usr/sbin/shutdown -h +1, /usr/sbin/shutdown -c" | sudo tee /etc/sudoers.d/awm && sudo chmod 440 /etc/sudoers.d/awm && sudo visudo -c
```

### Teams on several machines

Workers on different computers can message each other through a relay over SSH (DESIGN.md §17). Each computer runs its own daemon and config. One computer of each pair connects to the other (it needs SSH access to it); the other is passive. Only the workers you list for a peer can message it; address a worker there as `<machine>/<worker>`.

On the computer that connects, here the PC:

```json
"machine": "pc",
"peers": {
  "desktop": {
    "ssh": "me@192.168.1.50",
    "identity": "C:/Users/me/.ssh/awm_relay",
    "awmDir": "/data/ai_worker_manager",
    "config": "/data/proj/awm.config.json",
    "workers": ["planner"],
    "pollSec": 45,
    "forwardHuman": true
  }
}
```

On the passive computer, here the desktop:

```json
"machine": "desktop",
"peers": { "pc": { "passive": true, "workers": ["planner"] } }
```

- `workers`: the local workers or pools allowed to message that machine and to be messaged by it. The others get "may not message".
- `ssh`, `identity`, `sshArgs` (extra ssh arguments): how to connect. ssh runs with `BatchMode=yes`, so connect once by hand first to accept the host key.
- `awmDir` and `config`: where awm and its config are on the other machine. The remote command is `AWM_CONFIG=<config> <awmDir>/bin/awm relay --peer <machine>`. `node` must be on the PATH of a non-interactive SSH session there. Otherwise set `"command"` to the whole remote command.
- `machine`: this computer's name in the other configs (`as` overrides it for one peer).
- `pollSec` (default 45) and `timeoutSec` (default 60): a round runs every `pollSec`, and at once when a message for the peer is queued.
- `forwardHuman`: also bring the other machine's messages for the human into this machine's `awm inbox` (and toast). Answer them with `awm send --to desktop/planner --reply-to <id> "..."`.

Then run `awm sync desktop` on the PC to check the link. Workers see the remote workers and their roles in their system prompt after the first successful round. Any machine may be off at any time. The other machines keep exchanging messages, because nothing passes through a third machine. So link directly every pair of machines whose workers must keep talking while another one is off: a machine can have several peers, connecting to some and passive for others. A machine that is off or asleep only delays delivery: messages wait as `outbound` and go in the next round that works. `awm status` shows each peer's last round, the waiting messages and the last error.

To limit the relay key to the relay, give it a forced command in the passive machine's `~/.ssh/authorized_keys`:

```
command="AWM_CONFIG=/data/proj/awm.config.json /data/ai_worker_manager/bin/awm relay --peer pc",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 AAAA... awm-relay
```

Workers send messages with their `send_message` tool. Jobs a worker starts with `awm job` report back to it by themselves; the owner is taken from the worker's environment (`AWM_WORKER`).

## Development

```sh
npm run typecheck
npm run probe -- all     # SDK behaviour checks (DESIGN.md §16.4); makes a few real API calls
```

`examples/smoke/awm.config.json` is a two-worker smoke-test setup (`M=1`, 60 s cache lifetime, isolated `CLAUDE_CONFIG_DIR`; its data goes to the gitignored `.probe/smoke/`):

```sh
AWM_CONFIG=examples/smoke/awm.config.json bin/awm start
```

## Analysis

A page of how long workers take to answer each other. Run this from the repo root:

```sh
node reports/reply-times/build.mjs --config ../myproject/awm.config.json
node reports/reply-times/build.mjs --ssh user@host --db /srv/team/.awm/awm.db --name team
```

- **With `--config`**, it reads that config's DB (`<dataDir>/awm.db`) on this machine and keeps only the config's workers, in config order. The team name is the config's folder name, and the page is written to `reports/<name>-replies.html` (here `reports/myproject-replies.html`).
- **With `--ssh` and `--db`**, it reads a DB on another machine; `--prefix` keeps only workers whose names start with it.
- **With no options**, it takes them from `reports/reply-times/local.json`, a gitignored file for this machine's defaults (keys `ssh`, `key`, `db`, `prefix`, `name`).

The pages are gitignored, since they quote the workers' messages. It only reads the DB, so the daemon can keep running. It needs nothing installed on either machine.

The scripts are in `reports/reply-times/`:
- **`build.mjs`** is the one you run. It pipes `export.js` to `node` (over ssh, or locally for `--config` and `--local`) and fills the template. The options are listed at the top of the file:
  - `--config <file>` reads a local awm config's DB and workers; `--name` and `--out` still override its defaults.
  - `--json <file>` rebuilds from a saved export.
  - `--save-json <file>` keeps the exported data.
  - `--local <db>` reads a DB on this machine.
  - `--prefix`, `--name` and `--out` let you use it for another team.
- **`export.js`** does the analysis: it matches each message to its answer and splits the time. You can also run it alone on the box: `node --no-warnings - <awm.db> team- < export.js` (add `--workers a,b,c` to name the workers instead of a prefix). It works with older DBs too, timing turns from the events log when `usage` has no start times.
- **`template.html`** is the page without data. It has no team-specific text; the team name and worker list come from the data.
