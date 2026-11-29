import { conversationService, messageService } from "@chatbotx.io/business"
import {
  notFoundException,
  validationException,
} from "@chatbotx.io/business/errors"
import { projectZaloAccountRetainedMessage } from "@chatbotx.io/business/zalo-account/message-projection"
import { zodBigintIdAsString } from "@chatbotx.io/utils"
import { z } from "zod"
import {
  isoInstant,
  validRange,
} from "@/features/analytics/schema/workspace-conversations"
import { decodeCursor, encodeCursor } from "@/lib/pagination/cursor-pagination"

const dateFilteredMessageInput = z
  .strictObject({
    contact_id: zodBigintIdAsString(),
    from: isoInstant.optional(),
    to: isoInstant.optional(),
    cursor: z.string().min(1).max(400).optional(),
    limit: z.int().min(1).max(50).default(20),
  })
  .refine(({ from, to }) => {
    if (from && to) {
      return validRange(from, to)
    }
    return Boolean(from || to)
  })

export const workspaceToolRequest = z.strictObject({
  workspace_id: zodBigintIdAsString(),
  user_id: z.string().min(1).max(128),
  agent_id: zodBigintIdAsString(),
  run_id: z.uuid(),
  tool: z.literal("list_contact_messages"),
  arguments: dateFilteredMessageInput,
})

export async function readWorkspaceContactMessages(
  workspaceId: string,
  args: z.infer<typeof dateFilteredMessageInput>,
) {
  const conversation = await conversationService.findDMByContact({
    workspaceId,
    contactId: args.contact_id,
  })
  if (!conversation) {
    throw notFoundException("Contact conversation not found")
  }
  const since = args.from ? new Date(args.from) : null
  const until = args.to ? new Date(args.to) : null
  const cursor = decodeCursor(args.cursor)
  if (
    args.cursor &&
    (cursor?.direction !== "prev" ||
      (since && cursor.createdAt < since) ||
      (until && cursor.createdAt >= until))
  ) {
    throw validationException(
      "cursor",
      "Invalid message cursor for the requested range.",
    )
  }
  const firstCursor = until ? { createdAt: until, id: "" } : undefined
  const page = await messageService.listForConversation({
    workspaceId,
    conversationId: conversation.id,
    limit: args.limit,
    cursor: cursor
      ? { createdAt: cursor.createdAt, id: cursor.id }
      : firstCursor,
  })
  const included = page.data.filter(
    (message) => !since || message.createdAt >= since,
  )
  const nextCursor =
    page.nextCursor && included.length === page.data.length
      ? encodeCursor({
          direction: "prev",
          id: page.nextCursor.id,
          createdAt: page.nextCursor.createdAt,
        })
      : null
  return {
    conversationId: conversation.id,
    messages: included
      .filter(
        (message) => !message.deletedAt && message.messageType !== "activity",
      )
      .map((message) => ({
        id: message.id,
        createdAt: message.createdAt.toISOString(),
        senderType: message.senderType,
        text:
          projectZaloAccountRetainedMessage(message).text?.slice(0, 1000) ??
          null,
      })),
    nextCursor,
    truncated: nextCursor !== null,
  }
}
