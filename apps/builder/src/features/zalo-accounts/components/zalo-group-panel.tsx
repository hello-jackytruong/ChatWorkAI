"use client"

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@chatbotx.io/ui/components/ui/avatar"
import { Button } from "@chatbotx.io/ui/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@chatbotx.io/ui/components/ui/select"
import { UsersRoundIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { useAction } from "next-safe-action/hooks"
import { useId, useState } from "react"
import { toast } from "sonner"
import { useTags } from "@/features/tags/provider/tag-hook"
import { updateZaloGroupTagAction } from "../actions/group-inbox.action"
import type { ZaloGroupConversation } from "../lib/group-content"
import {
  useInvalidateZaloGroupInbox,
  useZaloGroupInbox,
} from "../queries/use-group-inbox"
import { ZaloGroupAdministrationSheet } from "./zalo-group-administration-sheet"
import { ZaloGroupAvatar } from "./zalo-group-avatar"
import { ZaloGroupInboxRoster } from "./zalo-group-inbox-roster"
import { ZaloTagOrigin } from "./zalo-tag-origin"

const roleLabels = {
  owner: "home.owner",
  deputy: "zaloAccount.groupAdministration.deputy",
  member: "fields.member.label",
  unknown: "condition.unknownValue",
} as const

export function ZaloGroupPanel({
  workspaceId,
  audience,
  conversationId,
}: {
  workspaceId: string
  audience: ZaloGroupConversation
  conversationId: string
}) {
  const t = useTranslations()
  const query = useZaloGroupInbox(workspaceId, audience)
  const tags = useTags(workspaceId)
  const nativeTagIds = query.data?.nativeTagIds
    ? new Set(query.data.nativeTagIds)
    : null
  const [selected, setSelected] = useState<string | null>(null)
  const [showMembers, setShowMembers] = useState(false)
  const membersId = useId()
  const group = query.data?.group
  const name = group?.name ?? t("zaloAccount.groupBadge")
  const count = group?.memberCount ?? audience.memberCount
  const invalidate = useInvalidateZaloGroupInbox(workspaceId, audience)
  const action = useAction(
    updateZaloGroupTagAction.bind(null, workspaceId, audience.accountId),
    {
      onSuccess: async () => {
        await invalidate()
        setSelected(null)
      },
      onError: ({ error }) => {
        if (error.serverError) {
          toast.error(error.serverError)
        }
      },
    },
  )
  return (
    <section className="flex flex-col gap-3 p-4">
      <div className="flex min-w-0 items-center gap-3">
        {group?.accessible && query.data?.rosterVersion && !group.avatarUrl ? (
          <ZaloGroupAvatar
            group={{ ...audience, conversationId }}
            workspaceId={workspaceId}
          />
        ) : (
          <Avatar className="size-10">
            {group?.avatarUrl && <AvatarImage alt="" src={group.avatarUrl} />}
            <AvatarFallback>
              <UsersRoundIcon aria-hidden="true" className="size-5" />
            </AvatarFallback>
          </Avatar>
        )}
        <div className="min-w-0">
          <h3 className="wrap-break-word font-medium">{name}</h3>
          {count !== undefined && (
            <p className="text-muted-foreground text-sm">
              {t("zaloAccount.groupAdministration.members")} · {count}
            </p>
          )}
          {query.data?.role && (
            <p className="text-muted-foreground text-sm">
              {t("zaloAccount.groupAdministration.accountRole")} ·{" "}
              {t(roleLabels[query.data.role])}
            </p>
          )}
        </div>
      </div>
      {query.isError && (
        <p role="status">{t("zaloAccount.statusUnavailable")}</p>
      )}
      {group?.accessible && !query.isError && (
        <div className="space-y-2">
          <Button
            aria-controls={membersId}
            aria-expanded={showMembers}
            onClick={() => setShowMembers((previous) => !previous)}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("zaloAccount.groupAdministration.members")}
          </Button>
          <div id={membersId}>
            {showMembers && (
              <ZaloGroupInboxRoster
                audience={audience}
                conversationId={conversationId}
                version={query.data?.rosterVersion}
                workspaceId={workspaceId}
              />
            )}
          </div>
        </div>
      )}
      {group?.accessible && query.data?.canManage && !query.isError && (
        <ZaloGroupAdministrationSheet
          accountId={audience.accountId}
          groupId={audience.groupId}
          name={name}
          triggerLabel={t("actions.manage")}
          workspaceId={workspaceId}
        />
      )}
      <h4 className="text-sm">{t("zaloAccount.groupTags")}</h4>
      <div className="flex flex-wrap gap-1">
        {query.data?.tags.map((tag) => (
          <Button
            aria-label={`${t("actions.remove")}: ${tag.name}`}
            disabled={action.isPending}
            key={tag.id}
            onClick={() =>
              action.execute({
                groupId: audience.groupId,
                tagId: tag.id,
                assigned: false,
                commandId: crypto.randomUUID(),
              })
            }
            size="sm"
            variant="secondary"
          >
            {tag.name}
            {nativeTagIds && (
              <ZaloTagOrigin native={nativeTagIds.has(tag.id)} />
            )}
            <span aria-hidden>×</span>
          </Button>
        ))}
      </div>
      <Select
        disabled={action.isPending}
        items={(tags.data ?? []).map((tag) => ({
          value: tag.id,
          label: tag.name,
        }))}
        onValueChange={(value) =>
          setSelected(typeof value === "string" ? value : null)
        }
        value={selected}
      >
        <SelectTrigger aria-label={t("fields.tags.label")}>
          <SelectValue placeholder={t("fields.tags.label")} />
        </SelectTrigger>
        <SelectContent>
          {(tags.data ?? [])
            .filter(
              (tag) =>
                !query.data?.tags.some((assigned) => assigned.id === tag.id),
            )
            .map((tag) => (
              <SelectItem key={tag.id} value={tag.id}>
                {tag.name}
              </SelectItem>
            ))}
        </SelectContent>
      </Select>
      <Button
        disabled={!selected || action.isPending}
        onClick={() => {
          if (selected) {
            action.execute({
              groupId: audience.groupId,
              tagId: selected,
              assigned: true,
              commandId: crypto.randomUUID(),
            })
          }
        }}
        size="sm"
        variant="secondary"
      >
        {t("actions.add")}
      </Button>
    </section>
  )
}
