import { beforeEach, expect, test, vi } from "vitest"
import {
  readPilotSource,
  runPilotOperation,
} from "@/features/agentos/lib/run-operation"

const m = vi.hoisted(() => ({
  member: vi.fn(),
  conversation: vi.fn(),
  contactInbox: vi.fn(),
  agent: vi.fn(),
  connection: vi.fn(),
  list: vi.fn(),
  find: vi.fn(),
  account: vi.fn(),
  send: vi.fn(),
  inspect: vi.fn(),
  runtime: vi.fn(),
}))
vi.mock("@/lib/workspace-quota", () => ({ assertWorkspaceNotBlocked: vi.fn() }))
vi.mock("@/env", () => ({
  env: {
    AGENTOS_WORKSPACE_IDS: "11,13",
    AGENTOS_INTERNAL_SECRET: "configured",
    AGENTOS_URL: "http://localhost",
  },
}))
vi.mock("@chatbotx.io/business", () => ({
  workspaceMemberService: { findMembership: m.member },
  contactInboxService: { findByIdForWorkspace: m.contactInbox },
  integrationOpenAIService: { findByWorkspaceId: m.connection },
  isWorkspaceScheduledForDeletion: () => false,
  aiAgentService: { findByIdForWorkspace: m.agent },
}))
vi.mock("@/lib/public-api/member-scope", () => ({
  assertConversationAccessForCaller: m.conversation,
}))
vi.mock("@/features/messages/queries", () => ({
  listMessages: m.list,
  findMessage: m.find,
}))
vi.mock("@chatbotx.io/business/zalo-account", () => ({
  zaloAccountService: { findByInboxId: m.account },
}))
vi.mock("@chatbotx.io/business/zalo-account/canonical-send", () => ({
  zaloAccountCanonicalSendService: { send: m.send, getOutcome: m.inspect },
}))
vi.mock("@/features/agentos/lib/runtime", () => ({ pilotRequest: m.runtime }))

const target = {
  workspaceId: "11",
  conversationId: "23",
  contactInboxId: "31",
  agentId: "41",
}
const actor = { userId: "51", isSupportSession: false }
const runId = "8eb0f669-d463-40f3-b02d-d090328337c1"
const bindingPattern = /^[a-f0-9]{64}$/
const approve = { ...target, action: "approve" as const, runId }
const state = (status: string) => ({
  status,
  run_id: runId,
  text: "",
  draft: "Confirmed",
})

beforeEach(() => {
  vi.resetAllMocks()
  m.member.mockResolvedValue({
    role: "owner",
    permissions: { superAdmin: true },
    userId: actor.userId,
    workspace: { ownerId: "51" },
  })
  m.conversation.mockResolvedValue({
    id: target.conversationId,
    contactId: "7",
    sourceId: null,
  })
  m.contactInbox.mockResolvedValue({
    id: "31",
    contactId: "7",
    inboxId: "6",
    channel: "zaloAccount",
    contactKind: "person",
  })
  m.agent.mockResolvedValue({
    id: "41",
    name: "Sales",
    javisCanSend: true,
    models: [{ provider: "openai", model: "gpt-4o-mini" }],
    introduction: "Ask me about this customer.",
    prompt: "Use sources",
    messages: [],
  })
  m.connection.mockResolvedValue({
    auth: { authType: "secretText", secretText: "test-only" },
  })
  m.account.mockResolvedValue({ id: "9" })
  m.send.mockResolvedValue({ sentCount: 1, messageIds: ["provider-123"] })
})

test("disabled, support and non-admin actors cannot read history or contact the runtime", async () => {
  const input = { ...target, action: "status" as const }
  await expect(
    runPilotOperation({ ...input, workspaceId: "1" }, actor),
  ).rejects.toThrow()
  await expect(
    runPilotOperation(input, { ...actor, isSupportSession: true }),
  ).rejects.toThrow()
  m.member.mockResolvedValue({
    role: "agent",
    permissions: {},
    userId: actor.userId,
    workspace: { ownerId: "51" },
  })
  await expect(runPilotOperation(input, actor)).rejects.toThrow()
  expect(m.runtime).not.toHaveBeenCalled()
})

test("a contact inbox from another contact cannot be used to ground a question", async () => {
  m.contactInbox.mockResolvedValue({ id: "31", contactId: "999" })
  await expect(
    runPilotOperation({ ...target, action: "chat", message: "When?" }, actor),
  ).rejects.toThrow()
  expect(m.list).not.toHaveBeenCalled()
  expect(m.runtime).not.toHaveBeenCalled()
})

test("only a first successful approval dispatches the immutable text to the bound channel", async () => {
  m.runtime
    .mockResolvedValueOnce(state("dispatch"))
    .mockResolvedValueOnce(state("applied"))
    .mockResolvedValueOnce(state("applied"))
  await runPilotOperation(approve, actor)
  await runPilotOperation(approve, actor)
  expect(m.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      contactInboxId: "31",
      accountId: "9",
      text: "Confirmed",
      commandId: expect.stringContaining(runId),
    }),
  )
  expect(m.runtime).toHaveBeenCalledWith(
    "settle",
    expect.objectContaining({ outcome: "applied", receipt: "provider-123" }),
  )
})

