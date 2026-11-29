import { zaloAccountService } from "@chatbotx.io/business/zalo-account"
import type { ContactInboxModel } from "@chatbotx.io/database/types"
import { sha256Hex } from "@chatbotx.io/utils/crypto"

export async function recipientBinding(
  workspaceId: string,
  conversationId: string,
  inbox: ContactInboxModel,
) {
  const account =
    inbox.channel === "zaloAccount"
      ? await zaloAccountService.findByInboxId({
          workspaceId,
          inboxId: inbox.inboxId,
        })
      : null
  // A reconnect or identity correction can change the real recipient while
  // retaining the ContactInbox primary key. Pin that binding when drafting.
  const version = await sha256Hex(
    JSON.stringify([
      workspaceId,
      conversationId,
      inbox.id,
      inbox.contactId,
      inbox.inboxId,
      inbox.channel,
      inbox.sourceId,
      account?.id ?? null,
    ]),
  )
  return { accountId: account?.id, version }
}

export function confirmedChannelReceipt(result: {
  messageIds: string[]
  delivery?: string
  remainingUnknown?: boolean
}): string | undefined {
  if (result.remainingUnknown || result.delivery === "partial") {
    return
  }
  const receipt = result.messageIds[0]
  if (receipt) {
    return receipt.slice(0, 200)
  }
  return result.delivery === "accepted_without_id"
    ? "accepted_without_id"
    : undefined
}
