/**
 * `awm help`, `awm --help`, `awm help <command|topic>` and `awm <command> --help`
 * (DESIGN.md §15.2). Works without a config file: the config is only read to
 * show where it is and which values differ from the defaults.
 */
import os from "node:os";
import path from "node:path";
import { configPath, DEFAULT_ALLOWED_TOOLS, DEFAULTS, loadConfig, ROOT, type Config } from "./config.ts";
import { paint } from "./format.ts";
import { KEEP_WARM_DEFAULTS } from "./keepwarm.ts";
import { SELF_COMPACT_DEFAULTS } from "./self-compact.ts";
import { TODO_DEFAULTS } from "./todo.ts";

type Row = [term: string, text: string];

interface Command {
  name: string;
  group: string;
  usage: string;
  summary: string;
  /** Longer description, shown by `awm help <command>`. */
  about?: string[];
  args?: Row[];
  notes?: string[];
}

const WHEN = "30m, 6h, 2d, 1w (ago), today, 14:00, 2026-12-05 or 2026-12-05T14:00";

export const COMMANDS: Command[] = [
  {
    name: "start",
    group: "Daemon",
    usage: "awm start",
    summary: "Run the scheduler daemon in the foreground",
    about: [
      "Runs the manager: opens worker sessions (at most maxOpen), delivers mail, compacts and closes",
      "idle sessions. Messages to the human are printed here (and shown as a toast with notify).",
      "Only one daemon per dataDir. Stop it with Ctrl+C or `awm stop`; running turns finish first.",
    ],
    notes: ["Makes real API calls. Pick the config with AWM_CONFIG (see `awm help env`)."],
  },
  {
    name: "supervise",
    group: "Daemon",
    usage: "awm supervise",
    summary: "Run the daemon, restart it after a crash, log to <dataDir>/logs/awm.log",
    about: [
      "Runs `awm start` as a child and appends its output to <dataDir>/logs/awm.log",
      "(rotated at 10 MB, 5 old files kept). After a crash it restarts the daemon after 10 s,",
      "doubling up to 5 min for crashes in a row. A clean exit (`awm stop`, Ctrl+C) ends it.",
    ],
    notes: [
      "To start it at logon/boot: scripts/autostart.ps1 install (Windows), scripts/autostart.sh enable (Linux).",
    ],
  },
  {
    name: "stop",
    group: "Daemon",
    usage: "awm stop",
    summary: "Ask the running daemon to stop (running turns finish first)",
  },
  {
    name: "status",
    group: "Daemon",
    usage: "awm status",
    summary: "Daemon, workers, inboxes, context, cache, spend, peers",
    about: [
      "One row per worker: STATE (\"BUSY (compacting)\" while the SDK compacts, e.g. an auto-compaction",
      "mid-turn), INBOX (queued messages), CONTEXT (colored against T2 while the cache is warm, else T1),",
      "LAST API call, CACHE warm/cold, BG (background tasks in the session), JOBS (detached jobs it",
      "started with `awm job`), TODAY's spend and SESSION id. Then goals, running jobs, pool mail, spend",
      "against dailyBudgetUsd, shutdown mode, peers, and API outages.",
    ],
  },
  {
    name: "send",
    group: "Messages",
    usage: "awm send [--to <name>] [--reply-to <id>] [--from <name>] [--at <time> | --in <delay>] [<text...>]",
    summary: "Send a message to a worker, pool, human or <peer>/<worker>",
    about: [
      "In a terminal, both may be left out: without --to you pick the recipient from a list of",
      "workers, pools and peer workers (arrow keys and Enter, Esc cancels); without text an editor",
      "opens a Markdown draft. Save and close it to send; an empty draft (or vim's :cq) cancels.",
    ],
    args: [
      ["--to <name>", "A worker, a pool (a free member gets it), human, or <peer>/<worker>.\nRequired when not run in a terminal."],
      ["--reply-to <id>", "Answer message <id>: the reply joins its thread (for a pool, the member on it)."],
      ["--from <name>", "Sender. Default: $AWM_WORKER (set in every worker's environment), else human."],
      ["--at <time>", "Send it later, at a local time: 14:00 (the next 14:00), tomorrow 9:00,\nor 2026-12-24 09:00. See and cancel it with `awm scheduled`."],
      ["--in <delay>", "Send it after a delay: 90s, 30m, 1.5h, 2d or 1h30m."],
      ["<text...>", 'The message. "-", or no text with piped input, reads it from stdin.\nNo text in a terminal: write it in the editor (see `awm help env`).'],
    ],
    notes: [
      "If the message is refused after you wrote it in the editor, the draft file is kept and its path shown.",
      "Workers use their send_message tool; this is for you and for scripts. Jobs started with `awm job` report by themselves.",
      "A thread longer than maxHops messages is stopped and escalated to the human.",
      "A scheduled message is checked (recipient, reply-to, thread length) now and sent by the daemon at its time,",
      "as if sent then. If no daemon runs then, it is sent when one starts. --to human makes a reminder for yourself.",
    ],
  },
  {
    name: "scheduled",
    group: "Messages",
    usage: "awm scheduled [cancel <id...>]",
    summary: "List messages waiting to be sent at a set time, or cancel some",
    about: ["Lists messages sent with `awm send --at/--in` that are not due yet, soonest first."],
    args: [["cancel <id...>", "Call these messages off. They stay in `awm log` as cancelled."]],
  },
  {
    name: "goal",
    group: "Messages",
    usage: "awm goal [<worker|pool> [<condition...> | --clear]]",
    summary: "Make a worker keep working until a condition holds (Claude Code's /goal)",
    about: [
      "The goal is queued like a message and sent to the worker's session alone, as a bare /goal command.",
      "Each time the worker stops, a separate evaluator checks the condition and, while it does not hold,",
      "sends the worker back to work: one long turn. Whoever set the goal gets a message when it is met, or",
      "when the worker stops short (it gave a reason, or the turn was interrupted or failed). A goal that",
      "stopped short stays set: any message to the worker makes it continue.",
    ],
    args: [
      ["<worker|pool>", "Who gets the goal (for a pool, a free member). Without a condition: show its goal."],
      ["<condition...>", "What must hold, written so the evaluator can check it from the conversation, e.g. \"npm test exits 0\"."],
      ["--clear", "Drop the worker's goal (sends /goal clear)."],
    ],
    notes: [
      "With no arguments: every worker's goal. awm status shows them too.",
      "Reports go to $AWM_WORKER when a worker runs this command, else to the human.",
      "A goal's turn may run up to goalTimeoutSec instead of busyTimeoutSec, and is interrupted when dailyBudgetUsd is reached.",
    ],
  },
  {
    name: "inbox",
    group: "Messages",
    usage: "awm inbox [--peek]",
    summary: "Show messages for the human and mark them read",
    args: [["--peek", "Show them without marking them read."]],
    notes: ["On Windows, a message you opened by clicking its toast is already marked read and not shown here."],
  },
  {
    name: "log",
    group: "Messages",
    usage: "awm log [<worker|pool|human|peer/worker>] [--thread <id>] [-n <count>]",
    summary: "Message history, newest last",
    args: [
      ["<name>", "Only messages from or to this address. Default: all."],
      ["--thread <id>", "Only this thread (the thread= value shown on each message)."],
      ["-n <count>", "How many messages. Default: 30."],
    ],
  },
  {
    name: "cost",
    group: "Reports",
    usage: "awm cost [-d <days>]",
    summary: "Spend per day and worker, split into input, output, keep-warm and the rest",
    args: [["-d, --days <days>", "How many days back, today included. Default: 7."]],
    notes: [
      "COST is what the SDK reported. CACHED INPUT (cache reads), NEW INPUT (cache writes and uncached input) and OUTPUT show the turns' tokens and their cost at list prices for the worker's model as configured now; KEEP-WARM the cache refreshes (count and cost); OTHER the rest of COST: subagents and helper calls, which the turns' tokens do not include.",
      "With keep-warm on, SAVED counts the turns that started on a cache only a refresh had kept alive (more than cacheTtlSec after the previous turn, within cacheTtlSec of a refresh) and what a cold start would have cost them more, at most, then in brackets how COST compares with no keep-warm (-23% is 23% lower); a line under the total nets it against the refreshes.",
      "A worker whose model has no list price (an alias such as `opus`, Haiku 5.5, a worker no longer in the config) shows `?` in those columns.",
    ],
  },
  {
    name: "context",
    group: "Reports",
    usage: "awm context [<worker|pool>...] [--since <when>] [--until <when>] [-s]",
    summary: "Context size at the end of each turn",
    args: [
      ["<worker|pool>...", "Only these workers (a pool means all its members). Default: all."],
      ["--since <when>", "Start of the period. Default: 24h."],
      ["--until <when>", "End of the period. Default: now."],
      ["-s, --summary", "One summary row per worker instead of every turn."],
    ],
    notes: [
      `<when>: ${WHEN}.`,
      "BEGIN and END are when the turn began and ended (END is only a time when it is the same day), TOOK how long it ran. Turns recorded by older versions have only an END.",
      "An auto-compact turn is one during which the SDK compacted by itself; KIND adds the size just before and after that compaction (auto-compact 467K→45K). CONTEXT is still the size when the turn ended.",
      "Sizes are colored against T1/T2; see `awm help config`.",
    ],
  },
  {
    name: "events",
    group: "Reports",
    usage: "awm events [<worker>] [-n <count>]",
    summary: "Manager event log: open, close, deliver, compact, failures",
    args: [
      ["<worker>", "Only this worker's events. Default: all."],
      ["-n <count>", "How many events. Default: 40."],
    ],
  },
  {
    name: "watch",
    group: "Reports",
    usage: "awm watch [<worker|pool>...] [-f] [-n <count>] [-v]",
    summary: "What workers are doing: mail, tool calls, text, errors, from their transcripts",
    about: [
      "Reads each worker's session transcript, which Claude Code writes as the turn runs, and shows",
      "one line per step: ← mail or prompt received, → tool call, • assistant text, ✗ error,",
      "! API error being retried, ─ compaction. It only reads files: it works during a turn, while a",
      "worker is attached, and without a daemon. Subagents' own steps are not shown, only their launch.",
    ],
    args: [
      ["<worker|pool>...", "Only these workers (a pool means all its members). Default: all, with a name column."],
      ["-f, --follow", "Keep showing new steps until Ctrl+C; follows a worker to its new session after a reset."],
      ["-n <count>", "How many past steps to show first. Default: 20."],
      ["-v, --verbose", "Full text: every line of assistant text and commands, and the start of each tool result."],
    ],
  },
  {
    name: "job",
    group: "Jobs",
    usage: "awm job [--log <file>] <name> <command...>",
    summary: "Run a long command detached; its owner gets a message when it ends",
    about: [
      "For test suites, builds, pushes: anything a worker would otherwise leave running in the",
      "background. Returns at once. The command runs through the shell (/bin/sh; Git Bash on Windows)",
      "in the current directory, in a process group of its own, so closing the worker's session does",
      "not stop it. Its output goes to the log file. When it ends, its owner (the worker in",
      "$AWM_WORKER, else the human) gets a message from system with the exit code and the log.",
      "While a job runs, the team does not count as done: shutdown mode and todo reminders wait.",
    ],
    args: [
      ["<name>", 'A short label: letters, digits, ".", "_", "-".'],
      ["<command...>", "The rest of the line. Quote it as one argument when it has shell syntax (>, |, &&, ;)."],
      ["--log <file>", "Where its output goes. Default: <dataDir>/jobs/<id>-<name>.log"],
    ],
    notes: [
      "A job whose runner disappears (a reboot, a kill) is reported to its owner as lost by the daemon.",
      "Example: awm job unit-tests 'npm test -- --run'",
    ],
  },
  {
    name: "jobs",
    group: "Jobs",
    usage: "awm jobs [--all] | awm jobs stop <id|name>",
    summary: "List detached jobs, or stop one",
    about: ["Lists running jobs and those that ended in the last 24 h: owner, state, command, log."],
    args: [
      ["--all, -a", "Every job ever recorded."],
      ["stop <id|name>", "Kill a running job's process group (command and all) and tell its owner."],
    ],
  },
  {
    name: "attach",
    group: "Sessions",
    usage: "awm attach <worker> [--interrupt]",
    summary: "Take over a worker's session in Claude Code",
    about: [
      "Waits (up to 30 min) for the worker's turn to end and its session to close, then prints",
      "the `claude --resume` command to run. The manager keeps its mail queued until you detach.",
      "Without a daemon, a CLOSED worker is attached at once.",
    ],
    args: [["--interrupt", "Interrupt the running turn instead of waiting for it."]],
  },
  {
    name: "detach",
    group: "Sessions",
    usage: "awm detach <worker>",
    summary: "Give an attached worker back to the manager",
    notes: ["Exit Claude Code first; the manager resumes the same session when the worker gets mail."],
  },
  {
    name: "adopt",
    group: "Sessions",
    usage: "awm adopt <worker> <session-id> [--force]",
    summary: "Make an existing Claude Code session the worker's session",
    about: [
      "The daemon must be stopped. The worker's workdir must be the directory the session was",
      "started in. The session's earlier spend is read from its transcript and not counted again.",
    ],
    args: [["--force", "Replace the session the worker already has."]],
  },
  {
    name: "reset",
    group: "Sessions",
    usage: "awm reset <worker>",
    summary: "Drop the worker's session: its next one starts fresh from its notes file",
    about: [
      "For a worker that should forget its conversation, e.g. after it read a secret. An idle",
      "worker is closed at once; a busy one when its turn ends (it gets no new mail before).",
      "The old transcript stays on disk under the Claude config dir: delete it too if it must go.",
      "A changed role, instructions or pool in the config does this by itself on the next open.",
    ],
    notes: ["Refused while the worker is attached or another request for it is pending."],
  },
  {
    name: "compact",
    group: "Sessions",
    usage: "awm compact <worker|pool>... [--no-wait] | awm compact --all [--no-wait]",
    summary: "Compact the context of one or more workers now",
    about: [
      "Runs /compact in each worker's session, whatever its context size (t1/t2 do not matter).",
      "An idle worker is compacted at once and then closed, unless it has mail or background tasks.",
      "A closed one is opened for it, in a free slot or else one at a time beyond maxOpen. A busy one",
      "is compacted when its turn ends. A worker gets no new mail until its compaction has ended.",
      "Prints each worker's context size before and after.",
    ],
    args: [
      ["<worker|pool>...", "One or more names; a pool means all its members."],
      ["--all, -a", "Every worker that has a session and is not attached."],
      ["--no-wait", "Return once the compactions are requested. Always so when a worker runs the command."],
    ],
    notes: [
      "Needs the daemon. Each compaction is an API call that reads the whole context, at full price when the",
      "cache is cold (awm status). It waits while the daily budget or an API outage pauses deliveries.",
      "It is tried once; a failure is reported and shows in awm events.",
    ],
  },
  {
    name: "self-compact",
    group: "Sessions",
    usage: "awm self-compact [on|off|config] [<worker|pool>...]",
    summary: "Let workers compact their own context, or stop it, at run time",
    about: [
      "Sets selfCompact (awm help config) without a daemon restart, for the named workers or all.",
      "With no argument it prints each worker's setting and where it comes from.",
    ],
    args: [
      ["on", "From its next delivery on, the worker has the compact_context tool. Its session is resumed with it."],
      ["off", "The tool refuses at once. A compaction already asked for still runs."],
      ["config", "Follow the config file again."],
      ["<worker|pool>...", "Default: every worker."],
    ],
    notes: ["The setting wins over the config and stays until changed, also after a restart. Only the human can change it."],
  },
  {
    name: "shutdown-mode",
    group: "Machine",
    usage: "awm shutdown-mode [on|off]",
    summary: "Turn the computer off once the workers are done (one-shot)",
    about: [
      "When the team goes from busy to done (all workers closed, no mail waiting), the daemon runs",
      "shutdownScript if set, then shuts the computer down after a 60 s countdown and turns the",
      "mode off. With no argument it prints the current setting. A message scheduled for a worker",
      "(awm send --at/--in) keeps the computer on until it has been sent and its work is done.",
    ],
    notes: ["Cancel a countdown with `shutdown /a` (Windows) or `sudo shutdown -c` (Linux)."],
  },
  {
    name: "sync",
    group: "Machine",
    usage: "awm sync [<peer>...]",
    summary: "Run one relay round with peer machines now",
    args: [["<peer>...", 'Peers to sync. Default: every peer without "passive": true.']],
    notes: ["Shows what was sent and received and whom you may message there (DESIGN.md §17)."],
  },
  {
    name: "relay",
    group: "Machine",
    usage: "awm relay --peer <name>",
    summary: "(run by a peer over ssh) answer one relay round on stdin/stdout",
    args: [["--peer <name>", "Required. The calling machine's name in this config's peers."]],
    notes: ["Not for interactive use: it reads a JSON request on stdin and writes one JSON line."],
  },
];

