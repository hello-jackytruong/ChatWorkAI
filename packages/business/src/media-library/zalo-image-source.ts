import { zaloAccountMediaRepository } from "@chatbotx.io/database/repositories"
import type { ConversationMemberScope } from "../conversation/member-scope"
import { zaloAccountMessageRecallService } from "../zalo-account/message-recall.service"

export type ZaloLibraryImageScope = {
  workspaceId: string
  accountId: string
  conversationId: string
  scope?: ConversationMemberScope
}

export type ZaloLibraryImageTarget = {
  messageId: string
  createdAt: Date
  attachmentId: string
}

export const zaloLibraryImagePrefix = (workspaceId: string) =>
  `public/space/${workspaceId}/media-library/zalo-inbox/`

const PHOTO_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"])

export async function resolveZaloLibraryImage(
  input: ZaloLibraryImageScope,
  target: ZaloLibraryImageTarget,
) {
  const { workspaceId, accountId, conversationId } = input
  const pointer = {
    workspaceId,
    messageId: target.messageId,
    messageCreatedAt: target.createdAt,
  }
  const { message, target: providerTarget } =
    await zaloAccountMessageRecallService.resolveTarget({
      ...input,
      ...pointer,
    })
  const attachment = message.attachments.find(
    (item) =>
      item.id === target.attachmentId &&
      item.fileType === "image" &&
      item.workspaceId === workspaceId &&
      item.conversationId === conversationId &&
      item.messageId === target.messageId &&
      item.messageCreatedAt.getTime() === target.createdAt.getTime(),
  )
  const attributes = message.contentAttributes?.zaloAccount as
    | { inlineGif?: unknown; richContent?: { kind?: string } }
    | undefined
  if (
    !attachment ||
    message.deletedAt ||
    attributes?.inlineGif ||
    attributes?.richContent?.kind === "sticker"
  ) {
    return
  }

  const archive = await zaloAccountMediaRepository.list({
    workspaceId,
    accountId,
    attachmentIds: [attachment.id],
    conversationIds: [conversationId],
    messageIds: [message.id],
    ownerKind: "message",
    limit: 12,
  })
  const original = archive.find(
    ({ reference, asset }) =>
      reference.role === "original" &&
      reference.messageCreatedAt?.getTime() === target.createdAt.getTime() &&
      asset.kind === "image" &&
      asset.state === "stored" &&
      asset.deletionPhase === "active" &&
      asset.objectKey?.startsWith(
        `workspace/${workspaceId}/zalo-account/${accountId}/`,
      ) &&
      !asset.objectKey.includes(".."),
  )?.asset
  const path = original?.objectKey ?? attachment.originPath
  const mimeType = original?.mimeType ?? attachment.mimeType
  if (
    !PHOTO_MIME_TYPES.has(mimeType) ||
    path.includes("..") ||
    !(
      original?.objectKey ||
      path.startsWith(`workspaces/${workspaceId}/`) ||
      path.startsWith(`public/space/${workspaceId}/`)
    )
  ) {
    return
  }
  return {
    path,
    message,
    providerTarget,
    mimeType,
    size: original?.size ?? attachment.size,
    name: original?.fileName ?? attachment.name ?? `image-${attachment.id}`,
  }
}
