"use client"

import { Button } from "@chatbotx.io/ui/components/ui/button"
import {
  BotIcon,
  Loader2Icon,
  MessagesSquareIcon,
  UserRoundIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { useAction } from "next-safe-action/hooks"
import { type ReactNode, useState } from "react"
import { toast } from "sonner"
import { PilotLauncher } from "../agentos/pilot-dialog"
import { ContactInboxPanel } from "../contacts/contact-inbox-panel"
import { disableBotAction } from "../conversations/actions/disable-bot.action"
import ConversationList from "../conversations/conversation-list"
import { useThreadControl } from "../conversations/hooks/use-thread-control"
import { useThreadReadTracking } from "../conversations/hooks/use-thread-read-tracking"
import type { ConversationResource } from "../conversations/schema/resource"
import {
  BOT_DISABLE_DURATION_MS,
  isConversationActive,
} from "../conversations/utils/bot-state"
import { MessageInput } from "../messages/components/message-input"
import MessageHead from "../messages/message-head"
import { MessageList } from "../messages/message-list"
import { ZaloGroupPanel } from "../zalo-accounts/components/zalo-group-panel"
import { ZaloGroupTypingIndicator } from "../zalo-accounts/components/zalo-group-typing"
import { getZaloGroupConversation } from "../zalo-accounts/lib/group-content"
import { useChatStore } from "./store/chat-store-provider"

/**
 * The inbox's three panes, split out of `chat-layout` so the layout file only
 * decides *where* they go. `chat-layout` renders one pane at a time below the
 * mobile breakpoint and all three side by side above it; the panes themselves
 * know nothing about which arrangement they are in.
 */

export type PaneState = {
  agentosEnabled?: boolean
  activeConversation: ConversationResource | null
  isResolvingConversation: boolean
  shouldShowEmptyState: boolean
}

function PaneEmptyState({
  description,
  icon,
  title,
}: {
  description: string
  icon: ReactNode
  title: string
}) {
  return (
    <div
      aria-live="polite"
      className="flex h-full w-full flex-col items-center justify-center px-6 text-center"
    >
      <div className="mb-4 flex size-14 items-center justify-center rounded-full bg-muted">
        {icon}
      </div>
      <h3 className="font-semibold text-base">{title}</h3>
      <p className="mt-1 max-w-sm text-muted-foreground text-sm">
        {description}
      </p>
    </div>
  )
}

export function ConversationListPane({
  canViewEmailAndPhone,
  workspaceId,
}: {
  canViewEmailAndPhone: boolean
  workspaceId: string
}) {
  return (
    <ConversationList
      canViewEmailAndPhone={canViewEmailAndPhone}
      workspaceId={workspaceId}
    />
  )
}

export function MessageThreadPane({
  agentosEnabled,
  activeConversation,
  isResolvingConversation,
  onBack,
  onOpenContact,
  shouldShowEmptyState,
  workspaceId,
}: PaneState & {
  onBack?: () => void
  onOpenContact?: () => void
  workspaceId: string
}) {
  const t = useTranslations()
  const updateConversation = useChatStore((state) => state.updateConversation)
  const threadReadHandlers = useThreadReadTracking(activeConversation)
  const [timelineSlot, setTimelineSlot] = useState<HTMLDivElement | null>(null)
  const activeListConversation = useChatStore((state) =>
    activeConversation
      ? state.conversations.find(
          (conversation) => conversation.id === activeConversation.id,
        )
      : undefined,
  )
  const typingConversation = activeListConversation ?? activeConversation
  const typingGroup = getZaloGroupConversation(typingConversation)
  const typingInbox = activeListConversation?.contactInboxes[0]
  // While another responder owns the WhatsApp thread the bot is suppressed,
  // so "Bot is active" would be misleading.
  const isThreadOnStandby =
    useThreadControl(activeListConversation)?.state === "standby"

  const { execute: disableBot, isExecuting: isDisablingBot } = useAction(
    disableBotAction.bind(null, workspaceId),
    {
      onSuccess: () => {
        if (activeConversation) {
          updateConversation(activeConversation.id, {
            botEnabled: false,
            botResumeAt: new Date(Date.now() + BOT_DISABLE_DURATION_MS),
          })
        }
      },
      onError: ({ error }) => {
        if (error.serverError) {
          toast.error(error.serverError)
        }
      },
    },
  )

  return (
    <>
      {isResolvingConversation && (
        <Loader2Icon className="mx-auto my-4 animate-spin" />
      )}
      {activeConversation && (
        <div
          className="flex h-full min-h-0 w-full flex-col"
          {...threadReadHandlers}
        >
          <MessageHead
            onBack={onBack}
            onOpenContact={onOpenContact}
            timelineSlotRef={setTimelineSlot}
          />
          {agentosEnabled &&
            activeListConversation &&
            !activeListConversation.sourceId &&
            !typingGroup && (
              <PilotLauncher
                conversation={activeListConversation}
                key={activeListConversation.id}
                workspaceId={workspaceId}
              />
            )}
          {isConversationActive(activeConversation) &&
            !getZaloGroupConversation(activeConversation) &&
            !isThreadOnStandby && (
              <Button
                className="shrink-0 rounded-none"
                disabled={isDisablingBot}
                onClick={() => {
                  disableBot({ ids: [activeConversation.id] })
                }}
                variant="secondary"
              >
                <BotIcon />
                {t("messages.botIsActive")}
              </Button>
            )}
          <MessageList timelineSlot={timelineSlot} />
          {(typingGroup || typingInbox?.channel === "zaloAccount") && (
            <ZaloGroupTypingIndicator
              contactName={
                activeListConversation?.contact?.fullName ?? undefined
              }
              contactUid={typingGroup ? undefined : typingInbox?.sourceId}
              conversationId={activeConversation.id}
              key={activeConversation.id}
              threadType={typingGroup ? "group" : "user"}
            />
          )}
          <MessageInput />
        </div>
      )}
      {shouldShowEmptyState && (
        <PaneEmptyState
          description={t("messages.selectConversationDescription")}
          icon={
            <MessagesSquareIcon
              aria-hidden="true"
              className="size-7 text-muted-foreground"
            />
          }
          title={t("messages.selectConversationTitle")}
        />
      )}
    </>
  )
}

export function ContactDetailPane({
  activeConversation,
  isResolvingConversation,
  shouldShowEmptyState,
  workspaceId,
}: PaneState & { workspaceId: string }) {
  const t = useTranslations()
  const groupAudience = getZaloGroupConversation(activeConversation)

  return (
    <>
      {isResolvingConversation && (
        <Loader2Icon className="mx-auto my-4 animate-spin" />
      )}
      {activeConversation &&
        (groupAudience ? (
          <ZaloGroupPanel
            audience={groupAudience}
            conversationId={activeConversation.id}
            key={activeConversation.id}
            workspaceId={workspaceId}
          />
        ) : (
          <ContactInboxPanel
            activeConversationId={activeConversation.id}
            workspaceId={workspaceId}
          />
        ))}
      {shouldShowEmptyState && (
        <PaneEmptyState
          description={t("messages.selectConversationContactDescription")}
          icon={
            <UserRoundIcon
              aria-hidden="true"
              className="size-7 text-muted-foreground"
            />
          }
          title={t("messages.selectConversationContactTitle")}
        />
      )}
    </>
  )
}
