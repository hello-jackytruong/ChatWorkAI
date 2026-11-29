"use client"

import { cn } from "@chatbotx.io/ui/lib/utils"
import type { ReactNode } from "react"
import type { ZaloProfileTarget } from "@/features/zalo-accounts/components/zalo-profile-details"
import { zaloMessageLabel } from "../lib/zalo-message-label"
import type { MessageResourceWithRelations } from "../schema/resource"
import { MessageBubble } from "./message-bubble"
import { ZaloEmojiText } from "./zalo-emoji-text"
import {
  type RenderZaloGalleryActions,
  type SaveZaloGalleryImages,
  ZaloImageGallery,
} from "./zalo-image-gallery"
import {
  type ZaloInboxPresentation,
  ZaloMessageTime,
  ZaloSenderAvatar,
  ZaloSenderName,
} from "./zalo-sender"

type Message = MessageResourceWithRelations

export function ZaloAlbumBubble({
  items,
  highlightedId,
  renderActions,
  renderEvidence,
  profileScope,
  presentation,
  onViewSaved,
  saveImages,
}: {
  items: Message[]
  highlightedId?: string
  renderActions?: RenderZaloGalleryActions
  renderEvidence?: (message: Message) => ReactNode
  profileScope?: Omit<ZaloProfileTarget, "memberUid">
  presentation?: ZaloInboxPresentation
  onViewSaved?: (message: Message) => void
  saveImages?: SaveZaloGalleryImages
}) {
  const first = items[0]
  if (!first) {
    return null
  }
  const direction = first.messageType === "outgoing" ? "right" : "left"
  const captions = [
    ...new Set(
      items.flatMap((message) => {
        const text = message.text?.trim()
        return text && !(message.deletedAt || zaloMessageLabel(message))
          ? [text]
          : []
      }),
    ),
  ]
  const createdAt = new Date(
    Math.max(...items.map((message) => new Date(message.createdAt).getTime())),
  )

  const timePresentation = presentation ?? {
    groupStart: true,
    groupEnd: true,
    showDelivery: false,
  }
  const timestamp = (
    <ZaloMessageTime
      createdAt={createdAt}
      direction={direction}
      presentation={timePresentation}
    />
  )

  return (
    <MessageBubble className="group" variant={direction}>
      {presentation?.sender && (
        <ZaloSenderAvatar
          profileScope={profileScope}
          sender={presentation.sender}
          show={presentation.groupStart}
        />
      )}
      <div
        className={cn(
          "relative flex w-72 min-w-0 max-w-[84%] flex-col gap-1",
          direction === "right" && "items-end",
        )}
      >
        {presentation?.groupStart && presentation.sender?.isGroup && (
          <ZaloSenderName
            profileScope={profileScope}
            sender={presentation.sender}
          />
        )}
        <ZaloImageGallery
          caption={
            captions.length > 0 &&
            captions.map((caption) => (
              <p className="wrap-break-word whitespace-pre-wrap" key={caption}>
                <ZaloEmojiText text={caption} />
              </p>
            ))
          }
          highlightedId={highlightedId}
          items={items}
          onViewSaved={onViewSaved}
          renderActions={renderActions}
          renderEvidence={renderEvidence}
          saveImages={saveImages}
          timestamp={timePresentation.groupEnd ? timestamp : undefined}
        />
        {!timePresentation.groupEnd && timestamp}
      </div>
    </MessageBubble>
  )
}