test("membership lost across the approval claim prevents dispatch", async () => {
  m.member
    .mockResolvedValueOnce({
      role: "owner",
      permissions: { superAdmin: true },
      userId: actor.userId,
    })
    .mockResolvedValue(null)
  m.runtime.mockResolvedValue(state("dispatch"))
  await expect(runPilotOperation(approve, actor)).rejects.toThrow()
  expect(m.send).not.toHaveBeenCalled()
})

test("chat grounds only visible text from the selected inbox, without dispatching", async () => {
  const createdAt = new Date("2026-11-11T01:01:01Z")
  const visible = {
    id: "81",
    createdAt,
    text: "At 16:00.",
    messageType: "incoming",
    contactInboxId: "31",
    conversationId: "23",
  }
  m.list.mockResolvedValue({
    data: [
      visible,
      { ...visible, id: "82", contactInboxId: "999" },
      { ...visible, id: "83", messageType: "activity" },
      { ...visible, id: "84", deletedAt: createdAt },
    ],
  })
  m.runtime.mockResolvedValue(state("answered"))
  await runPilotOperation(
    { ...target, action: "chat", message: "What time?" },
    actor,
  )
  expect(m.runtime).toHaveBeenCalledExactlyOnceWith(
    "chat",
    expect.objectContaining({
      workspace_id: "11",
      user_id: "51",
      conversation_id: "23",
      contact_inbox_id: "31",
      agent_id: "41",
      target_version: expect.stringMatching(bindingPattern),
      can_propose: true,
      agent_prompt: "Use sources",
      model_id: "gpt-4o-mini",
      introduction: "Ask me about this customer.",
      sources: [{ id: `81@${createdAt.toISOString()}`, text: "At 16:00." }],
    }),
  )
  expect(m.send).not.toHaveBeenCalled()
})

test("status reconciles confirmed evidence from an ambiguous send without dispatch", async () => {
  m.runtime
    .mockResolvedValueOnce(state("unknown"))
    .mockResolvedValueOnce(state("applied"))
  m.inspect.mockResolvedValue({
    status: "applied",
    messageIds: ["provider-123"],
  })
  await runPilotOperation({ ...target, action: "status" }, actor)
  expect(m.inspect).toHaveBeenCalledWith(
    expect.objectContaining({
      contactInboxId: "31",
      commandId: `agentos-${runId}`,
    }),
  )
  expect(m.runtime).toHaveBeenCalledWith(
    "settle",
    expect.objectContaining({
      run_id: runId,
      outcome: "applied",
      receipt: "provider-123",
    }),
  )
  expect(m.send).not.toHaveBeenCalled()
})

test("a lost channel response stays unknown when no independent evidence is available", async () => {
  m.runtime
    .mockResolvedValueOnce(state("dispatch"))
    .mockResolvedValueOnce(state("unknown"))
  m.send.mockRejectedValue(new Error("upstream timeout"))
  m.inspect.mockRejectedValue(new Error("unavailable"))
  await runPilotOperation(approve, actor)
  expect(m.runtime).toHaveBeenCalledWith(
    "settle",
    expect.objectContaining({ outcome: "unknown" }),
  )
  expect(m.send).toHaveBeenCalledTimes(1)
})

test.each([
  [
    "unknown",
    { status: "pending", messageId: "local-31" },
    { outcome: "queued", receipt: "local-31" },
  ],
  ["queued", { status: "unknown" }, { outcome: "unknown" }],
] as const)("reconciles %s with a later canonical observation without sending", async (status, record, evidence) => {
  m.runtime
    .mockResolvedValueOnce(state(status))
    .mockResolvedValueOnce(state(evidence.outcome))
  m.inspect.mockResolvedValue(record)
  await runPilotOperation({ ...target, action: "status" }, actor)
  expect(m.runtime).toHaveBeenCalledWith(
    "settle",
    expect.objectContaining(evidence),
  )
  expect(m.send).not.toHaveBeenCalled()
})

test("the source lookup refuses a message from a different conversation in the workspace", async () => {
  m.find.mockResolvedValue({
    id: "81",
    conversationId: "99",
    contactInboxId: "31",
    text: "hidden",
    sourceId: null,
  })
  await expect(
    readPilotSource(
      { ...target, messageId: "81", createdAt: "2026-11-11T01:01:01.000Z" },
      actor,
    ),
  ).rejects.toThrow()
})

test("an actor removed while the model runs cannot receive the response", async () => {
  m.list.mockResolvedValue({ data: [] })
  m.runtime.mockImplementation(() => {
    m.member.mockResolvedValue(null)
    return state("answered")
  })
  await expect(
    runPilotOperation(
      { ...target, action: "chat", message: "What time?" },
      actor,
    ),
  ).rejects.toThrow()
  expect(m.runtime).toHaveBeenCalledTimes(1)
})

