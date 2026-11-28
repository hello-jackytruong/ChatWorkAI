// @vitest-environment jsdom

import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { MessageList } from "@/features/messages/message-list"
import type { MessageResourceWithRelations } from "@/features/messages/schema/resource"

let timeZone = "UTC"

const { virtuosoPropsRef } = vi.hoisted(() => ({
  virtuosoPropsRef: {
    current: null as {
      firstItemIndex: number
      startReached: () => void
    } | null,
  },
}))

const loadInitialMessagesMock = vi.fn()
const loadMoreMessagesMock = vi.fn()

const chatStoreState = {
  activeConversationId: "conversation-1" as string | null,
  conversations: [
    {
      id: "conversation-1",
      contactInboxes: [],
    },
    {
      id: "conversation-2",
      contactInboxes: [],
    },
  ],
  hasNextMessagePage: false,
  isLoadMoreMessage: false,
  lastPrependedCount: 0,
  loadInitialMessages: loadInitialMessagesMock,
  loadMoreMessages: loadMoreMessagesMock,
  markMessagesDeleted: vi.fn(),
  markMessagesRestored: vi.fn(),
  messages: [] as Partial<MessageResourceWithRelations>[],
  prependSeq: 0,
  setReplyToMessage: vi.fn(),
  updateMessageAttributes: vi.fn(),
  updateMessageText: vi.fn(),
}

type VirtuosoMockProps = {
  components: {
    Footer: () => ReactNode
    Header: () => ReactNode
    List: ({ children }: { children: ReactNode }) => ReactNode
  }
  data: { id: string; messageType: string }[]
  firstItemIndex: number
  itemContent: (
    index: number,
    message: { id: string; messageType: string },
  ) => ReactNode
  startReached: () => void
}

const HCM_TIMESTAMP = /Nov 29.*12:20/
const UTC_TIMESTAMP = /Nov 28.*5:20/
vi.mock("@/features/media-library/actions/create-file.action", () => ({
  saveZaloImagesToMediaLibraryAction: vi.fn(),
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
  useTimeZone: () => timeZone,
}))
vi.mock("@/features/translation/hooks/use-translation-settings", () => ({
  useTranslationSettings: () => ({ data: undefined }),
  useInvalidateTranslation: () => vi.fn(),
}))
vi.mock("@/features/translation/actions/preview-text.action", () => ({
  previewTranslationAction: vi.fn(),
}))
vi.mock(
  "@/features/translation/actions/update-conversation-state.action",
  () => ({
    updateConversationTranslationStateAction: vi.fn(),
  }),
)
vi.mock("@/features/translation/actions/request-messages.action", () => ({
  requestTranslationsAction: vi.fn(),
}))

vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ execute: vi.fn() }),
}))

vi.mock("@/hooks/routing", () => ({
  useWorkspaceId: () => "workspace-1",
}))

vi.mock("@/features/chat/store/chat-store-provider", () => ({
  useChatStore: <T,>(selector: (state: typeof chatStoreState) => T) =>
    selector(chatStoreState),
}))

vi.mock("@/features/messages/actions/change-message-attributes.action", () => ({
  changeMessageAttributesAction: vi.fn(),
}))

vi.mock("@/features/messages/actions/delete-message.action", () => ({
  deleteMessageAction: vi.fn(),
}))

vi.mock("@/features/messages/actions/edit-message.action", () => ({
  editMessageAction: vi.fn(),
}))

vi.mock("@/features/conversations/components/conversation-info", () => ({
  ConversationInfo: () => null,
}))

