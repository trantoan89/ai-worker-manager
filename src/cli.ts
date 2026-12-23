#!/usr/bin/env node
/**
 * awm — AI Worker Manager CLI (DESIGN.md §15.2). The commands, their options
 * and the help text are in src/help.ts (`awm help`).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { adoptSession } from "./adopt.ts";
import { editMessage, pickTarget, sendTargets } from "./compose.ts";
import { claudeConfigDir, CLI_PATH, loadConfig, parsePeerAddress, pools, selfCompactFor, type Config } from "./config.ts";
import { contextReport, parseWhen } from "./context-report.ts";
import { costReport } from "./cost-report.ts";
import { duration, ktok, paint, stateLabel, tableLines, usd, type Cell, type Style } from "./format.ts";
import { COMMANDS, HELP_TOPICS, helpText } from "./help.ts";
import { runJob, startJob, stopJob } from "./jobs.ts";
import { Manager } from "./manager.ts";
import { applyToastReads, notifyDir } from "./notify.ts";
import { relayRound, remoteCommand, serveRelay, sshTransport } from "./peers.ts";
import { dueText, parseAt, parseIn } from "./schedule.ts";
import { shutdownCommand, SHUTDOWN_DELAY_SEC } from "./power.ts";
import { CLEAR_GOAL, parseGoal } from "./goal.ts";
import { sendGoal, sendMessage } from "./messages.ts";
import { supervise } from "./supervise.ts";
import { nudgesFor, parseNudgeState, parseTodo, readTodo, todoHash } from "./todo.ts";
import { syncSelfCompact } from "./self-compact.ts";
import { startOfToday, Store, type JobRow, type MessageRow, type WorkerRow } from "./store.ts";
import { printer, watch } from "./watch.ts";

const HEARTBEAT_STALE_MS = 5_000;

/** Prints help for `topic` (or the overview) and exits: 0 when asked for, 1 after a usage error. */
function help(topic?: string, code = 0): never {
  const text = helpText(topic);
  if (text === null) {
    console.error(`awm: no help for "${topic}". Topics: ${HELP_TOPICS.join(", ")}`);
    process.exit(1);
  }
  console.log(text);
  process.exit(code);
}

const isHelpFlag = (a: string) => a === "--help" || a === "-h";

function fail(msg: string): never {
  console.error(`awm: ${msg}`);
  process.exit(1);
}

function daemonAlive(store: Store): boolean {
  const hb = Number(store.getMeta("heartbeat") ?? 0);
  return Date.now() - hb < HEARTBEAT_STALE_MS;
}

/**
 * `awm compact`: waits for the requested compactions and prints how each ended,
 * from the manager's events after `since` (the newest event id before the requests).
 */
async function waitForCompactions(store: Store, names: string[], since: number): Promise<boolean> {
  const left = new Set(names);
  let ok = true;
  while (left.size) {
    for (const name of left) {
      const w = store.worker(name)!;
      if (w.request === "compact") continue;
      left.delete(name);
      const e = store.events(50, name).findLast((x) => x.id > since && /^compact-(done|failed|skipped)$/.test(x.kind));
      if (e?.kind === "compact-done") console.log(`${name}: compacted, ${e.detail}`);
      else {
        ok = false;
        const why = e ? `${e.kind === "compact-failed" ? "compaction failed" : "not compacted"}: ${e.detail}` : `not compacted: ${w.request ? `replaced by ${w.request}` : `the request was dropped (see: awm events ${name})`}`;
        console.log(`${name}: ${paint("red", why)}`);
      }
    }
    if (!left.size) break;
    if (!daemonAlive(store)) {
      console.log(`the daemon stopped; still requested, done once it runs again: ${[...left].join(", ")}`);
      return false;
    }
    await sleep(500);
  }
  return ok;
}

/** `awm status`: the todo list's items and the reminders sent for it (DESIGN.md §19). */
function todoLine(cfg: Config, store: Store): string {
  const t = cfg.todo!;
  let text: string;
  try {
    text = readTodo(t.file);
  } catch (e) {
    return `todo (${t.file}): ${paint("red", `cannot read: ${(e as Error).message}`)}`;
  }
  const list = parseTodo(text);
  const open = list.open.length;
  const parts = [
    paint(open ? ["cyan", "bold"] : "gray", `${open} open`),
    `${list.waiting} waiting`,
    `${list.done} done`,
  ];
  const state = parseNudgeState(store.getMeta("todo_nudge"));
  const sent = nudgesFor(state, todoHash(text));
  if (sent) {
    const stuck = sent >= t.maxNudges;
    parts.push(paint(stuck ? ["yellow", "bold"] : "gray", `${sent} of ${t.maxNudges} reminder(s) sent to ${t.worker} since the file last changed${stuck ? "; no more until it changes" : ""}`));
  }
  return `todo (${t.file}, kept by ${t.worker}): ${parts.join(", ")}`;
}

const ago = (t: number | null) => (t ? duration(Date.now() - t) : "-");
const time = (t: number) => new Date(t).toLocaleString();

