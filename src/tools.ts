import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { AWM_SERVER, selfCompactFor, type Config } from "./config.ts";
import { sendMessage } from "./messages.ts";
import { requestSelfCompact } from "./self-compact.ts";
import type { Store } from "./store.ts";

export const SEND_MESSAGE_TOOL = `mcp__${AWM_SERVER}__send_message`;
export const COMPACT_TOOL = `mcp__${AWM_SERVER}__compact_context`;

/**
 * One server per worker: the handler is not told which session called it, so
 * the worker's name is captured here (DESIGN.md §9).
 */
export function awmServer(store: Store, cfg: Config, worker: string, onSent: (to: string) => void) {
  const self = cfg.workers.find((w) => w.name === worker);
  return createSdkMcpServer({
    name: AWM_SERVER,
    version: "1.0.0",
    tools: [
      tool(
        "send_message",
        "Send a message to another worker or to the human. Returns the new message id. " +
          "Set reply_to to the id of the message you are answering. Do not wait for a reply: end your turn; replies arrive as new messages.",
        {
          to: z.string().describe('Recipient: a worker name, "human", or "<machine>/<worker>" for a worker on another machine'),
          body: z.string().describe("Message text"),
          reply_to: z.string().optional().describe("Id of the message being answered"),
        },
        async (args) => {
          const r = sendMessage(store, cfg, { from: worker, to: args.to, body: args.body, replyTo: args.reply_to });
          if (!r.ok) return { content: [{ type: "text", text: `Error: ${r.error}` }], isError: true };
          onSent(args.to);
          return { content: [{ type: "text", text: `Sent. message id=${r.id}` }] };
        },
      ),
      // Only for a worker that may compact itself (`selfCompact`, DESIGN.md §7). Settings are read at each call: `awm self-compact off` may come meanwhile.
      ...(self && selfCompactFor(cfg, self).enabled
        ? [
            tool(
              "compact_context",
              "Compact your own conversation: it is replaced by a summary once your turn ends. Update your notes file first, call this last, then end your turn.",
              {
                keep: z.string().optional().describe("What the summary must keep, e.g. the open task, decisions, file paths, ids of messages still to answer"),
                next: z.string().optional().describe("If you have work left: what to go on with. You get it as a message right after the compaction. Without it you stop until new mail arrives"),
              },
              async (args) => {
                const r = requestSelfCompact(store, selfCompactFor(cfg, self), worker, args);
                if (!r.ok) return { content: [{ type: "text", text: `Error: ${r.error}` }], isError: true };
                return { content: [{ type: "text", text: r.text }] };
              },
            ),
          ]
        : []),
    ],
  });
}
