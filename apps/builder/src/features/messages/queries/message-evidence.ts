import { messageService } from "@chatbotx.io/business"
import { validationException } from "@chatbotx.io/business/errors"
import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"

const boundary = z.object({
  createdAt: z.iso.datetime(),
  id: zodBigintIdAsString(),
})
const cursorSchema = z.object({ scope: z.string(), before: boundary })
export async function readMessageEvidence(options: {
  workspaceId: string
  conversationId?: string
  from?: string
  to?: string
  limit: number
  cursor?: string
}) {
  const { cursor, ...input } = options
  const scope = JSON.stringify([
    input.workspaceId,
    input.conversationId ?? null,
    input.from ?? null,
    input.to ?? null,
  ])
  let before: z.infer<typeof boundary> | undefined
  if (cursor) {
    try {
      const page = cursorSchema.parse(
        JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
      )
      if (page.scope === scope) {
        before = page.before
      }
    } catch {
      // A cursor is a routing hint. Never return its contents to the caller.
    }
    if (!before) {
      throw validationException(
        "cursor",
        "Invalid cursor for this message query.",
      )
    }
  }
  const page = await messageService.listEvidence({ ...input, before })
  return {
    messages: page.messages,
    nextCursor: page.next
      ? Buffer.from(JSON.stringify({ scope, before: page.next })).toString(
          "base64url",
        )
      : null,
    truncated: Boolean(page.next),
  }
}