const TOPICS: Record<string, string> = {
  env: "environment variables awm reads",
  config: "config file keys, defaults and your values",
};

// --------------------------------------------------------------- formatting

const bold = (s: string) => paint("bold", s);
const gray = (s: string) => paint("gray", s);

/** Two columns; a term wider than `max` puts its text on the next line. */
function rows(items: Row[], indent = 2, max = 22): string[] {
  const width = Math.min(max, Math.max(...items.map(([t]) => t.length)));
  const pad = " ".repeat(indent);
  const out: string[] = [];
  for (const [term, text] of items) {
    const lines = text.split("\n");
    if (term.length > width) {
      out.push(pad + term);
      for (const l of lines) out.push(pad + " ".repeat(width + 2) + l);
    } else {
      out.push(pad + term.padEnd(width + 2) + lines[0]);
      for (const l of lines.slice(1)) out.push(pad + " ".repeat(width + 2) + l);
    }
  }
  return out;
}

const home = (p: string) => (p.startsWith(os.homedir()) ? `~${p.slice(os.homedir().length)}` : p);

/** The config, or why it could not be read. */
function tryConfig(): { cfg?: Config; error?: string } {
  try {
    return { cfg: loadConfig() };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

// --------------------------------------------------------------- sections

function envLines(): string[] {
  const cur = (name: string) => {
    const v = process.env[name];
    return v === undefined ? gray("unset") : v === "" ? gray('""') : v;
  };
  return [
    bold("Environment"),
    ...rows(
      [
        ["AWM_CONFIG", `Config file to use. Default: ${path.join(ROOT, "awm.config.json")}\nnow: ${cur("AWM_CONFIG")}`],
        [
          "AWM_WORKER",
          "Sender for `awm send` without --from. awm sets it (and AWM_CONFIG) in each worker's\n" +
            `environment, so a worker's jobs report back as that worker. Unset = human. now: ${cur("AWM_WORKER")}`,
        ],
        [
          "CLAUDE_CONFIG_DIR",
          "Claude Code config dir (login, transcripts) for workers when the config has no\n" +
            `claudeConfigDir. Default: ~/.claude. now: ${cur("CLAUDE_CONFIG_DIR")}`,
        ],
        [
          "ANTHROPIC_*",
          "Passed on to workers, like the rest of the environment. ANTHROPIC_API_KEY/AUTH_TOKEN are\n" +
            "blanked when ANTHROPIC_BASE_URL is copied from ~/.claude/settings.json\n" +
            "(inheritAuthFromUserSettings). CLAUDECODE and CLAUDE_CODE_* are never passed on.",
        ],
        [
          "VISUAL, EDITOR",
          "Editor for `awm send` without text (the first one set; it may carry arguments, e.g.\n" +
            `"code --wait"). Default: ${process.platform === "win32" ? "notepad.exe" : "vim"}. now: ${cur("VISUAL")}, ${cur("EDITOR")}`,
        ],
        ["NO_COLOR", "Set to turn colors off. FORCE_COLOR=1 forces them on when piped."],
      ],
      2,
      18,
    ),
  ];
}

/** [key, default, meaning]; the default is shown as given. */
const CONFIG_KEYS: [keyof typeof DEFAULTS | "dailyBudgetUsd" | "shutdownScript" | "claudeConfigDir" | "machine" | "todo", string][] = [
  ["dataDir", "Database, notes and logs, relative to the config file"],
  ["model", "Model for workers without their own `model`"],
  ["effort", "low | medium | high | xhigh | max, for workers without their own `effort`"],
  ["permissionMode", "dontAsk: workers may use only their `allowedTools`. bypassPermissions: they may do anything\n(any command, any file); `allowedTools` and `disallowedTools` are ignored. Not as root on Linux"],
  ["maxOpen", "M: most sessions open at once (busy, idle or attached); one more may open briefly to compact a kept-warm worker"],
  ["cacheTtlSec", "Prompt cache lifetime: idle sessions close after it (300 = the 5 min cache)"],
  ["cacheMarginSec", "Seconds before the TTL in which an idle worker over T1 is compacted, then closed"],
  ["t1", "Compact before a turn above this many context tokens when the cache is cold"],
  ["t2", "... and above this when the cache is warm (must be > t1)"],
  ["autoCompactWindow", "SDK auto-compaction window; it fires ~33K below. Must be >= t2 + turnHeadroom + 33K"],
  ["turnHeadroom", "Tokens one turn may add past t2 before auto-compaction"],
  ["bgHoldMaxSec", "Keep an idle worker with running background tasks open up to this long"],
  ["preempt", "At maxOpen, close the least-recently-used idle worker (context < t1) for one with mail"],
  ["keepWarm", "Keep resting workers' prompt caches warm (no slot used); see below. Off by default"],
  ["selfCompact", "Let workers decide when to compact their own context (compact_context tool); see below. Off by default.\nAt run time: awm self-compact on|off"],
  ["maxHops", "Messages per thread before it is stopped and escalated to the human"],
  ["busyTimeoutSec", "A turn running longer is interrupted and the human told"],
  ["goalTimeoutSec", "The same for a worker with a goal (awm goal), whose turn runs until the goal is met"],
  ["maxRetries", "Delivery attempts per message (and failed starts per worker) before giving up"],
  ["notify", "Windows toast + beep for each message to the human; clicking it opens the message and marks it read"],
  ["dailyBudgetUsd", "Stop starting turns once today's spend (all workers) reaches this. Unset = no limit"],
  ["shutdownScript", "Command line run before shutdown-mode powers off. Unset = none"],
  ["shutdownScriptTimeoutSec", "The shutdown script is killed after this many seconds"],
  ["claudeConfigDir", "CLAUDE_CONFIG_DIR for workers. Unset = $CLAUDE_CONFIG_DIR, else ~/.claude"],
  ["inheritAuthFromUserSettings", "Copy apiKeyHelper and env.ANTHROPIC_BASE_URL from ~/.claude/settings.json"],
  ["env", "Extra environment variables for every worker (not AWM_WORKER/AWM_CONFIG)"],
  ["settings", "Extra Claude Code settings for every worker"],
  ["machine", "This computer's name on peer machines (DESIGN.md §17). Unset = none"],
  ["peers", "Other machines' awm teams, by name (DESIGN.md §17)"],
  ["todo", "The team's todo list and the worker that keeps it; see below. Unset = no reminders"],
  ["workers", "Required: the workers, see below"],
];

const WORKER_KEYS: Row[] = [
  ["name", "Required. The worker's address: letters, digits, - and _; not human or system."],
  ["role", "Required. What it does: in its system prompt and in the other workers' directory."],
  ["workdir", "Required. Its working directory, relative to the config file."],
  ["model, effort", "Override the top-level model / effort."],
  ["instructions", "Extra role instructions appended to the system prompt."],
  ["instructionsFile", "Or: a text/Markdown file with the instructions, relative to the config file.\nRead at start: restart the daemon after editing it."],
  ["permissionMode", "Overrides the top-level permissionMode: dontAsk | bypassPermissions (may do anything)."],
  ["allowedTools", `Tools it may use; anything else is denied. Default: ${DEFAULT_ALLOWED_TOOLS.join(", ")}.\nIgnored with permissionMode bypassPermissions.`],
  ["disallowedTools", 'Denied even if allowed, e.g. "Bash(git push:*)".\nIgnored with permissionMode bypassPermissions.'],
  ["mcpServers", "Extra MCP servers, as in .mcp.json; their tools are allowed."],
  ["env", "Env vars over the top-level env (its value wins); null drops a key.\nApplies at the worker's next session open."],
  ["keepWarm", "true / false, or keepWarm keys over the top-level ones (see below)."],
  ["selfCompact", "true / false, or selfCompact keys over the top-level ones (see below)."],
  ["notes", "Its notes/handoff file. Default: <dataDir>/notes/<name>.md."],
  ["count", "Make a pool: workers <name>-1..<name>-N; put {name} in workdir."],
  ["sharedWorkdir", "With count: let the members share one workdir."],
];

const TODO_KEYS: Row[] = [
  ["file", "Required. The list (Markdown), relative to the config file; not under .claude/ or .git/.\nOne item per line:\n- [ ] open, - [~] waits for a job, - [!] waits for the human, - [x] done."],
  ["worker", "Required. The worker (not a pool) that keeps the list and gets the reminders.\nIt may always read and write the file; the others report to it."],
  ["prompt", "The reminder; {file}, {open}, {nudge} and {maxNudges} are filled in.\nDefault: asks it to continue and to update the file."],
  ["quietSec", `Remind only after the team has been done (all closed, no mail) this long.\nDefault: ${TODO_DEFAULTS.quietSec}.`],
  ["maxNudges", `Reminders while the file stays unchanged; then the human is told once.\nDefault: ${TODO_DEFAULTS.maxNudges}. Open items keep shutdown mode waiting until then.`],
];

const KEEP_WARM_KEYS: Row[] = [
  ["enabled", `Route the worker's API calls through a local proxy and, while it rests,\nreplay its last request with max_tokens 0 shortly before the cache expires.\nEach refresh costs one cache read ($0.20 per million context tokens on Opus 5.5). Default: false.`],
  ["maxIdleMin", "Stop refreshing after this many idle minutes.\nDefault: unset = the model's break-even point (24 refreshes, ~110 min, on Opus 5.5)."],
  ["minContextTokens", `Do not keep a smaller context warm. Default: ${KEEP_WARM_DEFAULTS.minContextTokens}.`],
];

const SELF_COMPACT_KEYS: Row[] = [
  ["enabled", `Give the worker a compact_context tool, its context size with each delivery, and\nguidance on when to compact. It runs when the turn ends; the worker can leave itself\na note to go on with. t1/t2 still apply. Default: false.`],
  ["minContextTokens", `Refuse to compact a smaller context. Default: ${SELF_COMPACT_DEFAULTS.minContextTokens}.`],
];

const show = (v: unknown) => (v === undefined ? "unset" : JSON.stringify(v));

function configLines(full: boolean): string[] {
  const file = configPath();
  const { cfg, error } = tryConfig();
  const out = [bold("Config file") + gray(" (JSON; relative paths are relative to its directory)")];
  out.push(`  ${home(file)}  ${cfg ? paint("green", "found") : paint("red", error?.startsWith("config not found") ? "not found" : "invalid")}`);
  if (error?.startsWith("config not found")) {
    out.push(`  Copy ${home(path.join(ROOT, "awm.config.example.json"))} there, or point AWM_CONFIG at your config.`);
  } else if (!cfg) {
    out.push(paint("red", `  ${error}`));
  } else {
    out.push(gray(`  ${cfg.workers.length} worker(s): ${cfg.workers.map((w) => w.name).join(", ")}; data in ${home(cfg.dataDir)}`));
  }
  if (!full) {
    out.push("  You must set `workers`, each with name, role and workdir; the rest has defaults.");
    out.push("  See `awm help config` for every key, its default and your value.");
    return out;
  }
  out.push("", bold("Top-level keys") + gray(cfg ? "  (yours: values in your config that differ from the default)" : ""));
  const table: Row[] = [];
  for (const [key, meaning] of CONFIG_KEYS) {
    const def = key === "workers" ? "none" : show((DEFAULTS as Record<string, unknown>)[key]);
    let line = `${meaning}\n${gray(`default: ${def}`)}`;
    if (cfg && key !== "workers" && key !== "dataDir" && key !== "claudeConfigDir" && key !== "peers" && key !== "todo") {
      const mine = (cfg as unknown as Record<string, unknown>)[key];
      if (show(mine) !== def) line += `   yours: ${paint("cyan", show(mine))}`;
    } else if (cfg && key === "dataDir") {
      line += `   yours: ${paint("cyan", home(cfg.dataDir))}`;
    } else if (cfg && key === "claudeConfigDir" && cfg.claudeConfigDir) {
      line += `   yours: ${paint("cyan", home(cfg.claudeConfigDir))}`;
    } else if (cfg && key === "todo") {
      if (cfg.todo) line += `   yours: ${paint("cyan", `${home(cfg.todo.file)}, kept by ${cfg.todo.worker}`)}`;
    } else if (cfg && key === "peers" && Object.keys(cfg.peers).length) {
      line += `   yours: ${paint("cyan", Object.keys(cfg.peers).join(", "))}`;
    }
    table.push([key, line]);
  }
  out.push(...rows(table, 2, 28));
  out.push("", bold("Worker keys") + gray(" (each entry of `workers`)"), ...rows(WORKER_KEYS, 2, 16));
  out.push("", bold("Todo keys") + gray(" (the `todo` object; DESIGN.md §19)"), ...rows(TODO_KEYS, 2, 16));
  out.push("", bold("Keep-warm keys") + gray(" (the `keepWarm` object, top level or per worker; DESIGN.md §20)"), ...rows(KEEP_WARM_KEYS, 2, 18));
  out.push("", bold("Self-compact keys") + gray(" (the `selfCompact` object, top level or per worker; DESIGN.md §7)"), ...rows(SELF_COMPACT_KEYS, 2, 18));
  return out;
}

function overview(): string[] {
  const out = [
    `${bold("awm")} - AI Worker Manager: a team of Claude Agent SDK workers that talk through inboxes.`,
    "",
    `${bold("Usage")}  awm <command> [options]`,
    `       awm help <command>     options, defaults and details (same as awm <command> --help)`,
    `       awm help env|config    environment variables / every config key with its default`,
  ];
  for (const group of [...new Set(COMMANDS.map((c) => c.group))]) {
    out.push("", bold(group), ...rows(COMMANDS.filter((c) => c.group === group).map((c) => [c.name, c.summary]), 2, 14));
  }
  out.push("", ...envLines(), "", ...configLines(false));
  out.push("", gray("Getting started: copy awm.config.example.json to awm.config.json, edit the workers, run `awm start`,"));
  out.push(gray("then `awm send --to <worker> \"...\"` and read replies with `awm inbox`. More in README.md and DESIGN.md."));
  return out;
}

function commandLines(c: Command): string[] {
  const out = [`${bold("Usage")}  ${c.usage}`, "", c.summary + "."];
  if (c.about) out.push("", ...c.about);
  if (c.args) out.push("", bold("Arguments"), ...rows(c.args));
  if (c.notes) out.push("", ...c.notes);
  return out;
}

/** Help for `topic` (a command, "env", "config"), or the overview; null if `topic` is unknown. */
export function helpText(topic?: string): string | null {
  if (!topic) return overview().join("\n");
  if (topic === "env") return envLines().join("\n");
  if (topic === "config") return configLines(true).join("\n");
  const c = COMMANDS.find((x) => x.name === topic);
  return c ? commandLines(c).join("\n") : null;
}

export const HELP_TOPICS = [...COMMANDS.map((c) => c.name), ...Object.keys(TOPICS)];
