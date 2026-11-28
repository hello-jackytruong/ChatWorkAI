"use client"

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@chatbotx.io/ui/components/ui/avatar"
import { Button } from "@chatbotx.io/ui/components/ui/button"
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query"
import { useTranslations } from "next-intl"
import { listZaloGroupInboxMembersAction } from "../actions/group-inbox.action"
import type { ZaloGroupConversation } from "../lib/group-content"
import { rememberZaloGroupIdentities } from "../queries/use-group-identities"
import { zaloGroupInboxKey } from "../queries/use-group-inbox"

export function ZaloGroupInboxRoster({
  audience,
  conversationId,
  version,
  workspaceId,
}: {
  audience: ZaloGroupConversation
  conversationId: string
  version?: string
  workspaceId: string
}) {
  const t = useTranslations()
  const client = useQueryClient()
  const queryKey = [
    ...zaloGroupInboxKey(workspaceId, audience),
    "roster",
    conversationId,
    version,
  ] as const
  const query = useInfiniteQuery({
    queryKey,
    retry: false,
    staleTime: 5 * 60_000,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam: cursor, signal }) => {
      const result = await listZaloGroupInboxMembersAction(
        workspaceId,
        audience.accountId,
        {
          groupId: audience.groupId,
          conversationId,
          ...(cursor && { cursor }),
        },
      )
      signal.throwIfAborted()
      if (!result?.data) {
        throw new Error("Could not read Zalo group members")
      }
      if (result.data.visibility === "visible") {
        rememberZaloGroupIdentities(
          client,
          workspaceId,
          { ...audience, conversationId },
          result.data.members.filter(
            (member) => member.name || member.avatarUrl,
          ),
        )
      }
      return result.data
    },
    getNextPageParam: (page) => page.nextCursor,
  })

  if (query.isPending) {
    return <p role="status">{t("actions.loading")}</p>
  }
  if (query.isError) {
    return (
      <div className="space-y-2">
        <p role="status">{t("zaloAccount.groupAdministration.membersError")}</p>
        <Button
          onClick={() => client.resetQueries({ exact: true, queryKey })}
          size="sm"
          type="button"
          variant="secondary"
        >
          {t("actions.retry")}
        </Button>
      </div>
    )
  }
  const pages = query.data.pages
  const current = pages.at(-1)
  if (current?.visibility !== "visible") {
    return (
      <p role="status">
        {current?.visibility === "restricted"
          ? t("zaloAccount.groupAdministration.membersRestricted")
          : t("zaloAccount.groupAdministration.membersUnknown")}
      </p>
    )
  }
  const members = [
    ...new Map(
      pages
        .flatMap((page) => page.members)
        .map((member) => [member.uid, member]),
    ).values(),
  ]

  return (
    <div className="space-y-2">
      {pages.some((page) => !page.complete) && (
        <p role="status">
          {t("zaloAccount.groupAdministration.membersPartial")}
        </p>
      )}
      {current.complete && members.length === 0 && (
        <p>{t("zaloAccount.groupAdministration.membersEmpty")}</p>
      )}
      {members.length > 0 && (
        <ul className="divide-y">
          {members.map((member) => (
            <li
              className="flex min-w-0 items-center gap-2 py-2"
              key={member.uid}
            >
              <Avatar className="size-7">
                {member.avatarUrl && (
                  <AvatarImage alt="" src={member.avatarUrl} />
                )}
                <AvatarFallback>
                  {member.name?.slice(0, 1) ?? "?"}
                </AvatarFallback>
              </Avatar>
              <span className="wrap-break-word">
                {member.name ?? member.uid}
              </span>
            </li>
          ))}
        </ul>
      )}
      {query.hasNextPage && (
        <Button
          disabled={query.isFetchingNextPage}
          onClick={() => query.fetchNextPage({ cancelRefetch: false })}
          size="sm"
          type="button"
          variant="secondary"
        >
          {query.isFetchingNextPage
            ? t("actions.loading")
            : t("actions.loadMore")}
        </Button>
      )}
    </div>
  )
}