/** `awm status`: one line per running job. */
function jobLines(jobs: JobRow[]): string[] {
  const short = (c: string) => (c.length > 60 ? `${c.slice(0, 57)}...` : c);
  return tableLines(jobs.map((j): Cell[] => [[j.owner, "bold"], j.name, [ago(j.started), "cyan"], [short(j.command), "gray"]]));
}
const table = (rows: Cell[][]) => tableLines(rows).forEach((l) => console.log(l));

const STATE_STYLE: Record<string, Style> = {
  BUSY: "yellow",
  IDLE: "green",
  COMPACTING: "magenta",
  STARTING: "cyan",
  CLOSING: "cyan",
  ATTACHED: "blue",
  CLOSED: "gray",
};

/**
 * A context size's color, against the compaction threshold that applies now
 * (T2 while the cache is warm, else T1; DESIGN.md §7): red at or over it (the
 * next delivery compacts first), yellow within 10% below it, green under that.
 */
function contextStyle(tokens: number | null, limit: number): Style | undefined {
  if (tokens == null) return undefined;
  if (tokens >= limit) return "red";
  return tokens >= limit * 0.9 ? "yellow" : "green";
}

function printMessage(m: MessageRow) {
  const due = m.status === "scheduled" && m.due ? [`for ${dueText(m.due)}`] : [];
  const extra = [`id=${m.id}`, `thread=${m.thread_id}`, ...(m.reply_to ? [`reply_to=${m.reply_to}`] : []), m.status, ...due];
  const to = m.pool ? `${m.to_name} (via pool ${m.pool})` : m.to_name;
  console.log(`[${time(m.time)}] ${m.from_name} -> ${to}  (${extra.join(" ")})`);
  console.log(m.body.replace(/^/gm, "    "));
}

/** A worker's goal on one line (awm goal, awm status). */
function goalLine(w: WorkerRow): string | null {
  const g = parseGoal(w.goal);
  if (!g) return null;
  const stopped = g.stoppedAt
    ? paint("yellow", `; stopped short ${ago(g.stoppedAt)} ago (a message makes it continue), last check: ${g.reason ?? "none"}`)
    : "";
  return `${paint("bold", w.name)}: ${g.condition}  ${paint("gray", `(set by ${g.from} ${ago(g.setAt)} ago)`)}${stopped}`;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function waitFor(store: Store, name: string, pred: (w: WorkerRow) => boolean, timeoutMs: number): Promise<WorkerRow | null> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const w = store.worker(name);
    if (w && pred(w)) return w;
    await sleep(500);
  }
  return null;
}

