"use client"

import type { ChannelType } from "@chatbotx.io/database/partials"
import { Button } from "@chatbotx.io/ui/components/ui/button"
import { Form } from "@chatbotx.io/ui/components/ui/form"
import { Textarea } from "@chatbotx.io/ui/components/ui/textarea"
import { useIsTouchDevice } from "@chatbotx.io/ui/hooks/use-touch-device"
import { cn } from "@chatbotx.io/ui/lib/utils"
import { createId } from "@chatbotx.io/utils"
import { channelTypes } from "@chatbotx.io/utils/channel"
import {
  checkInboxImages,
  getInboxImageLimit,
  type InboxImageCheckResult,
  isImageMimeType,
  resolveInboxReplyKind,
} from "@chatbotx.io/utils/inbox-image-support"
import { zodResolver } from "@hookform/resolvers/zod"
import { useHookFormAction } from "@next-safe-action/adapter-react-hook-form/hooks"
import {
  HandIcon,
  ImageIcon,
  LanguagesIcon,
  Loader2Icon,
  LockIcon,
  PaperclipIcon,
  ReplyIcon,
  SendHorizonalIcon,
  XIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { Controller, useWatch } from "react-hook-form"
import { toast } from "sonner"
import { useThreadControl } from "@/features/conversations/hooks/use-thread-control"
import { InboxIcon } from "@/features/inboxes/components/inbox-icon"
import { MediaLibraryTrigger } from "@/features/media-library/components/media-library-trigger"
import type { ListFilesResponse } from "@/features/media-library/schema"
import { QuickRepliesPopover } from "@/features/saved-replies/quick-replies-popover"
import type { SavedReplyResource } from "@/features/saved-replies/schema/resource"
import { ComposerTargetLanguage } from "@/features/translation/components/composer-target-language"
import { ComposerTranslationPreview } from "@/features/translation/components/composer-translation-preview"
import { useConversationTranslation } from "@/features/translation/hooks/use-conversation-translation"
import { useTranslationPreview } from "@/features/translation/hooks/use-translation-preview"
import { useTranslationPreviewPreference } from "@/features/translation/hooks/use-translation-preview-preference"
import {
  resolveComposerTranslation,
  willTranslateSend,
} from "@/features/translation/lib/composer-translation"
import { decidePreviewSend } from "@/features/translation/lib/preview-send"
import { useTranslationUiStore } from "@/features/translation/store/translation-ui-store"
import { authClient } from "@/lib/auth/auth-client"
import { shouldSendOnEnter } from "@/lib/keyboard/should-send-on-enter"
import { useChatStore } from "../../chat/store/chat-store-provider"
import { sendZaloInboxTypingAction } from "../../zalo-accounts/actions/message-activity.action"
import {
  getZaloGroupConversation,
  getZaloGroupMessage,
} from "../../zalo-accounts/lib/group-content"
import { getZaloMessageActivityThread } from "../../zalo-accounts/lib/message-activity"
import { useZaloGroupInbox } from "../../zalo-accounts/queries/use-group-inbox"
import { createMessageAction } from "../actions/create-message.action"
import {
  discardHeldSends,
  enqueueSend,
  isSendQueueLocked,
  resumeSendQueue,
  takeWaitingSends,
} from "../lib/send-queue"
import { insertZaloEmojiAlias } from "../lib/zalo-emoji"
import {
  applyZaloMention,
  findZaloMentionQuery,
  trimZaloMentionRanges,
  updateZaloMentionRanges,
  type ZaloMentionMember,
  type ZaloMentionQuery,
  type ZaloMentionRange,
} from "../lib/zalo-mention-draft"
import { isZaloStickerMessage } from "../lib/zalo-rich-message"
import {
  createMessageWithRoutingBypassRequest,
  type ZaloComposerContent,
} from "../schema/mutation"
import type { MessageResource } from "../schema/resource"
import { FileUploadPreview } from "./file-upload"
import { InputMenu } from "./input-menu"
import { MediaFilePreview } from "./media-file-preview"
import { SendQueueNotice } from "./send-queue-notice"
import { ThreadControlLockedComposer } from "./thread-control-locked-composer"
import { ZaloComposer } from "./zalo-composer"
import { ZaloMentionPicker } from "./zalo-mention-picker"
import type { ZaloComposerDraft } from "./zalo-rich-text-composer"

const CHANNEL_WINDOW_SECONDS: Record<ChannelType, number> = {
  api: 0,
  omnichannel: 0,
  webchat: 0,
  messenger: 24 * 60 * 60,
  whatsapp: 24 * 60 * 60,
  zalo: 0,
  zaloAccount: 0,
  smtp: 0,
  telegram: 0,
  line: 0,
  instagram: 24 * 60 * 60,
  threads: 0,
  tiktok: 24 * 60 * 60,
}

const MESSENGER_HUMAN_AGENT_WINDOW_SECONDS = 7 * 24 * 60 * 60

// Media Library selection metadata kept for preview purposes only. The form
// field only carries `mediaFileIds` (the DB ids sent to the server) — the
// action submits the resolver-parsed form values directly, so display-only
// fields like url/name can't live on the form.
type SelectedMediaFile = Pick<
  ListFilesResponse["data"][number],
  "id" | "url" | "mimeType" | "name"
>

export const MessageInput = () => {
  const t = useTranslations()
  const session = authClient.useSession()

  const isTouchDevice = useIsTouchDevice()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileUploadRef = useRef<HTMLInputElement>(null)
  const [richEditorSlot, setRichEditorSlot] = useState<HTMLDivElement | null>(
    null,
  )
  const [richConversationId, setRichConversationId] = useState<string>()
  const [selectedMediaFiles, setSelectedMediaFiles] = useState<
    SelectedMediaFile[]
  >([])

  const {
    appendMessage,
    markMessagesDeleted,
    updateConversationViaMessage,
    activeConversationId,
    conversations,
    replyToMessage,
    setReplyToMessage,
    isPrivateReply,
    messages,
    sendQueues,
    updateSendQueue,
  } = useChatStore((state) => state)

  const lastContactComment = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (
        m.messageType === "incoming" &&
        m.type === "comment" &&
        m.deletedAt == null &&
        m.id
      ) {
        return m
      }
    }
    return null
  }, [messages])

  // Memoize active conversation to prevent unnecessary re-renders
  const conversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId) ?? null,
    [conversations, activeConversationId],
  )

  const composerInbox = conversation?.contactInboxes[0]
  const channel = composerInbox?.channel
  const richEditorOpen =
    channel === "zaloAccount" && richConversationId === conversation?.id
  const groupAudience = getZaloGroupConversation(conversation)
  const typingThread = getZaloMessageActivityThread(conversation, messages)
  const groupInbox = useZaloGroupInbox(
    conversation?.workspaceId ?? "",
    groupAudience,
  )
  const groupSendDisabled = !!groupAudience && groupInbox.data?.canSend !== true
  const canMention = Boolean(
    groupAudience && groupInbox.data?.richSendEnabled && !groupSendDisabled,
  )
  const [mentionQuery, setMentionQuery] = useState<ZaloMentionQuery | null>(
    null,
  )
  const [mentionDraft, setMentionDraft] = useState<{
    text: string
    mentions: ZaloMentionRange[]
  }>({
    text: "",
    mentions: [],
  })
  // The form may keep its text while navigating. Native identities never carry to another thread.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only on a conversation switch
  useEffect(() => {
    setMentionQuery(null)
    setMentionDraft({ text: "", mentions: [] })
  }, [activeConversationId])
  const recentMentionSenders = useMemo(
    () =>
      groupAudience
        ? [
            ...new Map(
              messages.slice(-50).flatMap((message) => {
                const sender = getZaloGroupMessage(message.contentAttributes)
                return sender?.senderId &&
                  !sender.isSelf &&
                  message.conversationId === activeConversationId &&
                  sender.threadId === groupAudience.providerGroupId
                  ? [
                      [
                        sender.senderId,
                        { uid: sender.senderId, name: sender.senderName },
                      ] as const,
                    ]
                  : []
              }),
            ).values(),
          ]
        : [],
    [activeConversationId, groupAudience, messages],
  )
  const lastTyping = useRef<{ conversationId: string; at: number } | null>(null)
  const threadControl = useThreadControl(conversation, channel)

  // A send with a reply target (picked, or the last contact comment that
  // `sendMessage` falls back to) goes out as a comment reply, which carries
  // fewer images than a message thread on most channels. A private reply is
  // a DM to the commenter instead, so it gets the DM-like limit.
  const replyKind = resolveInboxReplyKind({
    channel: channelTypes.safeParse(channel).data,
    hasReplyTarget: Boolean(replyToMessage ?? lastContactComment),
    isPrivateReply: Boolean(replyToMessage && isPrivateReply),
  })
  // A plain string (not the safeParse result object), so callbacks depending
  // on it keep their identity across keystrokes.
  const channelType = useMemo(() => {
    const parsed = channelTypes.safeParse(channel)
    return parsed.success ? parsed.data : undefined
  }, [channel])
  const imageLimit = channelType
    ? getInboxImageLimit({ channel: channelType, kind: replyKind })
    : undefined
  const channelLabel = channelType
    ? t(`fields.${channelType}.label`)
    : (channel ?? "")

  const imageLimitMessage = useCallback(
    (result: Exclude<InboxImageCheckResult, { ok: true }>) =>
      result.reason === "imagesNotSupported"
        ? t("messages.imagesNotSupportedOnChannel", { channel: channelLabel })
        : t("messages.tooManyImagesOnChannel", {
            channel: channelLabel,
            max: result.max,
          }),
    [channelLabel, t],
  )

  // The agent dismissed the standby lock (stored routing state may be stale):
  // the next send bypasses the worker's thread-control gate.
  const [routingLockDismissed, setRoutingLockDismissed] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only on conversation switch
  useEffect(() => {
    setRoutingLockDismissed(false)
  }, [activeConversationId])
  const isThreadLocked = Boolean(threadControl?.isLocked)
  // BizAI (Meta AI) standby on an inline-reply channel (Messenger): once the
  // agent reveals the composer, a reply goes out tagged HUMAN_AGENT (no
  // handover take). Drives the highlighted notice + the send-gate bypass.
  const takeOverOnSend = Boolean(threadControl?.inlineReplyTakesOver)

  const defaultValues = useMemo(
    () => ({
      text: "",
      files: [],
      mediaFileIds: undefined,
      replyToMessageId: undefined,
      replyToMessageCreatedAt: undefined,
      isPrivateReply: undefined,
    }),
    [],
  )

  const { form } = useHookFormAction(
    createMessageAction.bind(
      null,
      conversation?.workspaceId ?? "",
      conversation?.id ?? "",
    ),
    zodResolver(createMessageWithRoutingBypassRequest),
    {
      formProps: {
        defaultValues,
      },
      errorMapProps: {},
    },
  )

  // Sync replyToMessage store state → form field and focus input
  useEffect(() => {
    form.setValue("replyToMessageId", replyToMessage?.id ?? undefined)
    form.setValue(
      "replyToMessageCreatedAt",
      replyToMessage?.createdAt ?? undefined,
    )
    form.setValue("isPrivateReply", replyToMessage ? isPrivateReply : undefined)
    if (replyToMessage) {
      textareaRef.current?.focus()
    }
  }, [form, replyToMessage, isPrivateReply])

  // Inbox translation. All of it is inert while the workspace has translation
  // off: the chip is hidden, no preview runs, and `translate` is never added to
  // the message, so the composer sends exactly what it did before.
  const conversationTranslation = useConversationTranslation()
  const draftText = useWatch({ control: form.control, name: "text" })
  const draftFiles = useWatch({ control: form.control, name: "files" })
  const composerTranslation = resolveComposerTranslation({
    workspaceEnabled: conversationTranslation.workspaceEnabled,
    conversationEnabled: conversationTranslation.conversationEnabled,
    language: conversationTranslation.language,
    workspaceLanguage: conversationTranslation.workspaceLanguage,
    hasFiles:
      selectedMediaFiles.length > 0 ||
      (Array.isArray(draftFiles) && draftFiles.length > 0),
    isCommentOrPrivateReply: Boolean(replyToMessage ?? lastContactComment),
  })
  const translatesSend = willTranslateSend(composerTranslation)
  const [previewEnabled, setPreviewEnabled] = useTranslationPreviewPreference()
  const {
    preview: translationPreview,
    translate: translatePreview,
    edit: editPreview,
    reset: resetPreview,
  } = useTranslationPreview({
    conversationId: activeConversationId,
    text: draftText ?? "",
    language:
      composerTranslation.kind === "active"
        ? composerTranslation.language
        : null,
    enabled: previewEnabled && composerTranslation.kind === "active",
  })
  const isDetectingLanguage = useTranslationUiStore((state) =>
    Object.values(state.entries).some((entry) => entry.state === "pending"),
  )

  // Memoize emoji selection handler
  const setContent = useCallback(
    (value: string, insert = false) => {
      const element = textareaRef.current
      if (!element) {
        return
      }

      if (!insert) {
        form.setValue("text", value, {
          shouldValidate: true,
        })
        return
      }

      const text = element.value
      const before = text.slice(0, element.selectionStart)
      const after = text.slice(element.selectionEnd)
      const insertion =
        channel === "zaloAccount"
          ? insertZaloEmojiAlias(value, before, after)
          : value

      form.setValue("text", `${before}${insertion}${after}`, {
        shouldValidate: true,
      })
      requestAnimationFrame(() => {
        element.focus()
        const caret = before.length + insertion.length
        element.setSelectionRange(caret, caret)
      })
    },
    [channel, form],
  )

  // Fills the composer with a saved reply: its text replaces the draft and
  // its images replace any picked attachment. Images the conversation can't
  // send are dropped up front, with a toast saying why.
  const applySavedReply = useCallback(
    (savedReply: SavedReplyResource) => {
      setContent(savedReply.text)
      if (savedReply.images.length === 0) {
        return
      }

      const keptImages = savedReply.images.slice(
        0,
        imageLimit ?? savedReply.images.length,
      )
      if (keptImages.length < savedReply.images.length && channelType) {
        const result = checkInboxImages({
          channel: channelType,
          kind: replyKind,
          imageCount: savedReply.images.length,
        })
        if (!result.ok) {
          toast.error(imageLimitMessage(result), {
            description: t("messages.savedReplyImagesRemoved"),
          })
        }
      }
      if (keptImages.length === 0) {
        return
      }

      form.setValue("files", [])
      setSelectedMediaFiles(
        keptImages.map((image) => ({
          id: image.mediaLibraryFileId,
          url: image.url,
          mimeType: image.mimeType,
          name: image.name,
        })),
      )
      form.setValue(
        "mediaFileIds",
        keptImages.map((image) => image.mediaLibraryFileId),
        { shouldValidate: true },
      )
    },
    [
      channelType,
      form,
      imageLimit,
      imageLimitMessage,
      replyKind,
      setContent,
      t,
    ],
  )

  // Memoize attachment click handler
  const onClickAttachment = useCallback(() => {
    if (fileUploadRef.current) {
      // biome-ignore lint/suspicious/noExplicitAny: wip
      ;(fileUploadRef.current as any).openFileDialog() // Trigger the file dialog
    }
  }, [])

  // BizAI (Meta AI) is NOT a Handover Protocol owner, so there is no
  // `take_thread_control` to call (it would fail with "routing not enabled").
  // The human agent just replies with the HUMAN_AGENT tag: bypass our local
  // send gate, and the channel tags the send from this same metadata flag.
  const bypassThreadControlLock =
    takeOverOnSend || (routingLockDismissed && isThreadLocked)
      ? true
      : undefined

  const appendOptimistic = useCallback(
    (input: {
      clientId?: string | undefined
      isPrivateReply?: boolean | undefined
      text?: string | undefined
      zaloAccountAttributes?: Record<string, unknown>
    }): string | undefined => {
      if (!(input.text && input.clientId) || input.isPrivateReply) {
        return
      }

      const optimisticMessage: MessageResource = {
        text: input.text,
        id: createId(),
        createdAt: new Date(),
        updatedAt: new Date(),
        workspaceId: conversation?.workspaceId ?? "",
        sourceId: null,
        contactInboxId:
          channel === "zaloAccount" ? (composerInbox?.id ?? "") : "",
        conversationId: conversation?.id ?? "",
        contentAttributes: input.zaloAccountAttributes
          ? { zaloAccount: input.zaloAccountAttributes }
          : null,
        messageType: "outgoing",
        contentType: "text",
        senderType: "user",
        senderId: session?.data?.user.id ?? null,
        clientId: input.clientId,
        deletedAt: null,
        type: "message",
        parentId: null,
        attributes: null,
        sendError: null,
      }
      appendMessage(optimisticMessage)
      updateConversationViaMessage(optimisticMessage)
      return optimisticMessage.id
    },
    [
      appendMessage,
      channel,
      composerInbox,
      conversation,
      session?.data?.user.id,
      updateConversationViaMessage,
    ],
  )

  const sendQueue = activeConversationId
    ? sendQueues[activeConversationId]
    : undefined
  // Messages are held behind a failed (or unconfirmed) one: sending more would
  // only pile on, so the composer waits for the person's decision.
  const isSendLocked = sendQueue ? isSendQueueLocked(sendQueue) : false
  const pendingZaloSends = sendQueue?.waiting.filter(
    ({ input }) =>
      input.zaloAccountContent ||
      input.zaloAccountUpload ||
      input.zaloAccountForward,
  )

  const sendZaloContent = useCallback(
    (content: ZaloComposerContent) => {
      if (
        !conversation ||
        composerInbox?.channel !== "zaloAccount" ||
        groupSendDisabled ||
        isSendLocked
      ) {
        return false
      }
      const clientId = createId()
      const parsed = createMessageWithRoutingBypassRequest.safeParse({
        ...content,
        clientId,
        inboxId: composerInbox.inboxId,
        ...(replyToMessage && {
          replyToMessageId: replyToMessage.id,
          replyToMessageCreatedAt: replyToMessage.createdAt,
        }),
      })
      if (!parsed.success) {
        return false
      }
      const native = content.zaloAccountContent
      const upload = content.zaloAccountUpload
      const nativeText = native && "text" in native ? native.text : undefined
      const caption = upload && "caption" in upload ? upload.caption : undefined
      const optimisticMessageId = appendOptimistic({
        clientId,
        text: nativeText || caption || t("zaloAccount.evidence.pending"),
        zaloAccountAttributes: {
          accountId: typingThread?.accountId ?? composerInbox.inboxId,
          richSendKind: native?.kind ?? upload?.type,
          senderName: session?.data?.user.name,
          ...(native?.kind === "text" &&
            native.styles?.length && {
              richContent: {
                kind: "styledText",
                spans: native.styles.map(({ st, start, len }) => ({
                  style: st,
                  offset: start,
                  length: len,
                })),
              },
            }),
        },
      })
      updateSendQueue(conversation.id, (queue) =>
        enqueueSend(queue, {
          clientId,
          input: parsed.data,
          optimisticMessageId,
        }),
      )
      setReplyToMessage(null)
      return true
    },
    [
      appendOptimistic,
      composerInbox,
      conversation,
      groupSendDisabled,
      isSendLocked,
      replyToMessage,
      session?.data?.user.name,
      setReplyToMessage,
      t,
      typingThread?.accountId,
      updateSendQueue,
    ],
  )

  const clearDraft = useCallback(() => {
    form.setValue("text", "")
    form.setValue("files", [])
    form.setValue("mediaFileIds", [])
    setSelectedMediaFiles([])
    setMentionDraft({ text: "", mentions: [] })
    setMentionQuery(null)
    setReplyToMessage(null)
    resetPreview()
    textareaRef.current?.focus()
  }, [form, resetPreview, setReplyToMessage])
  const returnRichDraft = ({ text, mentions }: ZaloComposerDraft) => {
    form.setValue("text", text, { shouldDirty: true, shouldValidate: true })
    setMentionDraft({ text, mentions })
    setMentionQuery(null)
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const chooseMention = (member: ZaloMentionMember) => {
    if (!mentionQuery) {
      return
    }
    const text = form.getValues("text") ?? ""
    const draft = applyZaloMention(
      text,
      updateZaloMentionRanges(mentionDraft.text, text, mentionDraft.mentions),
      mentionQuery,
      member,
    )
    form.setValue("text", draft.text, {
      shouldDirty: true,
      shouldValidate: true,
    })
    setMentionDraft(draft)
    setMentionQuery(null)
    textareaRef.current?.focus()
    requestAnimationFrame(() =>
      textareaRef.current?.setSelectionRange(draft.caret, draft.caret),
    )
  }

  const sendMessage = useCallback(async () => {
    if (groupSendDisabled) {
      toast.error(t("zaloAccount.sendDisabled"))
      return
    }
    if (isSendLocked) {
      return
    }
    const currentText = form.getValues("text") ?? ""
    const mentions = canMention
      ? trimZaloMentionRanges(
          currentText,
          updateZaloMentionRanges(
            mentionDraft.text,
            currentText,
            mentionDraft.mentions,
          ),
        )
      : []
    if (mentions.length) {
      const text = currentText.trim()
      const files = form.getValues("files")
      const hasMedia =
        selectedMediaFiles.length > 0 ||
        (Array.isArray(files) && files.length > 0)
      const content: ZaloComposerContent = hasMedia
        ? {
            zaloAccountUpload: {
              type: "media",
              caption: text,
              mentions,
              ...(selectedMediaFiles.length > 0
                ? { mediaFileIds: selectedMediaFiles.map(({ id }) => id) }
                : { files }),
            },
          }
        : { zaloAccountContent: { kind: "text", text, mentions } }
      if (sendZaloContent(content)) {
        clearDraft()
      } else {
        toast.error(t("validation.form.invalid"))
      }
      return
    }
    // With the translation preview on, Enter first translates and shows it; the
    // next Enter sends what was shown. Off (or nothing to translate), this is a
    // plain send.
    const previewStep = decidePreviewSend({
      previewEnabled,
      translationActive: composerTranslation.kind === "active",
      text: form.getValues("text") ?? "",
      language:
        composerTranslation.kind === "active"
          ? composerTranslation.language
          : null,
      preview: translationPreview,
    })
    if (previewStep === "wait") {
      return
    }
    if (previewStep === "translate") {
      await translatePreview()
      return
    }
    // Same check as the server, done here so the agent sees which channel
    // refuses the images before anything is sent.
    if (channelType) {
      const attachedFiles = form.getValues("files")
      const imageCount =
        selectedMediaFiles.filter((file) => isImageMimeType(file.mimeType))
          .length +
        (Array.isArray(attachedFiles)
          ? attachedFiles.filter((file) => isImageMimeType(file.type)).length
          : 0)
      const result = checkInboxImages({
        channel: channelType,
        kind: replyKind,
        imageCount,
      })
      if (!result.ok) {
        toast.error(imageLimitMessage(result))
        return
      }
    }

    const replyTarget = replyToMessage ?? lastContactComment
    // Captured now, with the rest of the message: the box is cleared at once
    // and the queue sends later, so a preview or setting changed after Enter
    // must not change a message that is already queued. A translation the
    // agent reviewed is sent as is, but only when it still matches the sentence
    // and the language; otherwise the server translates again.
    const reviewedTranslation =
      translationPreview.status === "ready" &&
      composerTranslation.kind === "active" &&
      translationPreview.language === composerTranslation.language &&
      translationPreview.translated.trim() !== ""
        ? {
            text: translationPreview.translated.trim(),
            targetLanguage: composerTranslation.language,
          }
        : undefined
    const values = {
      ...form.getValues(),
      clientId: createId(),
      bypassThreadControlLock,
      replyToMessageId: replyTarget?.id,
      replyToMessageCreatedAt: replyTarget?.createdAt ?? undefined,
      isPrivateReply: replyToMessage ? isPrivateReply : undefined,
      ...(translatesSend
        ? { translate: true, editedTranslation: reviewedTranslation }
        : {}),
    }
    const parsed = createMessageWithRoutingBypassRequest.safeParse(values)
    if (!parsed.success) {
      await form.trigger()
      return
    }

    if (!conversation) {
      return
    }

    // Everything the message needs is in `parsed.data` (files, media, reply
    // target, routing bypass), so the composer can be cleared at once: the
    // queue sends it, in order, when its turn comes.
    const optimisticMessageId = appendOptimistic(parsed.data)
    updateSendQueue(conversation.id, (queue) =>
      enqueueSend(queue, {
        clientId: values.clientId,
        input: parsed.data,
        optimisticMessageId,
      }),
    )
    clearDraft()
  }, [
    appendOptimistic,
    canMention,
    clearDraft,
    composerTranslation,
    previewEnabled,
    translatePreview,
    translatesSend,
    translationPreview,
    bypassThreadControlLock,
    channelType,
    conversation,
    form,
    imageLimitMessage,
    isPrivateReply,
    isSendLocked,
    groupSendDisabled,
    mentionDraft,
    sendZaloContent,
    t,
    lastContactComment,
    replyToMessage,
    replyKind,
    selectedMediaFiles,
    updateSendQueue,
  ])

  // Memoize keyboard handler
  const onKeyDown = useCallback(
    async (e: KeyboardEvent) => {
      if (e.key === "Escape" && mentionQuery) {
        setMentionQuery(null)
        return
      }
      if (!shouldSendOnEnter(e, isTouchDevice)) {
        return
      }

      e.preventDefault()
      await sendMessage()
    },
    [isTouchDevice, mentionQuery, sendMessage],
  )

  const isInstagramPostComment =
    conversation?.contactInboxes[0]?.channel === "instagram" &&
    conversation?.sourceId != null

  // Meta DM = messenger or instagram that is NOT a post comment.
  // sourceId != null on the conversation means it's a post comment for both channels.
  const isMetaDm =
    (channel === "messenger" || channel === "instagram") &&
    conversation?.sourceId == null

  // Parse lastIncomingMessageAt into a numeric timestamp once. Using a scalar
  // as a memo dependency is more stable than the whole contactInboxes array.
  // Returns null if the field is absent or not a valid date (NaN guard).
  const lastIncomingTs = useMemo(() => {
    const raw = conversation?.contactInboxes[0]?.lastIncomingMessageAt
    if (!raw) {
      return null
    }
    const ts = new Date(raw).getTime()
    return Number.isFinite(ts) ? ts : null
  }, [conversation?.contactInboxes])

  // clockTick is a counter that exists solely to invalidate the window-expiry
  // memos below. Because Date.now() is called inside useMemo and captured at
  // render time, the memos would never detect expiry on their own. We schedule
  // a single setTimeout to fire at the next window boundary; when it fires,
  // clockTick increments, causing the memos to recompute with the current time.
  const [clockTick, setClockTick] = useState(0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: clockTick is the invalidation trigger
  useEffect(() => {
    if (!(lastIncomingTs && channel)) {
      return
    }
    // Collect all upcoming window boundaries for this channel/contact pair.
    const windowSeconds = CHANNEL_WINDOW_SECONDS[channel as ChannelType]
    const deadlines: number[] = []
    if (windowSeconds) {
      deadlines.push(lastIncomingTs + windowSeconds * 1000)
    }
    if (isMetaDm) {
      deadlines.push(
        lastIncomingTs + MESSENGER_HUMAN_AGENT_WINDOW_SECONDS * 1000,
      )
    }
    // Schedule a timeout for the nearest future boundary. When it fires,
    // clockTick increments and the effect re-runs to schedule the next one.
    const next = deadlines.filter((d) => d > Date.now()).sort()[0]
    if (!next) {
      return
    }
    const timeout = setTimeout(
      () => setClockTick((t) => t + 1),
      next - Date.now(),
    )
    return () => clearTimeout(timeout)
  }, [lastIncomingTs, channel, isMetaDm, clockTick])

  // biome-ignore lint/correctness/useExhaustiveDependencies: clockTick forces recompute at window boundary
  const isWindowExpired = useMemo(() => {
    if (!(lastIncomingTs && channel)) {
      return false
    }
    const windowSeconds = CHANNEL_WINDOW_SECONDS[channel as ChannelType]
    if (!windowSeconds) {
      return false
    }
    return Date.now() - lastIncomingTs > windowSeconds * 1000
  }, [channel, lastIncomingTs, clockTick])

  // biome-ignore lint/correctness/useExhaustiveDependencies: clockTick forces recompute at window boundary
  const isMessengerHumanAgentWindowExpired = useMemo(() => {
    if (!(isMetaDm && lastIncomingTs)) {
      return false
    }
    return (
      Date.now() - lastIncomingTs > MESSENGER_HUMAN_AGENT_WINDOW_SECONDS * 1000
    )
  }, [isMetaDm, lastIncomingTs, clockTick])

  const isDirectChannelWindowClosed = useMemo(
    () => (channel === "whatsapp" || channel === "tiktok") && isWindowExpired,
    [channel, isWindowExpired],
  )

  // Check if a media file (device upload or Media Library pick) is attached
  const files = useWatch({
    control: form.control,
    name: "files",
  })
  const hasFiles =
    selectedMediaFiles.length > 0 || (Array.isArray(files) && files.length > 0)

  // Early return if no active conversation
  if (!activeConversationId) {
    return null
  }

  // Another responder owns the WhatsApp thread: replies are paused until an
  // explicit take-over. Placed before the window-closed branches and after
  // every hook, so the form (and its draft) survives the lock.
  if (conversation && threadControl?.isLocked && !routingLockDismissed) {
    return (
      <ThreadControlLockedComposer
        channel={threadControl.channel}
        contactInboxId={threadControl.contactInboxId}
        conversationId={conversation.id}
        inboxId={threadControl.inboxId}
        // Keyed per conversation so a take-over spinner or inline refusal
        // never carries over when the agent switches conversations.
        key={conversation.id}
        onDismiss={() => setRoutingLockDismissed(true)}
        // BizAI: "Take over" reveals the composer; the real take is on send.
        revealOnTakeOver={takeOverOnSend}
        workspaceId={conversation.workspaceId}
      />
    )
  }

  // Without a composer there is no chip: keep the translation settings reachable
  // under the notice (turn translation on or off, show originals). Nothing is
  // sent from here, so the preview option is left out.
  const translationSettingsEntry =
    conversation && composerTranslation.kind !== "hidden" ? (
      <div className="flex justify-end px-2 pb-2">
        <ComposerTargetLanguage
          conversation={conversation}
          onPreviewEnabledChange={setPreviewEnabled}
          previewEnabled={previewEnabled}
          showPreviewOption={false}
          state={composerTranslation}
        />
      </div>
    ) : null

  if (isMessengerHumanAgentWindowExpired) {
    return (
      <div className="m-3 shrink-0 rounded-xl border pt-2">
        <div className="flex flex-col items-center justify-center gap-3 px-4 py-6 text-center">
          <p className="text-muted-foreground text-sm">
            {t("messages.humanAgentWindowExpired")}
          </p>
        </div>
        {translationSettingsEntry}
      </div>
    )
  }

  if (isDirectChannelWindowClosed) {
    return (
      <div className="m-3 shrink-0 rounded-xl border pt-2">
        <div className="flex flex-col items-center justify-center gap-3 px-4 py-6 text-center">
          <p className="text-muted-foreground text-sm">
            {t("messages.messagingWindowClosed")}
          </p>
        </div>
        {translationSettingsEntry}
      </div>
    )
  }

  return (
    <div
      className={cn(
        "m-3 shrink-0 rounded-xl border pt-2",
        composerInbox?.channel === "zaloAccount" && "bg-card",
      )}
    >
      {groupSendDisabled && (
        <p className="px-3 pb-2 text-muted-foreground text-xs" role="status">
          {groupInbox.data?.status === "needs_reauth"
            ? t("zaloAccount.reconnectRequired")
            : t("zaloAccount.sendDisabled")}
        </p>
      )}
      <Form {...form}>
        <form
          aria-label="Message input form"
          className="flex w-full flex-col"
          onSubmit={async (e) => {
            e.preventDefault()
            if (!richEditorOpen) {
              await sendMessage()
            }
          }}
        >
          {takeOverOnSend && (
            <p className="mx-2.5 mb-1 flex items-center gap-2 rounded-md border border-primary/40 bg-primary/10 px-3 py-1.5 font-semibold text-primary text-sm">
              <HandIcon aria-hidden className="size-4 shrink-0" />
              {t("conversationRouting.composer.aiStandbyHint")}
            </p>
          )}
          {sendQueue && isSendLocked && activeConversationId && (
            <SendQueueNotice
              heldCount={sendQueue.waiting.length}
              onContinue={() =>
                updateSendQueue(activeConversationId, (queue) =>
                  resumeSendQueue(queue, Date.now()),
                )
              }
              onDiscard={() => {
                // The rows shown for the dropped messages must go too, or they
                // would sit in the thread looking sent.
                markMessagesDeleted(
                  sendQueue.waiting.flatMap((item) =>
                    item.optimisticMessageId ? [item.optimisticMessageId] : [],
                  ),
                )
                updateSendQueue(activeConversationId, discardHeldSends)
              }}
              reason={sendQueue.holdReason}
            />
          )}
          {activeConversationId &&
            pendingZaloSends?.map((item) => (
              <div
                className="mx-2.5 mb-1 flex items-center justify-between gap-2 px-2 text-muted-foreground text-xs"
                key={item.clientId}
              >
                <span role="status">{t("zaloAccount.evidence.pending")}</span>
                <Button
                  onClick={() => {
                    let cancelled = false
                    updateSendQueue(activeConversationId, (queue) => {
                      const result = takeWaitingSends(
                        queue,
                        (waiting) => waiting.clientId === item.clientId,
                      )
                      cancelled = result.taken.length > 0
                      return result.queue
                    })
                    if (cancelled && item.optimisticMessageId) {
                      markMessagesDeleted([item.optimisticMessageId])
                    }
                  }}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {t("actions.cancel")}
                </Button>
              </div>
            ))}
          {composerTranslation.kind === "unknownLanguage" && (
            <p className="mx-2.5 mb-1 flex items-center gap-1.5 text-muted-foreground text-xs">
              {isDetectingLanguage ? (
                <Loader2Icon aria-hidden className="size-3.5 animate-spin" />
              ) : (
                <LanguagesIcon aria-hidden className="size-3.5" />
              )}
              {isDetectingLanguage
                ? t("inboxTranslation.composer.hintDetecting")
                : t("inboxTranslation.composer.hintUnknown")}
            </p>
          )}
          {replyToMessage && (
            <div className="mx-2.5 mb-1 flex items-start gap-2 rounded-lg border-primary bg-muted px-3 py-2 text-sm">
              {isPrivateReply ? (
                <LockIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
              ) : (
                <ReplyIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
              )}
              <span className="flex-1 truncate text-muted-foreground">
                {isPrivateReply && (
                  <span className="me-1 font-medium text-foreground">
                    {t("messages.privateReply")}:
                  </span>
                )}
                {composerInbox?.channel === "zaloAccount" &&
                isZaloStickerMessage(replyToMessage)
                  ? t("zaloAccount.sticker")
                  : replyToMessage.text || t("messages.facebookComment")}
              </span>
              <Button
                aria-label="Clear reply"
                className="size-4 shrink-0 p-0"
                onClick={() => setReplyToMessage(null)}
                size="sm"
                type="button"
                variant="ghost"
              >
                <XIcon className="size-4" />
              </Button>
            </div>
          )}
          <div
            className="mb-1 w-full px-2.5 py-1"
            hidden={!richEditorOpen}
            ref={setRichEditorSlot}
          />
          <div className="mb-1 w-full px-2.5 py-1" hidden={richEditorOpen}>
            <Controller
              control={form.control}
              name="text"
              render={({ field }) => (
                <QuickRepliesPopover
                  imageLimit={imageLimit}
                  inputValue={field.value ?? ""}
                  onSelect={applySavedReply}
                >
                  <Textarea
                    aria-label={t("actions.typeMessage")}
                    autoComplete="off"
                    className="h-16 resize-none border-0 px-1.5 py-1 shadow-none focus:ring-0 focus-visible:ring-0 dark:bg-neutral-900"
                    enterKeyHint={isTouchDevice ? "enter" : "send"}
                    placeholder={t("actions.messagePlaceholder")}
                    {...field}
                    onChange={(event) => {
                      field.onChange(event)
                      if (canMention) {
                        const { value, selectionStart, selectionEnd } =
                          event.currentTarget
                        setMentionDraft((current) => ({
                          text: value,
                          mentions: updateZaloMentionRanges(
                            current.text,
                            value,
                            current.mentions,
                          ),
                        }))
                        setMentionQuery(
                          selectionStart === selectionEnd
                            ? findZaloMentionQuery(value, selectionStart)
                            : null,
                        )
                      }
                      if (
                        !(
                          typingThread &&
                          conversation &&
                          !groupSendDisabled &&
                          event.currentTarget.value.trim()
                        )
                      ) {
                        return
                      }
                      const now = Date.now()
                      if (
                        lastTyping.current?.conversationId ===
                          conversation.id &&
                        now - lastTyping.current.at < 5000
                      ) {
                        return
                      }
                      lastTyping.current = {
                        conversationId: conversation.id,
                        at: now,
                      }
                      sendZaloInboxTypingAction(
                        conversation.workspaceId,
                        typingThread.accountId,
                        {
                          conversationId: typingThread.conversationId,
                          contactInboxId: typingThread.contactInboxId,
                          groupId: typingThread.group?.groupId,
                          commandId: crypto.randomUUID(),
                        },
                      ).catch(() => undefined)
                    }}
                    onKeyDown={onKeyDown}
                    ref={textareaRef}
                  />
                </QuickRepliesPopover>
              )}
            />
          </div>
          {!richEditorOpen &&
            canMention &&
            mentionQuery &&
            groupAudience &&
            conversation && (
              <ZaloMentionPicker
                accountId={groupAudience.accountId}
                conversationId={conversation.id}
                groupId={groupAudience.groupId}
                key={conversation.id}
                onChoose={chooseMention}
                onDismiss={() => setMentionQuery(null)}
                query={mentionQuery.query}
                recent={recentMentionSenders}
                workspaceId={conversation.workspaceId}
              />
            )}
          {!richEditorOpen && composerTranslation.kind === "active" && (
            <ComposerTranslationPreview
              language={composerTranslation.language}
              onEdit={editPreview}
              onTranslate={translatePreview}
              preview={translationPreview}
            />
          )}
          {!isInstagramPostComment && (
            <div className="px-2">
              <FileUploadPreview ref={fileUploadRef} />
              {selectedMediaFiles.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {selectedMediaFiles.map((mediaFile) => (
                    <MediaFilePreview
                      key={mediaFile.id}
                      mediaFile={mediaFile}
                      onRemove={() => {
                        setSelectedMediaFiles((current) => {
                          const next = current.filter(
                            (f) => f.id !== mediaFile.id,
                          )
                          if (next.length > 0) {
                            form.setValue(
                              "mediaFileIds",
                              next.map((f) => f.id),
                              { shouldValidate: true },
                            )
                          } else {
                            form.resetField("mediaFileIds")
                          }
                          return next
                        })
                      }}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
          {conversation &&
            composerInbox?.channel === "zaloAccount" &&
            (!(groupSendDisabled || isSendLocked) || richEditorOpen) && (
              <ZaloComposer
                conversationId={conversation.id}
                draft={{
                  text: draftText ?? "",
                  mentions: canMention
                    ? updateZaloMentionRanges(
                        mentionDraft.text,
                        draftText ?? "",
                        mentionDraft.mentions,
                      )
                    : [],
                }}
                editorSlot={richEditorSlot}
                getSelection={() => {
                  const input = textareaRef.current
                  return (
                    (input && {
                      start: input.selectionStart,
                      end: input.selectionEnd,
                    }) ||
                    undefined
                  )
                }}
                inboxId={composerInbox.inboxId}
                key={`${conversation.id}:${composerInbox.inboxId}`}
                onReturnDraft={returnRichDraft}
                onRichTextOpenChange={(open) =>
                  setRichConversationId(open ? conversation.id : undefined)
                }
                onSend={(content, consumedDraft) => {
                  const queued = sendZaloContent(content)
                  if (
                    queued &&
                    consumedDraft !== undefined &&
                    (form.getValues("text") ?? "") === consumedDraft
                  ) {
                    form.setValue("text", "")
                    setMentionDraft({ text: "", mentions: [] })
                    setMentionQuery(null)
                    resetPreview()
                    requestAnimationFrame(() => textareaRef.current?.focus())
                  }
                  return queued
                }}
                richTextDisabled={
                  hasFiles ||
                  composerTranslation.kind === "active" ||
                  groupSendDisabled ||
                  isSendLocked
                }
                userId={session?.data?.user.id}
                workspaceId={conversation.workspaceId}
              />
            )}
          <div className="scrollbar-hide flex w-full items-center gap-2 overflow-x-auto ps-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <InboxIcon
                channel={
                  (conversation?.contactInboxes[0]?.channel ??
                    "webchat") as ChannelType
                }
              />
              {conversation && (
                <ComposerTargetLanguage
                  conversation={conversation}
                  onPreviewEnabledChange={setPreviewEnabled}
                  previewEnabled={previewEnabled}
                  state={composerTranslation}
                />
              )}
            </div>

            <div
              className={cn(
                "message-toolbar shrink-0 items-center gap-2",
                richEditorOpen ? "hidden" : "flex",
              )}
            >
              {!hasFiles && (
                <InputMenu
                  bypassThreadControlLock={bypassThreadControlLock}
                  contactInbox={conversation?.contactInboxes[0]}
                  onSelectSavedReply={applySavedReply}
                  setContent={setContent}
                />
              )}
              {!isInstagramPostComment && (
                <>
                  <Button
                    aria-label="Attach file"
                    className="px-2 py-1.5 [&_svg]:size-5"
                    disabled={selectedMediaFiles.length > 0}
                    onClick={onClickAttachment}
                    type="button"
                    variant="ghost"
                  >
                    <PaperclipIcon aria-hidden="true" />
                  </Button>
                  <MediaLibraryTrigger
                    multiple={true}
                    onSelect={(file) => {
                      setSelectedMediaFiles([file])
                      form.setValue("mediaFileIds", [file.id], {
                        shouldValidate: true,
                      })
                    }}
                    onSelectMultiple={(pickedFiles) => {
                      setSelectedMediaFiles(pickedFiles)
                      form.setValue(
                        "mediaFileIds",
                        pickedFiles.map((file) => file.id),
                        { shouldValidate: true },
                      )
                    }}
                    workspaceId={conversation?.workspaceId ?? ""}
                  >
                    <Button
                      aria-label={t("mediaLibrary.openMediaLibrary")}
                      className="px-2 py-1.5 [&_svg]:size-5"
                      disabled={Array.isArray(files) && files.length > 0}
                      type="button"
                      variant="ghost"
                    >
                      <ImageIcon aria-hidden="true" />
                    </Button>
                  </MediaLibraryTrigger>
                </>
              )}
              <Button
                aria-label={t("actions.send")}
                className="px-2 py-1.5 [&_svg]:size-5"
                disabled={
                  !form.formState.isValid ||
                  form.formState.isSubmitting ||
                  isSendLocked ||
                  groupSendDisabled
                }
                type="submit"
                variant="ghost"
              >
                <SendHorizonalIcon
                  aria-hidden="true"
                  height="32px"
                  width="32px"
                />
              </Button>
            </div>
          </div>
        </form>
      </Form>
    </div>
  )
}
