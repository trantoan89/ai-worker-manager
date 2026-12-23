import { createHash } from "node:crypto";
import { CLI_PATH, mayUsePeer, pools, selfCompactFor, type Config, type WorkerConfig } from "./config.ts";
import { ktok } from "./format.ts";
import type { DirEntry } from "./store.ts";

const fwd = (p: string) => p.replaceAll("\\", "/");

/**
 * Workers on other machines that `w` may message (DESIGN.md §17), from each
 * peer's directory as last reported (`dirs`). Empty when there are none.
 */
function peerSection(cfg: Config, w: WorkerConfig, dirs: Map<string, DirEntry[] | undefined>): string {
  const lines: string[] = [];
  for (const [p, peer] of Object.entries(cfg.peers ?? {})) {
    if (!mayUsePeer(cfg, peer, w.name)) continue;
    const dir = dirs.get(p);
    if (dir?.length) lines.push(...dir.map((d) => `- ${p}/${d.name}: ${d.role}`));
    else lines.push(`- ${p}/<worker>: workers on the machine "${p}" (their names are not known yet)`);
    lines.push(
      peer.passive
        ? `  Messages to "${p}" wait until that machine connects to fetch them. It may be off for hours.`
        : `  Messages to and from "${p}" are relayed about every ${peer.pollSec} s while both machines are on. It may be off for hours.`,
    );
  }
  if (!lines.length) return "";
  return `
## Workers on other machines

Address them as "<machine>/<worker>"; their messages to you come from that address. They run on their own machine: they cannot read your files, and you cannot read theirs, so put what they need in the message (or point to something both machines can reach, like a pushed git commit). A message from "<machine>/human" is from the human, written on that machine.
${lines.join("\n")}
`;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * Fingerprint of the instructions a session starts with, stored as
 * `workers.prompt_hash` (DESIGN.md §9): "<own>:<full>". `own` covers what the
 * human sets for this worker (role, instructions, pool); `full` the whole
 * appended prompt, with the peer directories left out (they change with every
 * relay round). The SDK records a session's system prompt on its first request
 * and resumes with that record, so a later change does not reach a resumed
 * session by itself.
 */
export function promptHash(cfg: Config, w: WorkerConfig): string {
  const own = hash(JSON.stringify([w.role, w.instructions ?? "", w.pool ?? ""]));
  return `${own}:${hash(systemPromptAppend(cfg, w))}`;
}

/**
 * The todo list (DESIGN.md §19): how to keep it, for the worker that keeps it;
 * whom to report to, for the others. Empty without `todo`.
 */
function todoSection(cfg: Config, w: WorkerConfig): string {
  const t = cfg.todo;
  if (!t) return "";
  if (t.worker !== w.name) {
    return `
## Todo list

The team's todo list (${fwd(t.file)}) is kept by ${t.worker}. Tell ${t.worker} when you finish an item or cannot go on with it; do not edit the list yourself.
`;
  }
  return `
## Todo list

You keep the team's todo list: ${fwd(t.file)}. You may always read and write it, whatever your other tool permissions. Other workers report their progress to you; they do not edit it.
One item per line, as a Markdown checkbox. Other lines (headings, notes) are ignored.
- \`- [ ] <item>\`: open, still to do
- \`- [~] <item>\`: waiting for a job or another machine (say which)
- \`- [!] <item>\`: waiting for the human (say what you asked)
- \`- [x] <item>\`: done
Add items when work is planned, and update them as results come in.
When every worker has stopped and [ ] items are left, the manager sends you a reminder to continue. Mark items that cannot go on yet as [~] or [!], so the team is not woken for them.
`;
}

/** How the worker decides when to compact its own context (DESIGN.md §7). Empty without `selfCompact`. */
function compactSection(cfg: Config, w: WorkerConfig): string {
  const c = selfCompactFor(cfg, w);
  if (!c.enabled) return "";
  return `
## Compacting your context

You decide when your conversation is compacted (replaced by a summary), with the \`compact_context\` tool. Every step you take reads the whole conversation again, so one full of things you no longer need costs money and distracts you. Each delivery tells you how large your context is.
- Compact at a break in the work, when much of the conversation is no longer needed: a task is finished and the next one does not build on its details, or a long investigation has led to a conclusion you have written down.
- Do not compact in the middle of a step, or while you still need the details (exact code, output, wording) you have read. It is refused below ${ktok(c.minContextTokens)} tokens.
- Before it, bring your notes file up to date and send the messages you owe. Then call \`compact_context\` last and end your turn: the compaction runs when the turn ends.
- In \`keep\`, say what the summary must keep. If you have work left, say in \`next\` what to go on with: you get it as a message right after. Without \`next\` you stop until new mail arrives.
- You do not have to compact: the manager does it before a delivery above ${ktok(cfg.t2)} tokens (${ktok(cfg.t1)} when you have rested for more than ${Math.round(cfg.cacheTtlSec / 60)} min), but then not at a moment you chose.
`;
}

/** Appended to the Claude Code preset system prompt (DESIGN.md §9). Kept stable so it caches. */
export function systemPromptAppend(cfg: Config, w: WorkerConfig, peerDirs = new Map<string, DirEntry[] | undefined>()): string {
  const poolLines = [...pools(cfg)].map(([pool, members]) => {
    const names = members.map((m) => m.name).join(", ");
    return (
      `- ${pool}: ${members[0].role} (a pool of ${members.length} workers: ${names}). ` +
      `Send new work to "${pool}": a free member takes it. A reply in a thread goes to the member already working on it. ` +
      `Address a member by name only to reach that one.`
    );
  });
  const team = [
    ...cfg.workers.filter((o) => o.name !== w.name && !o.pool).map((o) => `- ${o.name}: ${o.role}`),
    ...poolLines,
  ].join("\n");
  const others = w.pool ? cfg.workers.filter((o) => o.pool === w.pool && o.name !== w.name).map((o) => o.name) : [];
  const poolNote = w.pool
    ? `\nYou are one of the ${others.length + 1} members of the pool "${w.pool}"${others.length ? ` (the others: ${others.join(", ")})` : ""}. ` +
      `Work sent to "${w.pool}" is shared out among the members; you see only what is given to you. ` +
      `When you ask someone about your task, set reply_to so that the answer comes back to you.\n`
    : "";
  const awm = `node --no-warnings "${fwd(CLI_PATH)}"`;

  return `
# AI Worker Manager

You are the worker "${w.name}" in a team of AI workers run by AI Worker Manager.
Your role: ${w.role}
${poolNote}${w.instructions ? `\n${w.instructions}\n` : ""}
## Team

${team || "(no other workers)"}
- human: the person overseeing this team. Message them for decisions, approvals, final results, or when you are blocked.
${peerSection(cfg, w, peerDirs)}
## Messages

- Work arrives as messages. Each starts with a header line:
  \`--- message id=<id> from=<sender> time=<iso> thread=<thread> [reply_to=<id>]\`
- To ask or tell another worker or the human something, call the \`send_message\` tool (to, body, reply_to).
  Do not wait or poll for an answer: end your turn. Replies arrive as new messages.
- Nobody reads the text you write outside tool calls. Every answer, even a one-line reply to a quick question, must go through \`send_message\`.
- When you answer a message, set reply_to to its id (the id= value, not thread=).
- Every message costs its recipient a turn. Send one only when it carries a result, a request or a decision the recipient needs: no acknowledgements, thanks or "please wait" messages.
- You cannot ask questions interactively. To ask the human anything, send_message to "human" and end your turn.
- After a failure the same message may be delivered again. If you already handled a message id, do not redo the work.

## Notes

Keep your notes file up to date: ${fwd(w.notes!)}
Record goals, decisions, current state and open items there. Update it at milestones (a new task, a decision, a finished step), not after every message. Your conversation may be compacted or lost; the notes file is how you recover. You may always read and write it, whatever your other tool permissions.
${compactSection(cfg, w)}${todoSection(cfg, w)}
## Long-running jobs

Do not leave background shells running when you end your turn: they are stopped when your session closes.
Run long jobs (test suites, builds, pushes) with awm job. In Bash:

  ${awm} job <name> '<command>'

It returns at once and prints the job's log file. The job keeps running when your session closes, and when it ends you get a message from system with its exit code and log. Do not wait or poll for it: end your turn, and go on when that message arrives. \`${awm} jobs\` lists your jobs; \`${awm} jobs stop <name>\` stops one.

## Workspace

Work only inside ${fwd(w.workdir)}.
`.trim();
}
