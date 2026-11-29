"use client"

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@chatbotx.io/ui/components/ui/avatar"
import { UsersRoundIcon } from "lucide-react"

const firstLetter = /\p{L}\p{M}*/u

export function ZaloGroupProfileAvatar({
  name,
  src,
  className,
  fallbackClassName,
}: {
  name?: string | null
  src?: string | null
  className?: string
  fallbackClassName?: string
}) {
  const initial = name?.normalize().match(firstLetter)?.[0].toUpperCase()
  return (
    <Avatar className={className}>
      <AvatarImage alt="" className="object-cover" src={src ?? undefined} />
      <AvatarFallback aria-hidden className={fallbackClassName}>
        {initial ?? <UsersRoundIcon aria-hidden className="size-1/2" />}
      </AvatarFallback>
    </Avatar>
  )
}
