import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"

const state = vi.hoisted(() => ({
  activeConversationId: "conversation",
  groupPolicy: {
    aiMode: "disabled",
    canManage: true,
    canSend: true,
    hasAiAgent: true,
  },
  conversations: [
    {
      id: "conversation",
      sourceId: undefined as string | undefined,
      additionalAttributes: undefined as Record<string, unknown> | undefined,
      contact: {
        fullName: "Taylor Finch",
        avatar: "https://example.com/avatar.jpg",
      },
      contactInboxes: [{ id: "inbox", channel: "messenger" }],
    },
  ],
}))

vi.mock("@/features/chat/store/chat-store-provider", () => ({
  useChatStore: (select: (value: typeof state) => unknown) => select(state),
}))
vi.mock("@/features/contacts/utils", () => ({
  useAvatarUrl: (contact: { avatar?: string }) => contact?.avatar || undefined,
}))
vi.mock("@/features/conversations/actions/enable-bot.action", () => ({
  enableBotAction: vi.fn(),
}))
vi.mock(
  "@/features/conversations/components/thread-control-pass-button",
  () => ({
    ThreadControlPassButton: () => null,
  }),
)
vi.mock(
  "@/features/conversations/components/thread-control-release-button",
  () => ({
    ThreadControlReleaseButton: () => null,
  }),
)
vi.mock(
  "@/features/conversations/components/update-conversation-assignee",
  () => ({
    UpdateConversationAssignee: () => null,
  }),
)
vi.mock("@/features/conversations/conversation-action", () => ({
  ConversationAction: () => <button type="button">Actions</button>,
}))
vi.mock(
  "@/features/integration-whatsapp/calling/voip/use-outbound-call-mode",
  () => ({
    useOutboundCallMode: () => ({}),
  }),
)
vi.mock(
  "@/features/integration-whatsapp/calling/voip/whatsapp-voip-call-button",
  () => ({
    WhatsappVoipCallButton: () => null,
  }),
)
vi.mock(
  "@/features/integration-whatsapp/calling/voip/whatsapp-voip-call-context",
  () => ({
    useOptionalWhatsappVoipCallContext: () => undefined,
  }),
)
vi.mock("@/hooks/routing", () => ({ useWorkspaceId: () => "workspace" }))
vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ execute: vi.fn(), isExecuting: false }),
}))
vi.mock("@/features/zalo-accounts/queries/use-group-inbox", () => ({
  useZaloGroupInbox: () => ({
    data: {
      group: { accessible: true, aiMode: state.groupPolicy.aiMode },
      canManage: state.groupPolicy.canManage,
      canSend: state.groupPolicy.canSend,
      hasAiAgent: state.groupPolicy.hasAiAgent,
    },
  }),
  useInvalidateZaloGroupInbox: () => vi.fn(),
}))
vi.mock("@/features/zalo-accounts/actions/update-group-policy.action", () => ({
  updateZaloAccountGroupPolicyAction: vi.fn(),
}))
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
vi.mock("@chatbotx.io/ui/components/ui/avatar", () => ({
  Avatar: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  AvatarImage: ({ src }: { src?: string }) =>
    src && <span data-src={src} data-testid="avatar" />,
  AvatarFallback: ({ children }: { children: ReactNode }) => (
    <span>{children}</span>
  ),
}))

const { default: MessageHead } = await import(
  "@/features/messages/message-head"
)

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(node: ReactNode) {
  act(() => root.render(node))
}

test("shows the Messenger contact's avatar beside the name", () => {
  render(<MessageHead />)
  const avatar = container.querySelector('[data-testid="avatar"]')
  expect(avatar?.getAttribute("data-src")).toBe(
    "https://example.com/avatar.jpg",
  )
  expect(avatar?.parentElement?.nextElementSibling?.textContent).toBe(
    "Taylor Finch",
  )
})

test("renders the Zalo library slot before other conversation actions", () => {
  state.conversations[0].contactInboxes[0].channel = "zaloAccount"
  try {
    const register = vi.fn<(node: HTMLDivElement | null) => void>()
    render(<MessageHead timelineSlotRef={register} />)
    const slot = register.mock.calls.find(
      ([node]) => node instanceof HTMLElement,
    )?.[0]
    expect(slot).toBeInstanceOf(HTMLElement)
    expect(slot?.nextElementSibling?.textContent).toBe("Actions")
  } finally {
    state.conversations[0].contactInboxes[0].channel = "messenger"
  }
})

function useGroupConversation(name: string) {
  const conversation = state.conversations[0]
  conversation.sourceId = "za:group:provider"
  conversation.additionalAttributes = {
    audience: {
      kind: "zaloAccountGroup",
      accountId: "account",
      groupId: "group",
      providerGroupId: "provider",
    },
  }
  conversation.contact.fullName = name
  conversation.contact.avatar = ""
  return () => {
    conversation.sourceId = undefined
    conversation.additionalAttributes = undefined
    conversation.contact.fullName = "Taylor Finch"
    conversation.contact.avatar = "https://example.com/avatar.jpg"
    state.groupPolicy.aiMode = "disabled"
    state.groupPolicy.canManage = true
    state.groupPolicy.canSend = true
    state.groupPolicy.hasAiAgent = true
  }
}

test.each([
  ["🔥 Đội bán hàng", "Đ"],
  ["👩‍💻 Équipe", "É"],
  ["✨ A\u0301nh sáng", "Á"],
  ["🔥 ✨", ""],
])("renders the group avatar for %s without changing the visible name", (name, initial) => {
  const restore = useGroupConversation(name)
  try {
    render(<MessageHead />)
    expect(container.textContent).toContain(name)
    const fallback =
      container.firstElementChild?.firstElementChild?.firstElementChild
    expect(fallback?.textContent).toBe(initial)
    if (!initial) {
      expect(fallback?.querySelector("svg.lucide-users-round")).not.toBeNull()
    }
  } finally {
    restore()
  }
})

test("shows the group's persisted AI mode and no direct-message bot action", () => {
  const restore = useGroupConversation("Team")
  try {
    state.groupPolicy.aiMode = "mentionOnly"
    render(<MessageHead />)
    expect(
      container.querySelector('[aria-label="zaloAccount.groupAi.label"]')
        ?.textContent,
    ).toBe("zaloAccount.mentionOnly")
    expect(
      container.querySelector(
        '[aria-label="actions.transferConversationToBot"]',
      ),
    ).toBeNull()
  } finally {
    restore()
  }
})

test("shows stored group AI policy read-only when the member cannot manage it", () => {
  const restore = useGroupConversation("Read-only group")
  try {
    state.groupPolicy.aiMode = "all"
    state.groupPolicy.canManage = false
    render(<MessageHead />)
    const control = container.querySelector<HTMLButtonElement>(
      '[aria-label="zaloAccount.groupAi.label"]',
    )
    expect(control?.disabled).toBe(true)
    expect(control?.textContent).toBe("zaloAccount.allMessages")
  } finally {
    restore()
  }
})
