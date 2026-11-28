"use client"

import { format } from "date-fns"
import type { ReactNode } from "react"
import type { ZaloProfileTarget } from "@/features/zalo-accounts/components/zalo-profile-details"
import { zaloMessageLabel } from "../lib/zalo-message-label"
import type { MessageResourceWithRelations } from "../schema/resource"
import { MessageBubble } from "./message-bubble"
import { ZaloImageGallery } from "./zalo-image-gallery"
import {
  type ZaloInboxPresentation,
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
}: {
  items: Message[]
  highlightedId?: string
  renderActions?: (message: Message) => ReactNode
  renderEvidence?: (message: Message) => ReactNode
  profileScope?: Omit<ZaloProfileTarget, "memberUid">
  presentation?: ZaloInboxPresentation
  onViewSaved?: (message: Message) => void
}) {
  const first = items[0]
  if (!first) {
    return null
  }
  const direction = first.messageType === "outgoing" ? "right" : "left"
  const captions = items.filter(
    (message) =>
      !(message.deletedAt || zaloMessageLabel(message)) && message.text?.trim(),
  )
  const createdAt = new Date(items.at(-1)?.createdAt ?? first.createdAt)

  return (
    <MessageBubble className="group" variant={direction}>
      {presentation?.sender && (
        <ZaloSenderAvatar
          profileScope={profileScope}
          sender={presentation.sender}
          show={presentation.groupStart}
        />
      )}
      <div className="flex w-80 min-w-0 max-w-[84%] flex-col gap-1">
        {presentation?.groupStart && presentation.sender && (
          <ZaloSenderName
            profileScope={profileScope}
            sender={presentation.sender}
          />
        )}
        <ZaloImageGallery
          caption={
            captions.length > 0 &&
            captions.map((message) => (
              <p
                className="wrap-break-word whitespace-pre-wrap"
                key={message.id}
              >
                {message.text}
              </p>
            ))
          }
          highlightedId={highlightedId}
          items={items}
          onViewSaved={onViewSaved}
          renderActions={renderActions}
          renderEvidence={renderEvidence}
          timestamp={
            (presentation?.groupEnd ?? true) && (
              <time
                className="text-muted-foreground text-xs"
                dateTime={createdAt.toISOString()}
                suppressHydrationWarning
              >
                {format(createdAt, "HH:mm")}
              </time>
            )
          }
        />
      </div>
    </MessageBubble>
  )
}