vi.mock("@/features/messages/components/resend-message-button", () => ({
  ResendMessageButton: () => null,
}))
vi.mock("@/features/messages/components/zalo-account-message-actions", () => ({
  ZaloAccountMessageActions: () => null,
}))
vi.mock("@/features/messages/components/zalo-album-bubble", () => ({
  ZaloAlbumBubble: () => null,
}))
vi.mock("@/features/messages/components/message-item", () => ({
  MessageItem: ({
    message,
    zaloInboxPresentation,
  }: {
    message: MessageResourceWithRelations
    zaloInboxPresentation?: {
      sender?: { name?: string }
      timestamp?: string
      showDelivery?: boolean
    }
  }) => (
    <span
      data-delivery={zaloInboxPresentation?.showDelivery || undefined}
      data-id={message.id}
      data-sender={zaloInboxPresentation?.sender?.name}
      data-timestamp={zaloInboxPresentation?.timestamp}
    />
  ),
}))
vi.mock(
  "@/features/messages/components/zalo-account-saved-content-dialog",
  () => ({
    ZaloAccountSavedContentDialog: () => null,
  }),
)
vi.mock("@/features/messages/actions/zalo-timeline.action", () => ({
  lookupZaloQuoteAction: vi.fn(),
  searchZaloTimelineAction: vi.fn(),
}))
vi.mock("@/features/zalo-accounts/actions/history-sync.action", () => ({
  getZaloHistorySyncStatusAction: vi.fn(),
  resumeZaloHistorySyncAction: vi.fn(),
  startZaloHistorySyncAction: vi.fn(),
}))

vi.mock("@/features/messages/lib/private-reply", () => ({
  canPrivateReplyToComment: () => false,
}))

vi.mock("react-virtuoso", () => ({
  Virtuoso: ({
    components: { Footer, Header, List },
    data,
    firstItemIndex,
    itemContent,
    startReached,
  }: VirtuosoMockProps) => {
    virtuosoPropsRef.current = { firstItemIndex, startReached }
    return (
      <div data-first-item-index={firstItemIndex} data-testid="message-list">
        <Header />
        <List>
          {data.map((message, index) => (
            <div key={message.id}>{itemContent(index, message)}</div>
          ))}
        </List>
        <Footer />
      </div>
    )
  },
}))

