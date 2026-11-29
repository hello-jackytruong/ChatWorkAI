import {
  createMessageRepository,
  type MessageEvidenceQuery,
} from "@chatbotx.io/database/repositories"
import { contactInboxService } from "../contact-inbox/service"
import { zaloAccountMessageRecallService } from "../zalo-account/message-recall.service"

const attributes = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {}
const excerpt = (value: unknown, limit: number) =>
  typeof value === "string" ? value.slice(0, limit) : null

function readQuote(zalo: Record<string, unknown>) {
  if (zalo.retainedQuote) {
    return { recalled: true, text: null, senderName: null }
  }
  const quote = attributes(zalo.quote ?? attributes(zalo.group).quote)
  if (!Object.keys(quote).length) {
    return null
  }
  return {
    recalled: false,
    text: excerpt(quote.text, 300),
    senderName: excerpt(quote.senderName, 255),
  }
}

export async function listMessageEvidence(input: MessageEvidenceQuery) {
  const repository = await createMessageRepository()
  const rows = await repository.listEvidence({
    ...input,
    limit: input.limit + 1,
  })
  const page = rows.slice(0, input.limit)
  const [safe, inboxes] = await Promise.all([
    zaloAccountMessageRecallService.projectMessagesForRead({
      workspaceId: input.workspaceId,
      messages: page,
    }),
    page.length
      ? contactInboxService.findManyByIds({
          workspaceId: input.workspaceId,
          ids: [...new Set(page.map((row) => row.contactInboxId))],
        })
      : [],
  ])
  const byInbox = new Map(inboxes.map((inbox) => [inbox.id, inbox]))
  const last = page.at(-1)
  return {
    messages: safe.map((row) => {
      const inbox = byInbox.get(row.contactInboxId)
      const zalo = attributes(row.contentAttributes?.zaloAccount)
      const lifecycle = attributes(zalo.lifecycle)
      const recalled = Boolean(lifecycle.recalled)
      const hidden = Boolean(row.deletedAt || lifecycle.localHiddenAt)
      return {
        messageId: row.id,
        conversationId: row.conversationId,
        contactInboxId: row.contactInboxId,
        contactId: inbox?.contactId ?? null,
        inboxId: inbox?.inboxId ?? null,
        channel: inbox?.channel ?? null,
        senderName:
          excerpt(zalo.senderName ?? attributes(zalo.group).senderName, 255) ??
          (row.senderType === "contact"
            ? (inbox?.contact?.fullName ?? null)
            : null),
        quote: hidden || recalled ? null : readQuote(zalo),
        contactName: inbox?.contact?.fullName ?? null,
        senderId: row.senderId,
        senderType: row.senderType,
        direction: row.messageType,
        createdAt: row.createdAtExact,
        recalled,
        hidden,
        text: hidden || recalled ? null : (row.text?.slice(0, 1000) ?? null),
        attachmentTypes:
          hidden || recalled
            ? []
            : [...new Set(row.attachments.map((file) => file.fileType))],
        parentId: hidden || recalled ? null : row.parentId,
      }
    }),
    next:
      rows.length > input.limit && last
        ? { id: last.id, createdAt: last.createdAtExact }
        : null,
  }
}
