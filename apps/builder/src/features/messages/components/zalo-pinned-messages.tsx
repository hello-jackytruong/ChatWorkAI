"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"
import { useQuery } from "@tanstack/react-query"
import { PinIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { listZaloGroupInboxPinnedMessagesAction } from "@/features/zalo-accounts/actions/group-inbox.action"

type Pin = { messageId: string; preview: string | null }

export function ZaloPinnedMessagesStrip({
  items,
  partial,
  canSelect,
  previewFor,
  onSelect,
}: {
  items: Pin[]
  partial?: boolean
  canSelect?: (messageId: string) => boolean
  previewFor?: (messageId: string) => string | undefined
  onSelect?: (messageId: string) => boolean
}) {
  const t = useTranslations("zaloAccount")
  const [first, ...more] = items
  if (!first) {
    return partial ? (
      <p className="my-2 rounded-lg border bg-card px-3 py-2 text-muted-foreground text-xs">
        {t("pinnedMessages.partial")}
      </p>
    ) : null
  }

  const preview = (pin: Pin) =>
    pin.preview ?? previewFor?.(pin.messageId) ?? t("quote.unavailable")

  return (
    <section
      aria-label={t("pinnedMessages.title")}
      className="my-2 shrink-0 rounded-lg border bg-card text-card-foreground shadow-xs"
    >
      <details className="group/pins">
        <summary className="flex cursor-pointer list-none items-center gap-3 rounded-lg px-3 py-2 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <PinIcon aria-hidden className="size-4 shrink-0 text-primary" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="font-medium text-xs">
              {t("pinnedMessages.title")}
            </span>
            <span className="truncate text-muted-foreground text-sm">
              {preview(first)}
            </span>
          </span>
          {more.length > 0 && (
            <span className="rounded-md border px-1.5 py-0.5 text-muted-foreground text-xs">
              +{more.length}
            </span>
          )}
        </summary>
        <ul className="max-h-56 divide-y overflow-y-auto border-t">
          {items.map((pin) => (
            <li className="px-3 py-1.5" key={pin.messageId}>
              {canSelect?.(pin.messageId) ? (
                <Button
                  className="h-auto w-full justify-start whitespace-normal text-start"
                  onClick={(event) => {
                    if (onSelect?.(pin.messageId)) {
                      event.currentTarget
                        .closest("details")
                        ?.removeAttribute("open")
                    }
                  }}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {preview(pin)}
                </Button>
              ) : (
                <p className="px-2 py-1 text-sm">{preview(pin)}</p>
              )}
            </li>
          ))}
        </ul>
        {partial && (
          <p className="border-t px-3 py-2 text-muted-foreground text-xs">
            {t("pinnedMessages.partial")}
          </p>
        )}
      </details>
    </section>
  )
}

export function ZaloGroupPinnedMessages({
  workspaceId,
  accountId,
  groupId,
  conversationId,
  revision,
  isVisible,
  canSelect,
  previewFor,
  onSelect,
}: {
  workspaceId: string
  accountId: string
  groupId: string
  conversationId: string
  revision?: string
  isVisible: (messageId: string) => boolean
  canSelect: (messageId: string) => boolean
  previewFor?: (messageId: string) => string | undefined
  onSelect: (messageId: string) => boolean
}) {
  const query = useQuery({
    queryKey: [
      "zalo-group-pins",
      workspaceId,
      accountId,
      groupId,
      conversationId,
      revision,
    ],
    gcTime: 0,
    staleTime: 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const result = await listZaloGroupInboxPinnedMessagesAction(
        workspaceId,
        accountId,
        { groupId, conversationId },
      )
      signal.throwIfAborted()
      if (!result?.data) {
        throw new Error("Could not load Zalo group pins")
      }
      return result.data
    },
  })
  return query.data && !query.isError ? (
    <ZaloPinnedMessagesStrip
      canSelect={canSelect}
      items={query.data.items.filter((pin) => isVisible(pin.messageId))}
      onSelect={onSelect}
      partial={query.data.partial}
      previewFor={previewFor}
    />
  ) : null
}