test("unsupported channels cannot acquire an approval claim", async () => {
  m.contactInbox.mockResolvedValue({
    id: "31",
    contactId: "7",
    inboxId: "6",
    channel: "webchat",
    contactKind: "person",
  })
  await expect(runPilotOperation(approve, actor)).rejects.toThrow()
  expect(m.runtime).not.toHaveBeenCalled()
  expect(m.send).not.toHaveBeenCalled()
})

test("a read-only channel receives source access without the send-proposal tool", async () => {
  m.contactInbox.mockResolvedValue({
    id: "31",
    contactId: "7",
    inboxId: "6",
    channel: "webchat",
    contactKind: "person",
  })
  m.list.mockResolvedValue({ data: [] })
  m.runtime.mockResolvedValue(state("answered"))
  await runPilotOperation(
    { ...target, action: "chat", message: "What time?" },
    actor,
  )
  expect(m.runtime).toHaveBeenCalledWith(
    "chat",
    expect.objectContaining({ can_propose: false }),
  )
  expect(m.account).not.toHaveBeenCalled()
})

test("a missing native model or workspace credential prevents inference and has a distinct setup error", async () => {
  const input = { ...target, action: "chat" as const, message: "When?" }
  m.agent.mockResolvedValueOnce({
    models: [
      { kind: "openaiCompatible", model: "gpt-4o-mini", integrationId: "88" },
    ],
  })
  await expect(runPilotOperation(input, actor)).rejects.toMatchObject({
    code: "PILOT_MODEL_REQUIRED",
  })
  expect(m.connection).not.toHaveBeenCalled()
  m.connection.mockResolvedValueOnce(undefined)
  await expect(runPilotOperation(input, actor)).rejects.toMatchObject({
    code: "PILOT_CONNECTION_REQUIRED",
  })
  expect(m.runtime).not.toHaveBeenCalled()
})

test("the chat payload contains only the selected native model ID and public introduction", async () => {
  m.list.mockResolvedValue({ data: [] })
  m.agent.mockResolvedValue({
    models: [
      { provider: "gemini", model: "other" },
      { provider: "openai", model: "one" },
      { provider: "openai", model: "two" },
    ],
    introduction: "Member greeting",
    messages: [{ role: "assistant", content: "Internal starter" }],
  })
  m.runtime.mockResolvedValue({ status: "empty", run_id: null, text: "" })
  await runPilotOperation(
    { ...target, action: "chat", message: "Hello" },
    actor,
  )
  const payload = m.runtime.mock.calls[0]?.[1]
  expect(payload.model_id).toBe("one")
  expect(payload.introduction).toBe("Member greeting")
  expect(JSON.stringify(payload)).not.toContain("test-only")
  expect(JSON.stringify(payload)).not.toContain("Internal starter")
  expect(
    (await runPilotOperation({ ...target, action: "status" }, actor))
      .introduction,
  ).toBe("Member greeting")
})

test("an agent with sending disabled can read, reject, and inspect pending drafts without claiming them", async () => {
  m.agent.mockResolvedValue({
    models: [{ provider: "openai", model: "gpt-4o-mini" }],
    javisCanSend: false,
  })
  m.list.mockResolvedValue({ data: [] })
  m.runtime.mockResolvedValue(state("pending"))
  await runPilotOperation(
    { ...target, action: "chat", message: "Read this" },
    actor,
  )
  expect(m.runtime).toHaveBeenCalledWith(
    "chat",
    expect.objectContaining({ can_propose: false }),
  )
  const result = await runPilotOperation({ ...target, action: "status" }, actor)
  expect(result.can_approve).toBe(false)
  await expect(runPilotOperation(approve, actor)).rejects.toMatchObject({
    code: "FORBIDDEN",
  })
  await runPilotOperation({ ...target, action: "reject", runId }, actor)
  expect(m.runtime).toHaveBeenCalledWith(
    "reject",
    expect.objectContaining({ run_id: runId }),
  )
  expect(m.runtime.mock.calls.map(([op]) => op)).not.toContain("claim")
  expect(m.send).not.toHaveBeenCalled()
})

test("revoking an agent’s send permission during claim settles the unsent draft as failed", async () => {
  m.agent
    .mockResolvedValueOnce({ javisCanSend: true })
    .mockResolvedValue({ javisCanSend: false })
  m.runtime
    .mockResolvedValueOnce(state("dispatch"))
    .mockResolvedValueOnce(state("failed"))
  const result = await runPilotOperation(approve, actor)
  expect(result.status).toBe("failed")
  expect(m.runtime).toHaveBeenCalledWith(
    "settle",
    expect.objectContaining({
      outcome: "failed",
      receipt: "agent_send_disabled",
    }),
  )
  expect(m.send).not.toHaveBeenCalled()
})
