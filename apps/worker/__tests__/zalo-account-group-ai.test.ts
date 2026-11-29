import type { IntegrationJobZaloAccountGroupMessage } from "@chatbotx.io/worker-config"
import { beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  addAiJob: vi.fn(),
  addChatJob: vi.fn(),
  createAudience: vi.fn(),
  getAiAudience: vi.fn(),
  validateAudience: vi.fn(),
  getGroup: vi.fn(),
  findAccount: vi.fn(),
  replyToGroupMessage: vi.fn(),
  receive: vi.fn(),
  findAgent: vi.fn(),
  findInbox: vi.fn(),
  findConversation: vi.fn(),
  findWorkspace: vi.fn(),
  findMessage: vi.fn(),
  visible: vi.fn(),
  generate: vi.fn(),
}))

vi.mock("@chatbotx.io/automated-response", () => ({
  automatedResponseService: { replyToGroupMessage: mocks.replyToGroupMessage },
}))
vi.mock("@chatbotx.io/business/zalo-account", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@chatbotx.io/business/zalo-account")
  >()),
  zaloAccountGroupService: {
    createAudience: mocks.createAudience,
    getAiAudience: mocks.getAiAudience,
    validateAudience: mocks.validateAudience,
    get: mocks.getGroup,
  },
  zaloAccountService: { findById: mocks.findAccount },
  zaloAccountMessageRecallService: {
    isResolvedMessageOrdinarilyVisible: mocks.visible,
  },
}))
vi.mock("@chatbotx.io/business/zalo-account/group-inbox", () => ({
  zaloAccountGroupInboxService: { receive: mocks.receive },
}))
vi.mock("@chatbotx.io/business", () => ({
  aiAgentService: { findForInbox: mocks.findAgent },
  contactInboxService: { findByIdForWorkspace: mocks.findInbox },
  conversationService: { findBy: mocks.findConversation },
  messageService: { findWithAttachments: mocks.findMessage },
  workspaceService: {
    findById: mocks.findWorkspace,
    isActiveNow: () => true,
  },
}))
vi.mock("@chatbotx.io/worker-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chatbotx.io/worker-config")>()),
  aiAgentQueue: { add: mocks.addAiJob },
  chatQueue: { add: mocks.addChatJob },
}))
vi.mock("../src/integration/handlers/automated-response/replies", () => ({
  generateAIReplyText: mocks.generate,
}))

import { receiveZaloAccountGroupMessage } from "../src/integration/handlers/zalo-account-group-message"

const conversation = {
  id: "conv-1",
  workspaceId: "w",
  contactId: "anchor",
  botEnabled: false,
}
const contactInbox = {
  id: "inbox-contact-1",
  contactId: "anchor",
  contactKind: "channelGroup",
}
const audience = {
  kind: "zaloAccountGroup",
  workspaceId: "w",
  accountId: "account",
  groupId: "group",
  providerGroupId: "thread",
  groupPolicyEpoch: 4,
  accountPolicyEpoch: 3,
  contactInboxId: contactInbox.id,
  conversationId: conversation.id,
  origin: "ai",
  aiRevision: "revision",
  senderId: "member",
}
const baseMessage = {
  providerMessageId: "provider-message",
  threadId: "thread",
  threadType: "group",
  senderId: "member",
  timestampMs: Date.now(),
  msgType: "webchat",
  isSelf: false,
  text: "Is the shop open?",
  attachments: [],
  mentions: [],
} satisfies IntegrationJobZaloAccountGroupMessage["data"]["message"]
const input = {
  workspaceId: "w",
  inboxId: "inbox-1",
  accountId: "account",
  accountPolicyEpoch: 3,
  groupPolicyEpoch: 4,
  message: baseMessage,
}

beforeEach(() => {
  vi.resetAllMocks()
  const message = {
    id: "message-1",
    createdAt: new Date(baseMessage.timestampMs),
    senderType: "contact",
    messageType: "incoming",
    sourceId: "za:account:group:thread:provider-message",
    contactInboxId: contactInbox.id,
    contentAttributes: { zaloAccount: { group: baseMessage } },
    text: baseMessage.text,
  }
  mocks.receive.mockImplementation(async (_input, callback) => {
    await callback({ message, conversation, contactInbox })
  })
  mocks.findMessage.mockResolvedValue(message)
  mocks.visible.mockResolvedValue(true)
  mocks.getAiAudience.mockResolvedValue(audience)
  mocks.validateAudience.mockResolvedValue(true)
  mocks.getGroup.mockResolvedValue({
    accessible: true,
    receiveEnabled: true,
    automationMode: "all",
  })
  mocks.findAccount.mockResolvedValue({
    groupMessagingEnabled: true,
    zaloUid: "me",
  })
  mocks.findAgent.mockResolvedValue({ id: "agent-1" })
  mocks.findInbox.mockResolvedValue(contactInbox)
  mocks.findConversation.mockResolvedValue(conversation)
  mocks.generate.mockResolvedValue({ text: "Yes, we are open." })
})

