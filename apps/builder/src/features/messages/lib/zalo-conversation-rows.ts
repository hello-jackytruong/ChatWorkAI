import { parseZaloAccountSourceId } from "@chatbotx.io/business/zalo-account/message-projection"
import { zaloAccountAlbumSchema } from "@chatbotx.io/sdk"
import { getZaloGroupMessage } from "@/features/zalo-accounts/lib/group-content"
import type { MessageResourceWithRelations } from "../schema/resource"
import { zaloMessageLabel } from "./zalo-message-label"
import { getZaloAccountAttributes } from "./zalo-rich-message"

type Message = MessageResourceWithRelations
export type ZaloConversationRow = {
  id: string
  items: Message[]
  album?: Array<{ index: number; message: Message }>
}

function albumItem(message: Message, zaloInboxes: ReadonlySet<string>) {
  if (!zaloInboxes.has(message.contactInboxId)) {
    return
  }
  const source = parseZaloAccountSourceId(message.sourceId)
  const attrs = getZaloAccountAttributes(message.contentAttributes)
  if (!(source && attrs && typeof attrs === "object" && "album" in attrs)) {
    return
  }
  const data = zaloAccountAlbumSchema.safeParse(attrs.album).data
  const redacted = Boolean(message.deletedAt || zaloMessageLabel(message))
  const image =
    message.attachments?.length === 1 &&
    message.attachments[0]?.fileType === "image"
  if (!(data && (image || redacted))) {
    return
  }
  const group = getZaloGroupMessage(message.contentAttributes)
  const groupSenderRequired =
    source.threadType === "group" && message.messageType === "incoming"
  const senderId =
    groupSenderRequired && group?.threadId === source.threadId && !group.isSelf
      ? group.senderId
      : undefined
  const key = JSON.stringify([
    message.workspaceId,
    message.conversationId,
    message.contactInboxId,
    source.accountId,
    source.threadType,
    source.threadId,
    message.messageType,
    data.layoutId,
    data.itemCount,
  ])
  return {
    key,
    index: data.index,
    groupSenderRequired,
    senderId,
    redacted,
    providerKey: JSON.stringify([
      message.workspaceId,
      message.conversationId,
      message.contactInboxId,
      source,
      message.messageType,
      senderId,
    ]),
  }
}

export function buildZaloConversationRows(
  messages: readonly Message[],
  zaloInboxes: ReadonlySet<string>,
): ZaloConversationRow[] {
  const rows: ZaloConversationRow[] = []
  const albums = new Map<string, NonNullable<ZaloConversationRow["album"]>>()
  const candidates = new Map<string, Set<string>>()
  const providerRows = new Map<string, Message>()
  const parsed = messages.map((message) => {
    const album = albumItem(message, zaloInboxes)
    if (album && (album.redacted || !providerRows.has(album.providerKey))) {
      providerRows.set(album.providerKey, message)
    }
    if (album?.senderId) {
      const senders = candidates.get(album.key) ?? new Set<string>()
      senders.add(album.senderId)
      candidates.set(album.key, senders)
    }
    return { message, album }
  })
  const seen = new Set<string>()
  for (const { message, album } of parsed) {
    if (
      seen.has(message.id) ||
      (album && providerRows.get(album.providerKey) !== message)
    ) {
      continue
    }
    seen.add(message.id)
    if (!album) {
      rows.push({ id: message.id, items: [message] })
      continue
    }
    const senders = candidates.get(album.key)
    const soleSender = senders?.size === 1 ? Array.from(senders)[0] : undefined
    const senderId = album.senderId ?? (album.redacted ? soleSender : undefined)
    if (album.groupSenderRequired && !senderId) {
      rows.push({ id: message.id, items: [message] })
      continue
    }
    const scopedKey = JSON.stringify([album.key, senderId ?? null])
    const row = albums.get(scopedKey)
    if (row?.some(({ index }) => index === album.index)) {
      rows.push({ id: message.id, items: [message] })
    } else if (row) {
      row.push({ index: album.index, message })
    } else {
      const items = [{ index: album.index, message }]
      albums.set(scopedKey, items)
      rows.push({ id: scopedKey, items: [], album: items })
    }
  }
  return rows.map((row) => {
    if (!row.album) {
      return row
    }
    row.album.sort((a, b) => a.index - b.index)
    return { ...row, items: row.album.map(({ message }) => message) }
  })
}
