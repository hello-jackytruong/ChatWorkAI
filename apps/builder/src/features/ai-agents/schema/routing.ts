import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"

const id = zodBigintIdAsString()

export const agentRoutingInput = z
  .object({
    target: z
      .enum(["default", "javis", "inbox"])
      .describe(
        "Assignment to change: workspace default, Javis default, or a specific inbox.",
      ),
    agentId: id
      .nullish()
      .describe(
        "AI agent ID from aiAgents.list. Omit it or pass null to clear the assignment.",
      ),
    inboxId: id
      .optional()
      .describe(
        "Inbox ID from aiAgents.routing. Required when target is inbox.",
      ),
  })
  .refine(
    (input) =>
      input.target === "inbox" ? Boolean(input.inboxId) : !input.inboxId,
    {
      path: ["inboxId"],
      message: "Supply inboxId only for an inbox assignment.",
    },
  )

export const agentRoutingView = z.object({
  defaultAgentId: id.nullable(),
  javisAgentId: id.nullable(),
  agents: z.array(
    z.object({ id, name: z.string(), javisModel: z.string().nullable() }),
  ),
  inboxes: z.array(
    z.object({
      id,
      channel: z.string(),
      name: z.string(),
      autoReplyAgentId: id.nullable(),
    }),
  ),
})
