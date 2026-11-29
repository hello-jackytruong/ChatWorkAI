import { beforeEach, expect, test, vi } from "vitest"
import { workspaceSendCallback } from "@/features/agentos/lib/workspace-send"

const m = vi.hoisted(() => ({
  authorize: vi.fn(),
  grant: vi.fn(),
  member: vi.fn(),
  account: vi.fn(),
  inspect: vi.fn(),
}))
vi.mock("@/features/agentos/lib/access", () => ({ authorize: m.authorize }))
vi.mock("@/features/agentos/lib/workspace-access", () => ({
  authorizeWorkspaceAssistant: m.member,
  resolveWorkspaceAgent: m.grant,
}))
vi.mock("@chatbotx.io/business", () => ({
  contactService: {
    findByIdOrFail: async () => ({ id: "41", fullName: "Alice" }),
  },
  inboxService: { findByIdOrFail: async () => ({ name: "Support" }) },
}))
vi.mock("@chatbotx.io/business/zalo-account", () => ({
  zaloAccountService: { findByInboxId: m.account },
}))
vi.mock("@chatbotx.io/business/zalo-account/canonical-send", () => ({
  zaloAccountCanonicalSendService: { getOutcome: m.inspect },
}))

const scope = {
  workspace_id: "11",
  user_id: "owner",
  agent_id: "22",
  run_id: "329d26df-5403-429c-804b-842af811b62f",
}
const target = { conversationId: "51", contactInboxId: "61", contactId: "41" }
const inbox = {
  id: "61",
  channel: "zaloAccount",
  sourceId: "provider-uid",
  contactId: "41",
  inboxId: "71",
}
const decimalId = /^\d+$/u
const versionHash = /^[a-f0-9]{64}$/u
function prepare() {
  return workspaceSendCallback({
    ...scope,
    tool: "prepare_message",
    arguments: { ...target, text: "Hello" },
  })
}
beforeEach(() => {
  vi.resetAllMocks()
  m.grant.mockResolvedValue({ id: "22", mcpGroups: ["send"] })
  m.authorize.mockResolvedValue(inbox)
  m.account.mockResolvedValue({ id: "81" })
})
test("prepares one channel-pinned recipient with a server-created command identity and refuses missing access", async () => {
  const { result } = await (await prepare()).json()
  expect(result.proposed).toEqual({
    text: "Hello",
    conversationId: "51",
    inboxId: "71",
    clientId: expect.stringMatching(decimalId),
  })
  expect(result.currentState).toMatchObject({
    ...target,
    channel: "zaloAccount",
    name: "Alice",
    inboxName: "Support",
    version: expect.stringMatching(versionHash),
  })
  m.grant.mockResolvedValueOnce({ id: "22", mcpGroups: ["read"] })
  expect((await prepare()).status).toBe(404)
  m.authorize.mockResolvedValueOnce({ ...inbox, contactId: "fake" })
  expect((await prepare()).status).toBe(404)
  m.authorize.mockResolvedValueOnce({ ...inbox, channel: "telegram" })
  expect((await prepare()).status).toBe(404)
  expect(m.inspect).not.toHaveBeenCalled()
})
test.each([
  [{ status: "pending", messageIds: [] }, "queued"],
  [{ status: "failed", messageIds: [] }, "failed"],
  [{ status: "unknown", messageIds: [] }, "unknown"],
  [{ status: "applied", messageIds: [] }, "unknown"],
  [
    { status: "applied", messageIds: ["p1"], remainingUnknown: true },
    "unknown",
  ],
  [{ status: "applied", delivery: "partial", messageIds: ["p1"] }, "unknown"],
  [
    { status: "applied", delivery: "accepted_without_id", messageIds: [] },
    "succeeded",
  ],
  [{ status: "applied", messageIds: ["p1"] }, "succeeded"],
])("projects original command evidence %o as %s", async (record, status) => {
  const { result } = await (await prepare()).json()
  const inspect = () =>
    workspaceSendCallback({
      ...scope,
      tool: "inspect_message_delivery",
      arguments: {
        recipient: result.currentState,
        clientId: result.proposed.clientId,
      },
    })
  m.inspect.mockResolvedValue({
    ...record,
    messageId: "100",
    commandId: result.proposed.clientId,
  })
  const { result: outcome } = await (await inspect()).json()
  expect(m.inspect).toHaveBeenCalledWith({
    workspaceId: "11",
    accountId: "81",
    contactInboxId: "61",
    commandId: result.proposed.clientId,
  })
  expect(outcome).toMatchObject({
    status,
    commandId: result.proposed.clientId,
    messageId: "100",
  })
  expect(Boolean(outcome.receipt)).toBe(status === "succeeded")
  m.authorize.mockResolvedValueOnce({ ...inbox, sourceId: "different" })
  expect((await inspect()).status).toBe(404)
  expect(m.inspect).toHaveBeenCalledOnce()
})
