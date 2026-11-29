"use client"

import { conversationStatuses } from "@chatbotx.io/database/partials"
import { ComboboxField } from "@chatbotx.io/ui/components/form/combobox-field"
import { MultiSelectField } from "@chatbotx.io/ui/components/form/multi-select-field"
import { SelectField } from "@chatbotx.io/ui/components/form/select-field"
import { Badge } from "@chatbotx.io/ui/components/ui/badge"
import { Button } from "@chatbotx.io/ui/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@chatbotx.io/ui/components/ui/popover"
import {
  ArchiveIcon,
  CornerUpLeftIcon,
  FilterIcon,
  HourglassIcon,
  MailIcon,
  StarIcon,
  TimerOffIcon,
  UserLockIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { useEffect, useMemo, useState } from "react"
import { useFormContext, useWatch } from "react-hook-form"
import type { ConversationFilters } from "../chat/store/chat-store"
import { useChatStore } from "../chat/store/chat-store-provider"
import { ContactListFilterPanel, EMPTY_CONTACT_FILTER } from "../contact-filter"
import { EMAIL_PHONE_RESTRICTED_FILTER_FIELDS } from "../contact-filter/lib/restricted-fields"
import {
  useConfiguredInboxTypeOptions,
  useInboxList,
} from "../inboxes/provider/inbox-hook"
import { useResponseSlaEnabled } from "../response-sla/provider/response-sla-hook"
import { useContactAssigneeOptions } from "../users/provider/user-hook"

export function ConversationFilter({
  canViewEmailAndPhone = true,
}: {
  canViewEmailAndPhone?: boolean
}) {
  const t = useTranslations()
  const [open, setOpen] = useState(false)
  const { filters } = useChatStore((state) => state)
  const { control, setValue } = useFormContext<ConversationFilters>()
  const watchedChannel = useWatch({ control, name: "channel" }) as
    | string
    | undefined
  const zaloConversationKind = useWatch({
    control,
    name: "zaloConversationKind",
  })
  const isZaloAccount = watchedChannel === "zaloAccount"
  useEffect(() => {
    if (!isZaloAccount && zaloConversationKind) {
      setValue("zaloConversationKind", undefined)
    }
  }, [isZaloAccount, zaloConversationKind, setValue])

  const inboxOptions = useConfiguredInboxTypeOptions({ enabled: open })
  const inboxes = useInboxList({ enabled: open })
  const specificInboxOptions = useMemo(
    () =>
      inboxOptions.flatMap((channel) => {
        if (isZaloAccount && channel.value !== "zaloAccount") {
          return []
        }
        const options = inboxes
          .filter((inbox) => inbox.channel === channel.value)
          .map((inbox) => ({ label: inbox.name, value: inbox.id }))
        return options.length > 0 ? [{ heading: channel.label, options }] : []
      }),
    [inboxes, inboxOptions, isZaloAccount],
  )
  const contactFilter =
    useWatch({ control, name: "contactFilter" }) ?? EMPTY_CONTACT_FILTER

  const filterCount =
    (filters.contactFilter?.conditions.length ?? 0) +
    (filters.inboxIds?.length ?? 0) +
    (filters.tags?.length ?? 0) +
    (filters.channel && filters.channel !== "omnichannel" ? 1 : 0) +
    (isZaloAccount && zaloConversationKind ? 1 : 0) +
    (filters.assignedId && filters.assignedId !== "all" ? 1 : 0)
  const hasFilter = filterCount > 0
  const excludedFilterFields = useMemo(
    () =>
      canViewEmailAndPhone ? [] : [...EMAIL_PHONE_RESTRICTED_FILTER_FIELDS],
    [canViewEmailAndPhone],
  )

  const contactAssigneeOptions = useContactAssigneeOptions({
    includeAll: true,
    includeUnassigned: true,
    enabled: open,
  })

  const slaEnabled = useResponseSlaEnabled()
  const selectedTags = useWatch({ control, name: "tags" }) as
    | string[]
    | undefined
  const slaTagVisible = (tag: string) =>
    slaEnabled || (selectedTags?.includes(tag) ?? false)
  const conversationStatusOptions = [
    {
      label: t("condition.fields.noAdminReply"),
      value: conversationStatuses.enum.noAdminReply,
      icon: CornerUpLeftIcon,
    },
    {
      label: t("condition.fields.unread"),
      value: conversationStatuses.enum.unread,
      icon: MailIcon,
    },
    {
      label: t("condition.fields.followUp"),
      value: conversationStatuses.enum.followUp,
      icon: StarIcon,
    },
    {
      label: t("condition.fields.archived"),
      value: conversationStatuses.enum.archived,
      icon: ArchiveIcon,
    },
    {
      label: t("condition.fields.blocked"),
      value: conversationStatuses.enum.blocked,
      icon: UserLockIcon,
    },
    // SLA filters are offered only while the SLA is on; one already selected
    // stays listed so it can still be deselected.
    {
      label: t("responseSla.breaching"),
      value: conversationStatuses.enum.slaBreaching,
      icon: HourglassIcon,
    },
    {
      label: t("responseSla.breached"),
      value: conversationStatuses.enum.slaBreached,
      icon: TimerOffIcon,
    },
  ].filter(
    (option) =>
      !(
        option.value === conversationStatuses.enum.slaBreaching ||
        option.value === conversationStatuses.enum.slaBreached
      ) || slaTagVisible(option.value),
  )
  const assigneeFilter = (
    <ComboboxField
      emptyText={t("actions.noRecordFound")}
      label={t("fields.assignedId.label")}
      name="assignedId"
      options={contactAssigneeOptions}
      placeholder={t("actions.pleaseSelect")}
      required
    />
  )
  const contactFilters = (
    <ContactListFilterPanel
      excludeFields={excludedFilterFields}
      filter={contactFilter}
      inboxChannel={watchedChannel}
      onFilterChange={(next) => setValue("contactFilter", next)}
    />
  )

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        render={
          <Button
            aria-label={t("actions.filter")}
            className="relative px-2"
            size="sm"
            type="button"
            variant="outline"
          >
            <FilterIcon className={hasFilter ? "text-primary" : ""} />
            {hasFilter && (
              <Badge className="absolute -end-1.5 -top-1.5 size-4 justify-center rounded-full p-0 text-[10px]">
                {filterCount}
              </Badge>
            )}
          </Button>
        }
      />
      <PopoverContent
        className={
          isZaloAccount
            ? "max-h-[80dvh] w-[min(calc(100vw-2rem),24rem)] overflow-y-auto"
            : "max-h-[min(80dvh,48rem)] w-[min(calc(100vw-2rem),36rem)] overflow-y-auto"
        }
      >
        <div
          className={
            isZaloAccount ? "grid grid-cols-1 gap-3" : "flex flex-col gap-4"
          }
        >
          <SelectField
            label={t("fields.channel.label")}
            name="channel"
            options={inboxOptions}
            required
          />

          {isZaloAccount && (
            <SelectField
              allowClear
              clearLabel={t("fields.botCategory.options.all")}
              label={t("fields.type.label")}
              name="zaloConversationKind"
              options={[
                { label: t("fields.directMessage.label"), value: "person" },
                { label: t("zaloAccount.groupBadge"), value: "channelGroup" },
              ]}
              placeholder={t("fields.botCategory.options.all")}
            />
          )}

          <MultiSelectField
            label={t("fields.inbox.label")}
            name="inboxIds"
            options={specificInboxOptions}
            placeholder={t("actions.pleaseSelect")}
          />

          {!isZaloAccount && assigneeFilter}
          <MultiSelectField
            label={t("fields.status.label")}
            name="tags"
            options={conversationStatusOptions}
            placeholder={`${t("condition.fields.unread")}, ${t("condition.fields.followUp")}, ... `}
            required
          />

          {isZaloAccount ? (
            <>
              <details className="rounded-md border bg-muted/40 px-3 py-2">
                <summary className="cursor-pointer rounded-sm font-medium text-sm focus-visible:outline-2 focus-visible:outline-ring">
                  {t("actions.more")}
                </summary>
                <div className="mt-3 flex flex-col gap-3">
                  {assigneeFilter}
                  {contactFilters}
                </div>
              </details>
              <Button
                className="justify-self-end"
                onClick={() => {
                  setValue("channel", "omnichannel")
                  setValue("zaloConversationKind", undefined)
                  setValue("assignedId", "all")
                  setValue("inboxIds", [])
                  setValue("tags", [])
                  setValue("contactFilter", EMPTY_CONTACT_FILTER)
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("actions.clear")}
              </Button>
            </>
          ) : (
            contactFilters
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
