"use client"

import {
  type ZaloAccountGroupAiMode,
  zaloAccountGroupAiModeSchema,
} from "@chatbotx.io/sdk"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@chatbotx.io/ui/components/ui/select"
import { BotIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { useAction } from "next-safe-action/hooks"
import { useId, useRef, useState } from "react"
import { updateZaloAccountGroupPolicyAction } from "../actions/update-group-policy.action"
import type { ZaloGroupConversation } from "../lib/group-content"
import {
  useInvalidateZaloGroupInbox,
  useZaloGroupInbox,
} from "../queries/use-group-inbox"

const modeLabels = {
  disabled: "zaloAccount.automationDisabled",
  mentionOnly: "zaloAccount.mentionOnly",
  all: "zaloAccount.allMessages",
} as const satisfies Record<ZaloAccountGroupAiMode, string>

export function ZaloGroupAiControl({
  workspaceId,
  audience,
}: {
  workspaceId: string
  audience: ZaloGroupConversation
}) {
  const t = useTranslations()
  const errorId = useId()
  const { data, isError } = useZaloGroupInbox(workspaceId, audience)
  const invalidate = useInvalidateZaloGroupInbox(workspaceId, audience)
  const pending = useRef(false)
  const [failure, setFailure] = useState(false)
  const action = useAction(
    updateZaloAccountGroupPolicyAction.bind(
      null,
      workspaceId,
      audience.accountId,
    ),
    {
      onSuccess: invalidate,
      onSettled: () => {
        pending.current = false
      },
      onError: () => setFailure(true),
    },
  )
  const { group } = data ?? {}
  const mode = group?.aiMode ?? "disabled"
  const canEnable =
    data?.canSend && data.hasAiAgent && group?.receiveEnabled !== false
  const disabled = !(data?.canManage && group?.accessible) || action.isPending
  const unavailable = data?.canManage && !(canEnable && group?.accessible)
  let error: string | undefined
  if (failure) {
    error = t("zaloAccount.groupAi.saveFailed")
  } else if (isError) {
    error = t("zaloAccount.statusUnavailable")
  }

  return (
    <div className="relative max-w-40 shrink-0">
      <Select
        disabled={disabled}
        onValueChange={(value) => {
          const next = zaloAccountGroupAiModeSchema.safeParse(value).data
          if (
            !next ||
            pending.current ||
            next === mode ||
            (next !== "disabled" && !canEnable)
          ) {
            return
          }
          pending.current = true
          setFailure(false)
          action.execute({ groupId: audience.groupId, aiMode: next })
        }}
        value={mode}
      >
        <SelectTrigger
          aria-busy={action.isPending}
          aria-describedby={error ? errorId : undefined}
          aria-label={t("zaloAccount.groupAi.label")}
          className="max-w-full"
          size="sm"
          title={unavailable ? t("zaloAccount.groupAi.unavailable") : undefined}
        >
          <BotIcon aria-hidden />
          <SelectValue className="hidden sm:flex">
            {t(modeLabels[mode])}
          </SelectValue>
        </SelectTrigger>
        <SelectContent align="end">
          {zaloAccountGroupAiModeSchema.options.map((value) => (
            <SelectItem
              disabled={value !== "disabled" && !canEnable}
              key={value}
              value={value}
            >
              {t(modeLabels[value])}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {error && (
        <p
          className="absolute end-0 top-full z-10 mt-1 w-max max-w-52 rounded-md border bg-popover p-2 text-destructive text-xs shadow-sm"
          id={errorId}
          role="alert"
        >
          {error}
        </p>
      )}
    </div>
  )
}
