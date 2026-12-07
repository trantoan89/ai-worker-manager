import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { AWM_SERVER, type Config } from "./config.ts";
import { sendMessage } from "./messages.ts";
import type { Store } from "./store.ts";

export const SEND_MESSAGE_TOOL = `mcp__${AWM_SERVER}__send_message`;

/**
 * One server per worker: the handler is not told which session called it, so
 * the worker's name is captured here (DESIGN.md §9).
 */
export function awmServer(store: Store, cfg: Config, worker: string, onSent: (to: string) => void) {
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
    ],
  });
}