describe("MessageList", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    chatStoreState.activeConversationId = "conversation-1"
    chatStoreState.hasNextMessagePage = false
    chatStoreState.isLoadMoreMessage = false
    chatStoreState.lastPrependedCount = 0
    chatStoreState.messages = []
    chatStoreState.prependSeq = 0
    timeZone = "UTC"
    virtuosoPropsRef.current = null
    loadInitialMessagesMock.mockReset()
    loadMoreMessagesMock.mockReset()
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  const render = () => {
    act(() => {
      root.render(<MessageList />)
    })
  }

  test("keeps delivery on the latest outgoing Zalo message after a later customer reply and prepended history", () => {
    const conversation = chatStoreState.conversations[0]
    if (!conversation) {
      throw new Error("Missing conversation fixture")
    }
    const inboxes = conversation.contactInboxes
    const inbox = {
      id: "zalo",
      channel: "zaloAccount",
      inboxId: "account",
      sourceId: "contact",
    }
    Object.assign(conversation, { contactInboxes: [inbox] })
    const message = (
      id: string,
      createdAt: string,
      fields: Partial<MessageResourceWithRelations>,
    ): Partial<MessageResourceWithRelations> => ({
      id,
      conversationId: conversation.id,
      contactInboxId: inbox.id,
      createdAt: new Date(createdAt),
      messageType: "outgoing",
      type: "message",
      ...fields,
    })
    try {
      chatStoreState.messages = [
        message("a", "2026-11-28T17:10:00Z", {
          senderType: "user",
          user: { name: "Linh" } as MessageResourceWithRelations["user"],
        }),
        message("b", "2026-11-28T17:20:00Z", {
          senderType: "user",
          user: { name: "Anh" } as MessageResourceWithRelations["user"],
        }),
        message("c", "2026-11-28T17:25:00Z", {
          messageType: "incoming",
        }),
      ]
      chatStoreState.hasNextMessagePage = true
      render()
      expect(
        container
          .querySelector("[data-delivery=true]")
          ?.getAttribute("data-id"),
      ).toBe("b")
      expect(
        container.querySelector('[data-id="a"]')?.getAttribute("data-sender"),
      ).toBe("Linh")
      expect(
        container.querySelector('[data-id="b"]')?.getAttribute("data-sender"),
      ).toBe("Anh")
      expect(
        container
          .querySelector('[data-id="b"]')
          ?.getAttribute("data-timestamp"),
      ).toMatch(UTC_TIMESTAMP)

      timeZone = "Asia/Ho_Chi_Minh"
      chatStoreState.messages = [
        message("older", "2026-11-27T17:00:00Z", { senderType: "bot" }),
        ...chatStoreState.messages,
      ]
      chatStoreState.prependSeq++
      chatStoreState.lastPrependedCount = 1
      render()
      expect(
        Array.from(container.querySelectorAll("[data-delivery=true]")).map(
          (node) => node.getAttribute("data-id"),
        ),
      ).toEqual(["b"])
      expect(
        container
          .querySelector('[data-id="b"]')
          ?.getAttribute("data-timestamp"),
      ).toMatch(HCM_TIMESTAMP)
    } finally {
      conversation.contactInboxes = inboxes
    }
  })

  test("uses the initial loader for a seeded active conversation", async () => {
    render()

    await vi.waitFor(() => {
      expect(loadInitialMessagesMock).toHaveBeenCalledWith("workspace-1", 20)
    })
    expect(loadMoreMessagesMock).not.toHaveBeenCalled()
  })

  test("uses the initial loader again after switching conversations", async () => {
    render()

    await vi.waitFor(() => {
      expect(loadInitialMessagesMock).toHaveBeenCalledTimes(1)
    })

    chatStoreState.activeConversationId = "conversation-2"
    render()

    await vi.waitFor(() => {
      expect(loadInitialMessagesMock).toHaveBeenCalledTimes(2)
    })
    expect(loadInitialMessagesMock).toHaveBeenLastCalledWith("workspace-1", 20)
    expect(loadMoreMessagesMock).not.toHaveBeenCalled()
  })

  test("shifts the list index by only the prepended count when realtime also appends", () => {
    const olderMessage = {
      id: "message-0",
      messageType: "incoming",
    }
    const existingMessage = {
      id: "message-1",
      messageType: "incoming",
    }
    const incomingMessage = {
      id: "message-2",
      messageType: "incoming",
    }
    chatStoreState.hasNextMessagePage = true
    chatStoreState.messages = [existingMessage]

    render()

    const startReached = virtuosoPropsRef.current?.startReached
    expect(startReached).toBeDefined()
    act(() => {
      startReached?.()
    })
    expect(loadMoreMessagesMock).toHaveBeenCalledWith("workspace-1", 20)

    chatStoreState.lastPrependedCount = 1
    chatStoreState.messages = [olderMessage, existingMessage, incomingMessage]
    chatStoreState.prependSeq = 1
    render()

    expect(
      container
        .querySelector("[data-testid='message-list']")
        ?.getAttribute("data-first-item-index"),
    ).toBe("99999")
  })

  test("measures message spacing inside virtuoso items", () => {
    chatStoreState.messages = [{ id: "message-1", messageType: "incoming" }]

    render()

    const list = container.querySelector(".virtuoso-item-list")
    expect(list?.className).toBe("virtuoso-item-list flex flex-col")
    expect(
      list?.firstElementChild?.firstElementChild?.classList.contains("pb-1.5"),
    ).toBe(true)
    expect(container.querySelector(".h-3")).not.toBeNull()
  })
})

// Keep Zalo server actions outside these client-only regression fixtures.
vi.mock("@/features/zalo-accounts/actions/group-inbox.action", () => ({
  getZaloGroupInboxAction: vi.fn(),
  updateZaloGroupTagAction: vi.fn(),
}))
vi.mock("@/features/zalo-accounts/queries/use-group-identities", () => ({
  useZaloGroupIdentities: () => new Map(),
}))
vi.mock("@/features/zalo-accounts/actions/message-activity.action", () => ({
  getZaloMessageActivityDetailsAction: vi.fn(),
  sendZaloInboxTypingAction: vi.fn(),
  setZaloMessageReactionAction: vi.fn(),
}))
vi.mock("@/features/zalo-accounts/queries/use-group-inbox", () => ({
  useZaloGroupInbox: () => ({ data: undefined }),
}))
vi.mock("@/features/zalo-accounts/queries/use-group-message-state", () => ({
  useZaloMessageState: () => ({ data: undefined }),
  zaloMessageStateKey: (workspaceId: string) => [
    "zalo-message-state",
    workspaceId,
  ],
}))

// Server actions are transformed by Next in production; dedicated ZA action tests cover them.
vi.mock("@/features/messages/components/zalo-account-message-actions", () => ({
  ZaloAccountMessageActions: () => null,
}))

vi.mock("@/features/messages/components/zalo-pinned-messages", () => ({
  ZaloGroupPinnedMessages: () => null,
}))
