"use client"

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@chatbotx.io/ui/components/ui/avatar"
import { UsersRoundIcon } from "lucide-react"
import { useKnownZaloGroupIdentities } from "../queries/use-group-identities"

export function ZaloGroupAvatar({
  workspaceId,
  group,
}: {
  workspaceId: string
  group: { accountId: string; groupId: string; conversationId: string }
}) {
  const identities = useKnownZaloGroupIdentities(workspaceId, group)
  const images = Object.values(identities ?? {})
    .filter(({ identity }) => identity.avatarUrl)
    .slice(-4)

  if (images.length < 2) {
    return (
      <Avatar className="size-10">
        <AvatarImage alt="" src={images[0]?.identity.avatarUrl} />
        <AvatarFallback>
          <UsersRoundIcon aria-hidden className="size-5" />
        </AvatarFallback>
      </Avatar>
    )
  }

  return (
    <div
      aria-hidden
      className="grid size-10 shrink-0 grid-cols-2 gap-px overflow-hidden rounded-full"
    >
      {images.map(({ identity }) => (
        <Avatar
          className="size-full min-h-0 min-w-0 rounded-none"
          key={identity.uid}
        >
          <AvatarImage
            alt=""
            className="object-cover"
            src={identity.avatarUrl}
          />
          <AvatarFallback className="rounded-none text-xs">
            {identity.name?.slice(0, 1)}
          </AvatarFallback>
        </Avatar>
      ))}
    </div>
  )
}
