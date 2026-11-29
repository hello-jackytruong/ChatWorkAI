"use client"

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@chatbotx.io/ui/components/ui/avatar"
import { cn } from "@chatbotx.io/ui/lib/utils"
import { format } from "date-fns"
import type { ZaloProfileTarget } from "@/features/zalo-accounts/components/zalo-profile-details"
import { zaloBubbleDetailsClass } from "./message-bubble"
import { ZaloMemberIdentity } from "./zalo-member-identity"

type Sender = {
  uid: string
  name?: string
  avatar?: string | null
  isGroup: boolean
}
type ProfileScope = Omit<ZaloProfileTarget, "memberUid">

export type ZaloInboxPresentation = {
  sender?: Sender
  groupStart: boolean
  groupEnd: boolean
  showDelivery: boolean
  shortTimestamp?: string
  timestamp?: string
}

export function ZaloSenderAvatar({
  sender,
  profileScope,
  show,
}: {
  sender: Sender
  profileScope?: ProfileScope
  show: boolean
}) {
  if (!show) {
    return <div aria-hidden className="size-7 shrink-0" />
  }
  const avatar = (
    <Avatar aria-hidden className="size-7">
      <AvatarImage alt="" src={sender.avatar ?? undefined} />
      <AvatarFallback>
        {Array.from(sender.name || sender.uid)[0]?.toUpperCase()}
      </AvatarFallback>
    </Avatar>
  )
  return (
    <span className="mt-1 shrink-0 self-start">
      {sender.isGroup ? (
        <ZaloMemberIdentity
          ariaLabel={sender.name || sender.uid}
          name={sender.name}
          profileTarget={
            profileScope && { ...profileScope, memberUid: sender.uid }
          }
          uid={sender.uid}
        >
          {avatar}
        </ZaloMemberIdentity>
      ) : (
        avatar
      )}
    </span>
  )
}

export function ZaloSenderName({
  sender,
  profileScope,
}: {
  sender: Sender
  profileScope?: ProfileScope
}) {
  return (
    <span className="wrap-anywhere text-muted-foreground text-xs">
      {sender.isGroup ? (
        <ZaloMemberIdentity
          name={sender.name}
          profileTarget={
            profileScope && { ...profileScope, memberUid: sender.uid }
          }
          uid={sender.uid}
        />
      ) : (
        sender.name
      )}
    </span>
  )
}

export function ZaloMessageTime({
  createdAt,
  direction,
  presentation,
}: {
  createdAt: Date
  direction: "left" | "right"
  presentation: ZaloInboxPresentation
}) {
  const messageDetails = [presentation.sender?.name, presentation.timestamp]
    .filter(Boolean)
    .join(" · ")
  return (
    <time
      className={cn(
        "whitespace-nowrap text-muted-foreground text-xs",
        !presentation.groupEnd && "absolute inset-x-0 top-full z-10",
      )}
      dateTime={createdAt.toISOString()}
      suppressHydrationWarning
    >
      {presentation.groupEnd &&
        (presentation.shortTimestamp ?? format(createdAt, "HH:mm"))}
      <span
        className={cn(
          "pointer-events-none absolute z-10 max-w-[min(18rem,70vw)] truncate rounded border bg-popover px-1.5 py-0.5",
          direction === "right" ? "end-0" : "start-0",
          zaloBubbleDetailsClass,
          "pointer-coarse:hidden",
        )}
      >
        {messageDetails}
      </span>
    </time>
  )
}
