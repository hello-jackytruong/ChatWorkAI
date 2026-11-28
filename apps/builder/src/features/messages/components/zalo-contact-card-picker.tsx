"use client"

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@chatbotx.io/ui/components/ui/avatar"
import { Button } from "@chatbotx.io/ui/components/ui/button"
import { Input } from "@chatbotx.io/ui/components/ui/input"
import { Label } from "@chatbotx.io/ui/components/ui/label"
import { useDebouncedCallback } from "@chatbotx.io/ui/hooks/use-debounced-callback"
import { useInfiniteQuery } from "@tanstack/react-query"
import { useTranslations } from "next-intl"
import { useId, useState } from "react"
import { listZaloComposerContactCardsAction } from "../actions/zalo-composer-capability.action"
import type { ZaloComposerContent } from "../schema/mutation"

type Props = {
  workspaceId: string
  conversationId: string
  inboxId: string
  onCancel: () => void
  onSend: (content: ZaloComposerContent) => boolean
}

export function ZaloContactCardPicker(props: Props) {
  return (
    <ContactCardDirectory
      {...props}
      key={`${props.workspaceId}:${props.conversationId}:${props.inboxId}`}
    />
  )
}

function ContactCardDirectory({
  workspaceId,
  conversationId,
  inboxId,
  onCancel,
  onSend,
}: Props) {
  const t = useTranslations()
  const inputId = useId()
  const [input, setInput] = useState("")
  const [query, setQuery] = useState("")
  const [selectedUid, setSelectedUid] = useState<string>()
  const applyQuery = useDebouncedCallback(setQuery, 250)
  const waiting = input.trim() !== query
  const directory = useInfiniteQuery({
    queryKey: [
      "zalo-contact-card-directory",
      workspaceId,
      conversationId,
      inboxId,
      query,
    ],
    staleTime: 60_000,
    retry: false,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const response = await listZaloComposerContactCardsAction(
        workspaceId,
        conversationId,
        { inboxId, query, ...(pageParam && { cursor: pageParam }) },
      )
      signal.throwIfAborted()
      if (!response?.data) {
        throw new Error("Zalo Account contact directory unavailable")
      }
      return response.data
    },
    getNextPageParam: (page) => page.nextCursor,
  })
  const contacts = waiting
    ? []
    : (directory.data?.pages.flatMap((page) => page.contacts) ?? [])
  const selected = contacts.find(({ uid }) => uid === selectedUid)

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Label htmlFor={inputId}>{t("actions.search")}</Label>
      <Input
        id={inputId}
        maxLength={100}
        onChange={(event) => {
          const value = event.currentTarget.value
          setSelectedUid(undefined)
          setInput(value)
          applyQuery(value.trim())
        }}
        type="search"
        value={input}
      />
      {(waiting || directory.isPending) && (
        <p role="status">{t("contacts.search.searching")}</p>
      )}
      {!waiting && directory.isError && (
        <div className="flex items-center gap-2">
          <p role="status">{t("contacts.search.error")}</p>
          <Button
            onClick={() => directory.refetch()}
            size="sm"
            type="button"
            variant="secondary"
          >
            {t("actions.retry")}
          </Button>
        </div>
      )}
      {!(
        waiting ||
        directory.isPending ||
        directory.isError ||
        contacts.length
      ) && <p role="status">{t("contacts.search.empty")}</p>}
      {contacts.length > 0 && (
        <ul className="max-h-48 overflow-y-auto">
          {contacts.map((contact) => (
            <li key={contact.uid}>
              <Button
                aria-label={
                  contact.name
                    ? `${contact.name} (${contact.uid})`
                    : contact.uid
                }
                aria-pressed={selectedUid === contact.uid}
                className="w-full justify-start"
                onClick={() => setSelectedUid(contact.uid)}
                size="sm"
                type="button"
                variant={selectedUid === contact.uid ? "secondary" : "ghost"}
              >
                <Avatar aria-hidden className="size-5">
                  <AvatarImage src={contact.avatarUrl ?? undefined} />
                  <AvatarFallback>
                    {contact.name?.slice(0, 1).toUpperCase() ?? "?"}
                  </AvatarFallback>
                </Avatar>
                {contact.name && (
                  <span className="truncate">{contact.name}</span>
                )}
                <span className="truncate text-muted-foreground text-xs">
                  {contact.uid}
                </span>
              </Button>
            </li>
          ))}
        </ul>
      )}
      {!waiting && directory.hasNextPage && (
        <Button
          disabled={directory.isFetchingNextPage}
          onClick={() => directory.fetchNextPage({ cancelRefetch: false })}
          size="sm"
          type="button"
          variant="secondary"
        >
          {t("actions.loadMore")}
        </Button>
      )}
      <div className="flex flex-wrap justify-end gap-1.5">
        <Button onClick={onCancel} size="sm" type="button" variant="ghost">
          {t("actions.cancel")}
        </Button>
        <Button
          disabled={!selected}
          onClick={() => {
            if (selected) {
              onSend({
                zaloAccountContent: {
                  kind: "contactCard",
                  userId: selected.uid,
                },
              })
            }
          }}
          size="sm"
          type="button"
        >
          {t("actions.send")}
        </Button>
      </div>
    </div>
  )
}
