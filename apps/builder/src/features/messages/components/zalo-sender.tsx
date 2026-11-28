"use client"

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@chatbotx.io/ui/components/ui/avatar"
import type { ZaloProfileTarget } from "@/features/zalo-accounts/components/zalo-profile-details"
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
    sender.isGroup && (
      <span className="wrap-anywhere text-muted-foreground text-xs">
        <ZaloMemberIdentity
          name={sender.name}
          profileTarget={
            profileScope && { ...profileScope, memberUid: sender.uid }
          }
          uid={sender.uid}
        />
      </span>
    )
  )
}