it("enqueues one reply identity for the exact group and member even if delivery is retried", async () => {
  await receiveZaloAccountGroupMessage(input)
  await receiveZaloAccountGroupMessage(input)

  expect(mocks.addAiJob).toHaveBeenCalledTimes(2)
  expect(mocks.addAiJob).toHaveBeenCalledWith(
    "processZaloAccountGroupAi",
    expect.objectContaining({
      data: expect.objectContaining({
        groupAudience: audience,
        messageId: "message-1",
      }),
    }),
    expect.objectContaining({ jobId: "zalo-group-ai-message-1" }),
  )
  expect(mocks.addAiJob.mock.calls[0]?.[2]).toEqual(
    mocks.addAiJob.mock.calls[1]?.[2],
  )
})

it("keeps existing rule precedence and suppresses AI for self, disabled policy, history and missing agents", async () => {
  mocks.createAudience.mockResolvedValue({ ...audience, origin: "automation" })
  mocks.replyToGroupMessage.mockResolvedValueOnce(true)
  await receiveZaloAccountGroupMessage(input)
  expect(mocks.replyToGroupMessage).toHaveBeenCalledOnce()

  await receiveZaloAccountGroupMessage({
    ...input,
    message: { ...baseMessage, isSelf: true },
  })
  mocks.getAiAudience.mockResolvedValueOnce(null)
  await receiveZaloAccountGroupMessage(input)
  mocks.findAgent.mockResolvedValueOnce(undefined)
  await receiveZaloAccountGroupMessage(input)
  mocks.receive.mockResolvedValueOnce(undefined)
  await receiveZaloAccountGroupMessage(input)

  expect(mocks.addAiJob).not.toHaveBeenCalled()
})

it("generates a text reply and sends it only through the captured group audience", async () => {
  const { processZaloAccountGroupAi } = await import(
    "../src/ai-agent/handlers/zalo-account-group-ai"
  )
  await receiveZaloAccountGroupMessage(input)
  await processZaloAccountGroupAi(mocks.addAiJob.mock.calls[0]?.[1].data)

  expect(mocks.generate).toHaveBeenCalledOnce()
  expect(mocks.generate).toHaveBeenCalledWith(
    expect.objectContaining({
      conversation,
      contactInbox,
      aiAgent: { id: "agent-1" },
      messages: [
        expect.objectContaining({
          content: expect.stringContaining(baseMessage.text),
        }),
      ],
    }),
  )
  expect(mocks.addChatJob).toHaveBeenCalledOnce()
  expect(mocks.addChatJob).toHaveBeenCalledWith(
    "sendChatMessage",
    expect.objectContaining({
      data: expect.objectContaining({
        groupAudience: audience,
        text: "Yes, we are open.",
      }),
    }),
    expect.objectContaining({ jobId: "zalo-group-ai-send-message-1" }),
  )
})

it("checks the current authorization again after model generation", async () => {
  const { processZaloAccountGroupAi } = await import(
    "../src/ai-agent/handlers/zalo-account-group-ai"
  )
  await receiveZaloAccountGroupMessage(input)
  mocks.validateAudience
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false)
  await processZaloAccountGroupAi(mocks.addAiJob.mock.calls[0]?.[1].data)

  expect(mocks.generate).toHaveBeenCalledOnce()
  expect(mocks.addChatJob).not.toHaveBeenCalled()
})

it("skips a queued response if AI was switched off before the model starts", async () => {
  const { processZaloAccountGroupAi } = await import(
    "../src/ai-agent/handlers/zalo-account-group-ai"
  )
  await receiveZaloAccountGroupMessage(input)
  mocks.validateAudience.mockResolvedValueOnce(false)
  await processZaloAccountGroupAi(mocks.addAiJob.mock.calls[0]?.[1].data)

  expect(mocks.generate).not.toHaveBeenCalled()
  expect(mocks.addChatJob).not.toHaveBeenCalled()
})

it("never queues AI for a system or unsupported message", async () => {
  mocks.receive.mockImplementationOnce(async (_input, callback) => {
    await callback({
      message: {
        id: "system-1",
        senderType: "system",
        messageType: "activity",
      },
      conversation,
      contactInbox,
    })
  })
  await receiveZaloAccountGroupMessage(input)
  await receiveZaloAccountGroupMessage({
    ...input,
    message: {
      ...input.message,
      unsupported: { reason: "unsupported_content" },
    },
  })

  expect(mocks.addAiJob).not.toHaveBeenCalled()
})

it("does not pass a recalled group message to the model", async () => {
  const { processZaloAccountGroupAi } = await import(
    "../src/ai-agent/handlers/zalo-account-group-ai"
  )
  await receiveZaloAccountGroupMessage(input)
  mocks.visible.mockResolvedValueOnce(false)
  await processZaloAccountGroupAi(mocks.addAiJob.mock.calls[0]?.[1].data)

  expect(mocks.generate).not.toHaveBeenCalled()
  expect(mocks.addChatJob).not.toHaveBeenCalled()
})

it("rejects an invalid job audience before consulting group data", async () => {
  const { processZaloAccountGroupAi } = await import(
    "../src/ai-agent/handlers/zalo-account-group-ai"
  )
  await receiveZaloAccountGroupMessage(input)
  await processZaloAccountGroupAi({
    ...mocks.addAiJob.mock.calls[0]?.[1].data,
    groupAudience: { ...audience, providerGroupId: "" },
  })
  expect(mocks.validateAudience).not.toHaveBeenCalled()
  expect(mocks.generate).not.toHaveBeenCalled()
})
