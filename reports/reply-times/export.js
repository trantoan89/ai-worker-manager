// Reply-time export: reads an awm DB (read-only) and prints JSON for template.html.
// Usage: node --no-warnings export.js <awm.db> [<worker-prefix>] [--workers a,b,c]
//   e.g. node --no-warnings export.js /data/vsee_repo/.awm-heron/awm.db heron-
//   --workers keeps only these workers, in this order (build.mjs --config passes the config's list).
// Needs node:sqlite (Node 22.13+). build.mjs pipes this file to `node -` over ssh.
//
// For every message from one worker to another, the answer is the receiver's first
// message back that has reply_to = this message or is in the same thread and later.
// The time to answer is split into: waiting for delivery (slot), the answering worker's
// own turns, its awm jobs running (while no turn ran), and everything else.
const { DatabaseSync } = require("node:sqlite");

const args = process.argv.slice(2).filter((a) => a !== "--");
let only = null;
const wi = args.indexOf("--workers");
if (wi >= 0) only = args.splice(wi, 2)[1].split(",").filter(Boolean);
const [dbPath, prefix = ""] = args;
if (!dbPath) {
  console.error("usage: node export.js <awm.db> [<worker-prefix>]");
  process.exit(2);
}
const db = new DatabaseSync(dbPath, { readOnly: true });
const STEP = 5000; // ms resolution of the time split

const isTeam = (n) => n !== "human" && !n.includes("/") && n.startsWith(prefix) && (!only || only.includes(n));
const all = db.prepare("SELECT * FROM messages ORDER BY time").all()
  .filter((m) => isTeam(m.from_name) && isTeam(m.to_name));
const ev = db.prepare("SELECT time, worker, kind, detail FROM events ORDER BY time, id").all();

// First delivery of each message (deliver events end with ": id1,id2,...").
const deliv = new Map();
for (const e of ev) {
  if (e.kind !== "deliver") continue;
  const m = /: ([\w,]+)$/.exec(e.detail || "");
  if (!m) continue;
  for (const id of m[1].split(",")) if (!deliv.has(id)) deliv.set(id, e.time);
}

// Turn intervals: usage rows with a start time, plus deliver/compact-start -> end events
// (older awm versions recorded no start time in usage).
const ucols = db.prepare("PRAGMA table_info(usage)").all().map((c) => c.name);
const turns = ucols.includes("start_time")
  ? db.prepare("SELECT worker, start_time s, time e FROM usage WHERE start_time IS NOT NULL AND kind != 'keep-warm'").all()
  : [];
const open = new Map();
const ENDS = ["turn-done", "turn-failed", "self-turn-done", "compact-done", "compact-failed", "close"];
for (const e of ev) {
  if (!e.worker) continue;
  if (e.kind === "deliver" || e.kind === "compact-start") {
    if (!open.has(e.worker)) open.set(e.worker, e.time);
  } else if (ENDS.includes(e.kind) && open.has(e.worker)) {
    turns.push({ worker: e.worker, s: open.get(e.worker), e: e.time });
    open.delete(e.worker);
  }
}

let jobs = [];
try { jobs = db.prepare("SELECT owner, started s, COALESCE(ended, started) e FROM jobs").all(); } catch {} // no jobs table before awm job

const rows = [];
for (const p of all) {
  if (p.from_name === p.to_name) continue;
  const R = p.from_name, w = p.to_name;
  const r = all.find((b) => b.from_name === w && b.to_name === R &&
    (b.reply_to === p.id || (b.thread_id === p.thread_id && b.time > p.time)));
  const base = { id: p.id, from: R, worker: w, sent: p.time, excerpt: p.body.replace(/\s+/g, " ").slice(0, 90) };
  if (!r) { rows.push({ ...base, replied: false }); continue; }
  const d = Math.min(deliv.get(p.id) ?? p.time, r.time);
  const T = turns.filter((t) => t.worker === w && t.e > d && t.s < r.time);
  const J = jobs.filter((j) => j.owner === w && j.e > d && j.s < r.time);
  let own = 0, job = 0, other = 0;
  for (let t = d; t < r.time; t += STEP) {
    const step = Math.min(STEP, r.time - t);
    if (T.some((x) => x.s <= t && t < x.e)) own += step;
    else if (J.some((x) => x.s <= t && t < x.e)) job += step;
    else other += step;
  }
  const asked = {};
  for (const m of all) if (m.from_name === w && m.to_name !== R && m.to_name !== w && m.time > p.time && m.time < r.time) asked[m.to_name] = (asked[m.to_name] || 0) + 1;
  rows.push({ ...base, replied: true, reply: r.time, how: r.reply_to === p.id ? "reply_to" : "thread",
    waitMin: (d - p.time) / 6e4, ownMin: own / 6e4, jobMin: job / 6e4, otherMin: other / 6e4, asked });
}

// Team order: the config order when --workers gives it, else the workers table order.
const names = new Set(all.flatMap((m) => [m.from_name, m.to_name]));
const team = (only ?? db.prepare("SELECT name FROM workers ORDER BY rowid").all().map((x) => x.name)).filter((n) => names.has(n));
for (const n of names) if (!team.includes(n)) team.push(n);
if (!all.length) {
  console.error(`no messages between ${only ? "the config's workers" : prefix ? `workers named ${prefix}*` : "workers"} in ${dbPath}`);
  process.exit(1);
}
const times = all.map((m) => m.time);
console.log(JSON.stringify({ generated: Date.now(), prefix, team, from: Math.min(...times), to: Math.max(...times), rows }));