function attachInstructions(cfg: Config, w: WorkerRow) {
  const wc = cfg.workers.find((x) => x.name === w.name)!;
  console.log(`Worker ${w.name} is attached; the manager will not use its session until you detach.\n`);
  console.log(`  cd "${wc.workdir}"`);
  if (cfg.claudeConfigDir) {
    console.log(`  $env:CLAUDE_CONFIG_DIR = "${cfg.claudeConfigDir}"     # PowerShell`);
    console.log(`  export CLAUDE_CONFIG_DIR="${cfg.claudeConfigDir}"    # bash`);
  }
  console.log(`  claude --resume ${w.session_id}\n`);
  console.log(`When you are done, exit Claude Code and run: awm detach ${w.name}`);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) help(undefined, 1);
  if (cmd === "help") help(args[0]);
  if (isHelpFlag(cmd)) help();
  // job-run is the runner `awm job` starts, not a command for people.
  if (!COMMANDS.some((c) => c.name === cmd) && cmd !== "job-run") {
    console.error(`awm: unknown command "${cmd}". Run \`awm help\` for the list.`);
    process.exit(1);
  }
  // After "--" everything is text (awm send --to x -- -h).
  const end = args.indexOf("--");
  if ((end < 0 ? args : args.slice(0, end)).some(isHelpFlag)) help(cmd);
  let cfg: Config;
  try {
    cfg = loadConfig();
  } catch (e) {
    fail(`${(e as Error).message}\n     See: awm help config`);
  }
  const store = new Store(cfg.dbPath);
  for (const w of cfg.workers) store.upsertWorker(w.name, w.role);
  const workerNames = new Set(cfg.workers.map((w) => w.name));
  const needWorker = (name: string | undefined) => {
    if (!name || !workerNames.has(name)) fail(`unknown worker "${name ?? ""}". Workers: ${[...workerNames].join(", ")}`);
    return store.worker(name)!;
  };

  switch (cmd) {
    case "start": {
      if (daemonAlive(store)) fail(`a daemon is already running (pid ${store.getMeta("daemon_pid")})`);
      await new Manager(cfg, store).run();
      return;
    }

    case "supervise": {
      const stop = new AbortController();
      // Ctrl+C reaches the daemon too, which shuts down by itself; just do not restart it.
      process.on("SIGINT", () => stop.abort());
      process.on("SIGTERM", () => stop.abort());
      const logFile = path.join(cfg.dataDir, "logs", "awm.log");
      console.log(`supervising the daemon; log: ${logFile}`);
      process.exitCode = await supervise({
        spawnDaemon: () =>
          spawn(process.execPath, ["--no-warnings", CLI_PATH, "start"], {
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          }),
        daemonAlive: () => daemonAlive(store),
        logFile,
        echo: (t) => process.stdout.write(t),
        stopSignal: stop.signal,
      });
      return;
    }

    case "stop": {
      if (!daemonAlive(store)) fail("no daemon is running");
      store.setMeta("stop", "1");
      console.log("stop requested");
      return;
    }

    case "send": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          to: { type: "string" },
          "reply-to": { type: "string" },
          from: { type: "string" },
          at: { type: "string" },
          in: { type: "string" },
        },
      });
      const from = values.from ?? process.env.AWM_WORKER ?? "human";
      if (from !== "human" && !workerNames.has(from)) fail(`send: unknown sender "${from}"`);
      // Read the time first, so a typo in it fails before the message is written.
      if (values.at !== undefined && values.in !== undefined) fail("send: give --at or --in, not both");
      const when = values.at !== undefined ? parseAt(values.at) : values.in !== undefined ? parseIn(values.in) : null;
      if (when && "error" in when) fail(`send: ${when.error}`);
      const due = when?.due;
      const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
      let body = positionals.join(" ");
      let to = values.to;
      if (!to) {
        if (!tty || body === "-") fail("send: --to is required when not run in a terminal");
        const targets = sendTargets(cfg, store);
        if (!targets.length) fail("send: no workers in the config");
        to = (await pickTarget(targets, "Send to:")) ?? undefined;
        if (!to) {
          process.exitCode = 1;
          return;
        }
      }
      if (body === "-" || (!body && !process.stdin.isTTY)) body = await readStdin();
      let draft: string | undefined;
      if (!body) {
        const e = editMessage();
        if ("cancelled" in e) fail(`send: ${e.cancelled}`);
        ({ body, file: draft } = e);
      }
      const r = sendMessage(store, cfg, { from, to, body, replyTo: values["reply-to"], due });
      if (!r.ok) fail(`send: ${r.error}${draft ? `\n     Your message is kept in ${draft}` : ""}`);
      if (draft) fs.rmSync(draft, { force: true });
      // The time is read before an editor may have been open for a while: it can have passed meanwhile.
      if (due !== undefined && store.message(r.id)?.status === "scheduled") {
        console.log(`scheduled ${r.id} to ${to} for ${dueText(due)}; cancel with: awm scheduled cancel ${r.id}`);
        if (!daemonAlive(store)) console.log("no daemon is running: the message is sent when one runs at or after that time");
      } else {
        console.log(`sent ${r.id} to ${to}`);
      }
      return;
    }

    case "scheduled": {
      if (args[0] === "cancel") {
        const ids = args.slice(1);
        if (!ids.length) fail("usage: awm scheduled cancel <id...>");
        let failed = false;
        for (const id of ids) {
          if (store.cancelScheduled(id)) {
            store.event(store.message(id)?.to_name ?? null, "scheduled-cancelled", `${id} by ${process.env.AWM_WORKER ?? "human"}`);
            console.log(`cancelled ${id}`);
            continue;
          }
          const m = store.message(id);
          console.error(`awm: scheduled: ${m ? `${id} is not scheduled (it is ${m.status})` : `no message "${id}"`}`);
          failed = true;
        }
        if (failed) process.exitCode = 1;
        return;
      }
      if (args.length) fail("usage: awm scheduled [cancel <id...>]");
      const list = store.scheduled();
      if (!list.length) console.log("no scheduled messages");
      for (const m of list) printMessage(m);
      if (list.length && !daemonAlive(store)) console.log(paint("yellow", "no daemon is running: messages are sent when one runs at or after their time"));
      return;
    }

    case "goal": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { clear: { type: "boolean" } } });
      const [to, ...rest] = positionals;
      const condition = rest.join(" ");
      const queuedGoals = (name: string) =>
        store
          .queued(name)
          .filter((m) => m.kind === "goal")
          .map((m) => `${paint("bold", name)}: ${paint("cyan", `queued ${m.id}`)} ${m.body === CLEAR_GOAL ? "clear the goal" : m.body}`);
      if (!to || (!values.clear && !condition)) {
        const poolNames = [...pools(cfg).keys()];
        const names = to ? [pools(cfg).has(to) ? to : needWorker(to).name] : [...workerNames, ...poolNames];
        let shown = 0;
        for (const name of names) {
          const w = workerNames.has(name) ? store.worker(name) : undefined;
          const lines = [w ? goalLine(w) : null, ...queuedGoals(name)].filter((l) => l !== null);
          lines.forEach((l) => console.log(l));
          shown += lines.length;
        }
        if (!shown) console.log(to ? `${to} has no goal` : "no worker has a goal");
        return;
      }
      const from = process.env.AWM_WORKER ?? "human";
      if (from !== "human" && !workerNames.has(from)) fail(`goal: unknown sender "${from}"`);
      const r = sendGoal(store, cfg, { from, to, condition: values.clear ? CLEAR_GOAL : condition });
      if (!r.ok) fail(`goal: ${r.error}`);
      console.log(
        values.clear
          ? `queued ${r.id}: ${to}'s goal is cleared with its next delivery`
          : `queued ${r.id}: ${to} gets the goal with its next delivery; reports go to ${from}`,
      );
      if (!daemonAlive(store)) console.log("no daemon is running: it is delivered once one starts");
      return;
    }

    case "status": {
      applyToastReads(store, notifyDir(cfg));
      const alive = daemonAlive(store);
      console.log(
        alive
          ? `daemon: ${paint("green", "running")} (pid ${store.getMeta("daemon_pid")})`
          : `daemon: ${paint(["red", "bold"], "not running")}`,
      );
      const outage = alive ? store.getMeta("outage") : null;
      if (outage) {
        const o = JSON.parse(outage) as { since: number; until: number; reason: string };
        const next = o.until > Date.now() ? `next try at ${new Date(o.until).toLocaleTimeString()}` : "trying one message now";
        console.log(
          paint(["red", "bold"], `API UNAVAILABLE since ${new Date(o.since).toLocaleTimeString()} (${o.reason}); deliveries paused, ${next}`),
        );
      }
      const counts = store.queuedCounts();
      const warmMs = (cfg.cacheTtlSec - cfg.cacheMarginSec) * 1000;
      const today = store.costByWorkerSince(startOfToday());
      const header = ["WORKER", "STATE", "INBOX", "CONTEXT", "LAST API", "CACHE", "BG", "JOBS", "TODAY", "SESSION"];
      const running = store.runningJobs();
      const rows: Cell[][] = [header.map((h): Cell => [h, "bold"])];
      for (const w of store.workers().filter((x) => workerNames.has(x.name))) {
        const warm = !!w.last_api_time && Date.now() - w.last_api_time < warmMs;
        const inbox = counts.get(w.name) ?? 0;
        const spentToday = today.get(w.name) ?? 0;
        rows.push([
          [w.name, "bold"],
          [stateLabel(w), STATE_STYLE[w.state]],
          [String(inbox), inbox ? ["cyan", "bold"] : "gray"],
          [ktok(w.context_tokens), contextStyle(w.context_tokens, warm ? cfg.t2 : cfg.t1)],
          ago(w.last_api_time),
          w.last_api_time ? (warm ? ["warm", "green"] : ["cold", "gray"]) : "-",
          [String(w.bg_tasks), w.bg_tasks ? "cyan" : "gray"],
          ((n) => [String(n), n ? "cyan" : "gray"] as Cell)(running.filter((j) => j.owner === w.name).length),
          [usd(spentToday), spentToday ? undefined : "gray"],
          [w.session_id?.slice(0, 8) ?? "-", "gray"],
        ]);
      }
      table(rows);
      const goals = store.workers().filter((w) => workerNames.has(w.name)).map(goalLine).filter((l) => l !== null);
      if (goals.length) console.log(["", "goals:", ...goals.map((l) => `  ${l}`)].join("\n"));
      if (running.length) console.log(["", "jobs (awm jobs):", ...jobLines(running).map((l) => `  ${l}`)].join("\n"));
      for (const [pool, members] of pools(cfg)) {
        const n = counts.get(pool) ?? 0;
        if (n) {
          const names = members.map((m) => m.name).join(", ");
          console.log(`pool ${paint("bold", pool)}: ${paint(["cyan", "bold"], String(n))} message(s) waiting for a free member (${names})`);
        }
      }
      const spent = [...today.values()].reduce((a, b) => a + b, 0);
      if (cfg.dailyBudgetUsd) {
        const paused = spent >= cfg.dailyBudgetUsd;
        const style: Style = paused ? ["red", "bold"] : spent >= cfg.dailyBudgetUsd * 0.8 ? "yellow" : "green";
        const pause = paused ? paint(["red", "bold"], "  PAUSED: no new turns until midnight") : "";
        console.log(`\nspent today: ${paint(style, usd(spent))} of ${usd(cfg.dailyBudgetUsd)}${pause}`);
      } else {
        console.log(`\nspent today: ${usd(spent)} (no dailyBudgetUsd)`);
      }
      const scheduled = store.scheduled();
      if (scheduled.length) {
        const next = scheduled[0];
        console.log(`scheduled: ${paint(["cyan", "bold"], String(scheduled.length))} message(s), next to ${next.to_name} at ${dueText(next.due ?? 0)} (awm scheduled)`);
      }
      if (store.getMeta("shutdown_mode"))
        console.log(
          `shutdown mode: ${paint(["yellow", "bold"], "ON")} (the computer shuts down once all workers are closed, no job runs and no message is scheduled for a worker)`,
        );
      if (cfg.todo) console.log(todoLine(cfg, store));
      const powerOff = alive ? store.getMeta("power_off") : null;
      if (powerOff) {
        const p = JSON.parse(powerOff) as { step: string; at?: number };
        const what =
          p.step === "script"
            ? `running the shutdown script (${cfg.shutdownScript})`
            : p.step === "command"
              ? "running the shutdown command"
              : `the computer turns off at ${new Date(p.at ?? 0).toLocaleTimeString()} (cancel: ${shutdownCommand().cancel})`;
        console.log(paint(["red", "bold"], `SHUTTING DOWN: ${what}; no new turns start`));
      }
      for (const [name, peer] of Object.entries(cfg.peers)) {
        const p = store.peer(name);
        const waiting = store.outboundCount(name);
        const parts = [
          peer.passive ? `last contact ${p?.last_ok ? `${ago(p.last_ok)} ago` : paint("yellow", "never")}` : `last relay ${p?.last_ok ? `${ago(p.last_ok)} ago` : paint("yellow", "never")}`,
          waiting ? paint(["cyan", "bold"], `${waiting} message(s) waiting${peer.passive ? ` for ${name} to fetch them` : ""}`) : paint("gray", "nothing waiting"),
        ];
        if (!peer.passive && p?.last_error && p.failures) {
          parts.push(paint("red", `${p.failures} failed round(s), last ${ago(p.last_error_time)} ago: ${p.last_error}`));
        }
        console.log(`peer ${paint("bold", name)} (${peer.passive ? "passive, it connects here" : `ssh ${peer.ssh}, every ${peer.pollSec} s`}): ${parts.join("; ")}`);
      }
      const logFile = path.join(cfg.dataDir, "logs", "awm.log");
      if (fs.existsSync(logFile)) console.log(paint("gray", `log (awm supervise): ${logFile}`));
      const human = counts.get("human") ?? 0;
      if (human) console.log(`\n${paint(["cyan", "bold"], `${human} unread message(s) for you`)}: awm inbox`);
      return;
    }

    case "cost": {
      const { values } = parseArgs({ args, options: { days: { type: "string", short: "d" } } });
      const days = Number(values.days ?? 7);
      if (!Number.isInteger(days) || days < 1) fail("cost: -d must be a positive integer");
      const data = store.costByDay(days);
      if (!data.length) {
        console.log(`no usage recorded in the last ${days} day(s)`);
        return;
      }
      const models = new Map(cfg.workers.map((w) => [w.name, w.model ?? cfg.model]));
      const kept = store.keptWarmByDay(days, cfg.cacheTtlSec * 1000);
      for (const l of costReport(data, (w) => models.get(w), kept)) console.log(l);
      return;
    }

    case "context": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { since: { type: "string" }, until: { type: "string" }, summary: { type: "boolean", short: "s" } },
      });
      const now = Date.now();
      const since = parseWhen(values.since ?? "24h", now);
      const until = values.until ? parseWhen(values.until, now) : now;
      if (since === null) fail(`context: cannot read --since "${values.since}"`);
      if (until === null) fail(`context: cannot read --until "${values.until}"`);
      if (since >= until) fail("context: --since must be before --until");
      const groups = pools(cfg);
      const names: string[] = [];
      for (const p of positionals) {
        const members = groups.get(p)?.map((m) => m.name) ?? [needWorker(p).name];
        for (const m of members) if (!names.includes(m)) names.push(m);
      }
      const workers = names.length ? names : [...workerNames];
      const rows = store.turnContexts(since, until, workers);
      for (const l of contextReport(rows, cfg, { since, until, now, workers, summary: values.summary })) console.log(l);
      return;
    }

    case "inbox": {
      const { values } = parseArgs({ args, options: { peek: { type: "boolean" } } });
      applyToastReads(store, notifyDir(cfg));
      const msgs = store.queued("human");
      if (!msgs.length) console.log("no new messages");
      for (const m of msgs) printMessage(m);
      if (!values.peek && msgs.length) store.setStatus(msgs.map((m) => m.id), "done");
      return;
    }

    case "log": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { thread: { type: "string" }, n: { type: "string", short: "n" } },
      });
      const worker = positionals[0];
      const remote = worker ? parsePeerAddress(worker) : null;
      if (remote && !cfg.peers[remote.peer]) fail(`unknown machine "${remote.peer}"`);
      if (worker && !remote && worker !== "human" && !pools(cfg).has(worker)) needWorker(worker);
      for (const m of store.log({ worker, thread: values.thread, limit: Number(values.n ?? 30) })) printMessage(m);
      return;
    }

    case "events": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { n: { type: "string", short: "n" } } });
      for (const e of store.events(Number(values.n ?? 40), positionals[0])) {
        console.log(`[${time(e.time)}] ${e.worker ? `${e.worker}: ` : ""}${e.kind}${e.detail ? ` - ${e.detail}` : ""}`);
      }
      return;
    }

    case "watch": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { follow: { type: "boolean", short: "f" }, n: { type: "string", short: "n" }, verbose: { type: "boolean", short: "v" } },
      });
      const count = Number(values.n ?? 20);
      if (!Number.isInteger(count) || count < 0) fail("watch: -n must be a whole number");
      const groups = pools(cfg);
      const names: string[] = [];
      for (const p of positionals) {
        const members = groups.get(p)?.map((m) => m.name) ?? [needWorker(p).name];
        for (const m of members) if (!names.includes(m)) names.push(m);
      }
      const workers = cfg.workers.filter((w) => (names.length ? names.includes(w.name) : true));
      const stop = new AbortController();
      process.on("SIGINT", () => stop.abort());
      const width = values.verbose || !process.stdout.isTTY ? Infinity : process.stdout.columns;
      await watch({
        store,
        configDir: claudeConfigDir(cfg),
        workers: workers.map((w) => ({ name: w.name, workdir: w.workdir })),
        count,
        follow: values.follow,
        verbose: values.verbose,
        signal: stop.signal,
        out: printer((l) => console.log(l), workers.length > 1 ? Math.max(...workers.map((w) => w.name.length)) : 0, width),
      });
      return;
    }

    case "attach": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { interrupt: { type: "boolean" } } });
      const w = needWorker(positionals[0]);
      if (!w.session_id) fail(`${w.name} has no session yet (it has never run)`);
      if (w.state === "ATTACHED") return attachInstructions(cfg, w);
      if (w.request === "reset") fail(`${w.name} has a pending reset: its session is being dropped`);
      if (!daemonAlive(store)) {
        if (w.state !== "CLOSED") fail(`${w.name} is ${w.state} but no daemon is running; start the daemon or wait`);
        store.updateWorker(w.name, { state: "ATTACHED", request: null });
        return attachInstructions(cfg, store.worker(w.name)!);
      }
      store.updateWorker(w.name, { request: values.interrupt ? "attach-interrupt" : "attach" });
      console.log(`waiting for ${w.name} to finish its turn and close...`);
      const done = await waitFor(store, w.name, (x) => x.state === "ATTACHED" || !x.request, 30 * 60_000);
      if (!done || done.state !== "ATTACHED") fail(`could not attach ${w.name} (see: awm events ${w.name})`);
      return attachInstructions(cfg, done);
    }

    case "detach": {
      const w = needWorker(args[0]);
      if (w.state !== "ATTACHED") fail(`${w.name} is not attached (state ${w.state})`);
      if (!daemonAlive(store)) {
        store.updateWorker(w.name, { state: "CLOSED", request: null, last_api_time: Date.now(), context_tokens: null });
      } else {
        store.updateWorker(w.name, { request: "detach" });
        if (!(await waitFor(store, w.name, (x) => x.state !== "ATTACHED", 30_000))) fail("daemon did not respond");
      }
      console.log(`${w.name} detached; queued messages will be delivered by the manager`);
      return;
    }

    case "reset": {
      const w = needWorker(args[0]);
      if (w.state === "ATTACHED") fail(`${w.name} is attached: detach it first`);
      if (!daemonAlive(store)) {
        if (!store.dropSession(w.name)) fail(`${w.name} is ${w.state}${w.request ? ` with a pending ${w.request}` : ""}; try again`);
        store.event(w.name, "reset", `session ${w.session_id ?? "-"} dropped; the next one starts from the notes file`);
        console.log(`${w.name}: session ${w.session_id ?? "-"} dropped; its next session starts fresh from its notes file`);
        return;
      }
      if (!store.requestIfFree(w.name, "reset")) fail(`${w.name} has a pending ${store.worker(w.name)?.request ?? "request"} or is attached; try again later`);
      const done = await waitFor(store, w.name, (x) => x.request !== "reset", 10_000);
      if (done) console.log(`${w.name}: session ${w.session_id ?? "-"} dropped; its next session starts fresh from its notes file`);
      else console.log(`${w.name} is ${store.worker(w.name)!.state}: it will be reset when its turn ends (see: awm events ${w.name})`);
      return;
    }

    case "compact": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { all: { type: "boolean", short: "a" }, "no-wait": { type: "boolean" } } });
      if (!!values.all === !!positionals.length) fail("usage: awm compact <worker|pool>... [--no-wait] | awm compact --all [--no-wait]");
      const groups = pools(cfg);
      const names = new Set(values.all ? workerNames : positionals.flatMap((p) => groups.get(p)?.map((m) => m.name) ?? [needWorker(p).name]));
      if (!daemonAlive(store)) fail("no daemon is running: it does the compaction (awm start)");
      const since = store.events(1)[0]?.id ?? 0;
      const asked: string[] = [];
      for (const name of names) {
        const w = store.worker(name)!;
        const why = !w.session_id
          ? "it has no session yet"
          : store.requestIfFree(name, "compact")
            ? null
            : w.state === "ATTACHED"
              ? "it is attached (run /compact there, or detach it first)"
              : `it has a pending ${store.worker(name)?.request ?? "request"}`;
        if (why) {
          console.log(`${name}: ${paint("yellow", `skipped: ${why}`)}`);
          // With --all, workers that cannot be compacted are simply left out.
          if (!values.all) process.exitCode = 1;
          continue;
        }
        asked.push(name);
        console.log(`${name}: ${w.context_tokens == null ? "unknown size" : `${ktok(w.context_tokens)} tokens`}, ${w.state === "BUSY" ? "compacted when its turn ends" : "compaction requested"}`);
      }
      if (!asked.length) return;
      if (cfg.dailyBudgetUsd && store.costSince(startOfToday()) >= cfg.dailyBudgetUsd) console.log(paint("yellow", "the daily budget is reached: they start after midnight"));
      else if (store.getMeta("outage")) console.log(paint("yellow", "the API is unavailable: they start when it can be tried again (see: awm status)"));
      // A worker must not wait: its own compaction only starts once its turn ends.
      if (values["no-wait"] || process.env.AWM_WORKER) return;
      console.log("waiting (Ctrl+C stops only the waiting, not the compactions)...");
      if (!(await waitForCompactions(store, asked, since))) process.exitCode = 1;
      return;
    }

    case "self-compact": {
      const [arg, ...names] = args;
      if (arg) {
        const value = { on: 1, off: 0, config: null }[arg];
        if (value === undefined) fail("usage: awm self-compact [on|off|config] [<worker|pool>...]");
        if (process.env.AWM_WORKER) fail("self-compact is the human's switch; a worker cannot change it");
        const groups = pools(cfg);
        const targets = names.length ? names.flatMap((p) => groups.get(p)?.map((m) => m.name) ?? [needWorker(p).name]) : cfg.workers.map((w) => w.name);
        for (const name of new Set(targets)) {
          if (store.worker(name)!.self_compact_on === value) continue;
          store.updateWorker(name, { self_compact_on: value });
          store.event(name, "self-compact", arg === "config" ? "follows the config again" : `turned ${arg}`);
        }
      }
      syncSelfCompact(store, cfg);
      const rows: Cell[][] = [["WORKER", "SELF-COMPACT", "SET BY"].map((x): Cell => [x, "bold"])];
      for (const w of cfg.workers) {
        const on = selfCompactFor(cfg, w).enabled;
        rows.push([w.name, [on ? "on" : "off", on ? "green" : "gray"], w.selfCompactOverride === undefined ? "config" : "awm self-compact"]);
      }
      console.log(tableLines(rows).join("\n"));
      if (arg) console.log(paint("gray", daemonAlive(store) ? "Off applies at once, on from a worker's next delivery." : "No daemon is running: it applies when it starts."));
      return;
    }

    case "adopt": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { force: { type: "boolean" } } });
      const w = needWorker(positionals[0]);
      if (!positionals[1]) fail("usage: awm adopt <worker> <session-id> [--force]");
      if (daemonAlive(store)) fail("stop the daemon first (awm stop): it must not be using the worker's session");
      let r;
      try {
        r = adoptSession(cfg, store, w.name, positionals[1], { force: values.force });
      } catch (e) {
        fail((e as Error).message);
      }
      console.log(`${w.name} now uses session ${positionals[1]}${r.replaced ? ` (was ${r.replaced})` : ""}`);
      console.log(`  transcript: ${r.transcript}`);
      if (r.cost == null) {
        console.log("  no saved cost found: the session's earlier spend will count toward the first turn's cost");
      } else {
        console.log(`  cost so far: ${usd(r.cost)} (not counted again as awm spend)`);
      }
      console.log("Close any Claude Code window that still has this session open before starting the daemon.");
      return;
    }

    case "job": {
      // Options go before the command; everything after the name and options is the command.
      let name: string | undefined;
      let log: string | undefined;
      let i = 0;
      for (; i < args.length; i++) {
        const a = args[i];
        if (a === "--") {
          i++;
          break;
        }
        if (a === "--log") {
          log = args[++i];
          if (!log) fail("job: --log needs a file");
        } else if (a.startsWith("--log=")) {
          log = a.slice("--log=".length);
        } else if (name === undefined) {
          name = a;
        } else {
          break;
        }
      }
      if (name === undefined && i < args.length) name = args[i++];
      const command = args.slice(i).join(" ");
      if (!name || !command.trim()) fail("usage: awm job [--log <file>] <name> <command...>. See: awm help job");
      const owner = process.env.AWM_WORKER ?? "human";
      if (owner !== "human" && !workerNames.has(owner)) fail(`job: unknown worker "${owner}" in AWM_WORKER`);
      let job: JobRow;
      try {
        job = startJob(store, cfg, { owner, name, command, cwd: process.cwd(), log });
      } catch (e) {
        fail(`job: ${(e as Error).message}`);
      }
      console.log(`started job ${job.name} (${job.id}, pid ${job.pid})`);
      console.log(`log: ${job.log}`);
      console.log(
        owner === "human"
          ? "The report goes to your inbox when it ends (awm inbox)."
          : "It runs on when your session closes. You get a message with its exit code when it ends: do not wait or poll for it.",
      );
      return;
    }

    case "job-run": {
      await runJob(store, cfg, args[0] ?? "");
      return;
    }

    case "jobs": {
      if (args[0] === "stop") {
        const key = args[1];
        if (!key) fail("usage: awm jobs stop <id|name>");
        const running = store.runningJobs();
        const byId = running.find((j) => j.id === key);
        const byName = running.filter((j) => j.name === key);
        if (!byId && byName.length > 1) fail(`jobs: ${byName.length} running jobs are named "${key}"; give the id: ${byName.map((j) => j.id).join(", ")}`);
        const job = byId ?? byName[0];
        if (!job) fail(`jobs: no running job "${key}"${store.job(key) ? " (it has already ended)" : ""}`);
        const by = process.env.AWM_WORKER ?? "human";
        const r = stopJob(store, cfg, job, by);
        if (!r) fail(`jobs: ${job.name} (${job.id}) ended meanwhile`);
        store.event(job.owner, "job-stopped", `${job.id} ${job.name}: stopped by ${by}`);
        console.log(`stopped job ${job.name} (${job.id}); ${job.owner === "human" ? "the human" : job.owner} is told`);
        return;
      }
      const { values } = parseArgs({ args, options: { all: { type: "boolean", short: "a" } } });
      const list = store.jobs(values.all ? 0 : Date.now() - 24 * 3600_000);
      if (!list.length) {
        console.log(values.all ? "no jobs" : "no jobs running or ended in the last 24 h (awm jobs --all for older ones)");
        return;
      }
      for (const j of list) {
        const state =
          j.status === "running"
            ? paint(["cyan", "bold"], `running ${ago(j.started)}`)
            : `${paint(j.status === "done" && j.exit_code === 0 ? "green" : "red", j.status === "done" ? (j.exit_code === null ? (j.detail ?? "done") : `exit ${j.exit_code}`) : j.status)} after ${duration((j.ended ?? 0) - j.started)}, ${ago(j.ended)} ago`;
        console.log(`${paint("bold", j.name)} ${paint("gray", j.id)} ${j.owner}: ${state}`);
        console.log(`  $ ${j.command}`);
        console.log(paint("gray", `  in ${j.cwd}, log ${j.log}${j.pid ? `, pid ${j.pid}` : ""}`));
        if (j.status !== "running" && j.status !== "done" && j.detail) console.log(paint("gray", `  ${j.detail}`));
      }
      return;
    }

    case "shutdown-mode": {
      const arg = args[0];
      if (arg && arg !== "on" && arg !== "off") fail("usage: awm shutdown-mode [on|off]");
      if (arg) store.setMeta("shutdown_mode", arg === "on" ? String(Date.now()) : null);
      const on = !!store.getMeta("shutdown_mode");
      console.log(`shutdown mode: ${on ? "on" : "off"}`);
      if (on) {
        const lines = [
          "Once the workers have worked and are all closed again, with no mail waiting or scheduled for any of them and no job running, the daemon",
        ];
        if (cfg.shutdownScript) lines.push(`runs the shutdown script (timeout ${cfg.shutdownScriptTimeoutSec} s): ${cfg.shutdownScript}`);
        lines.push(
          `${cfg.shutdownScript ? "and then " : ""}shuts the computer down after ${SHUTDOWN_DELAY_SEC} s (cancel then with: ${shutdownCommand().cancel}) and turns this mode off.`,
          "If every worker is already closed, it waits for the next work to finish.",
        );
        console.log(lines.join("\n"));
        if (!daemonAlive(store)) console.log("No daemon is running: the mode takes effect when it starts.");
      } else if (arg === "off") {
        console.log(`If a shutdown is already counting down, cancel it with: ${shutdownCommand().cancel}`);
      }
      return;
    }

    case "relay": {
      // The peer's end of a relay round (DESIGN.md §17). Only one JSON line goes to stdout.
      const { values } = parseArgs({ args, options: { peer: { type: "string" } } });
      try {
        if (!values.peer) throw new Error("relay: --peer is required");
        const reply = serveRelay(store, cfg, values.peer, JSON.parse(await readStdin()));
        process.stdout.write(`${JSON.stringify(reply)}
`);
      } catch (e) {
        const error = String((e as Error)?.message ?? e);
        if (values.peer && cfg.peers[values.peer]) store.event(values.peer, "relay-in-failed", error);
        process.stdout.write(`${JSON.stringify({ v: 1, error })}
`);
        process.exitCode = 1;
      }
      return;
    }

    case "sync": {
      const active = Object.keys(cfg.peers).filter((p) => !cfg.peers[p].passive);
      const targets = args.length ? args : active;
      if (!targets.length) fail("sync: this machine connects to no peer (peers without \"passive\": true)");
      for (const name of targets) {
        if (!active.includes(name)) fail(`sync: "${name}" is not a peer this machine connects to (${active.join(", ") || "none"})`);
      }
      for (const name of targets) {
        console.log(`${name}: ssh ${cfg.peers[name].ssh} ${remoteCommand(cfg.peers[name])}`);
        try {
          const r = await relayRound(store, cfg, name, sshTransport, []);
          // A second round acks what the first fetched, so the peer stops offering it.
          if (r.ack.length) await relayRound(store, cfg, name, sshTransport, r.ack);
          const dir = store.peerDirectory(name) ?? [];
          console.log(`  ok: sent ${r.sent}${r.refused ? `, refused ${r.refused}` : ""}, received ${r.received}`);
          console.log(`  you may message: ${dir.map((d) => `${name}/${d.name}`).join(", ") || "(nobody: check peers.<this machine>.workers there)"}`);
        } catch (e) {
          const err = String((e as Error)?.message ?? e);
          store.updatePeer(name, { last_error: err, last_error_time: Date.now(), failures: (store.peer(name)?.failures ?? 0) + 1 });
          console.log(`  ${paint("red", "failed")}: ${err}`);
          process.exitCode = 1;
        }
      }
      return;
    }

    default:
      help(undefined, 1);
  }
}

try {
  await main();
} catch (e) {
  // A bad option: one line and a pointer to the command's help, not a stack trace.
  const err = e as Error & { code?: string };
  const cmd = process.argv[2];
  if (err.code?.startsWith("ERR_PARSE_ARGS")) fail(`${cmd}: ${err.message}. See: awm help ${cmd}`);
  throw e;
}
