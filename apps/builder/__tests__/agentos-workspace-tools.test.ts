import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  authorizeInternal: vi.fn(),
  authorizeWorkspace: vi.fn(),
  resolveAgent: vi.fn(),
  findConversation: vi.fn(),
  contactScope: vi.fn(),
  findContact: vi.fn(),
  listMessages: vi.fn(),
  assertAccess: vi.fn(),
}))

vi.mock("@/features/agentos/lib/internal-auth", () => ({
  authorizeInternalAgentOS: mocks.authorizeInternal,
}))

vi.mock("@/features/agentos/lib/workspace-access", () => ({
  authorizeWorkspaceAssistant: mocks.authorizeWorkspace,
  resolveWorkspaceAgent: mocks.resolveAgent,
}))

vi.mock("@chatbotx.io/business", () => ({
  UNSCOPED: Symbol("unscoped"),
  contactService: { findByIdOrFail: mocks.findContact },
  conversationService: { findDMByContact: mocks.findConversation },
  messageService: { listEvidence: mocks.listMessages },
}))

vi.mock("@chatbotx.io/business/zalo-account/message-projection", () => ({
  projectZaloAccountRetainedMessage: (value: unknown) => value,
}))

vi.mock("@/lib/public-api/member-scope", () => ({
  assertConversationAccessForCaller: mocks.assertAccess,
  contactScopeForCaller: mocks.contactScope,
}))

vi.mock("@/lib/log", () => ({ logger: { error: vi.fn() } }))

vi.mock("@chatbotx.io/business/errors", () => ({
  ChatbotXException: class extends Error {},
  notFoundException: (message: string) => new Error(message),
  validationException: (_field: string, message: string) =>
    Object.assign(new (class extends Error {})(message), {
      code: "validation",
    }),
}))

vi.mock("@chatbotx.io/business/audit", () => ({
  withAuditContext: (_actor: unknown, run: () => unknown) => run(),
}))

import { POST } from "@/app/api/internal/agentos/workspace-tools/route"

const call = (override: Record<string, unknown> = {}) =>
  POST(
    new Request("http://builder:3000/api/internal/agentos/workspace-tools", {
      method: "POST",
      body: JSON.stringify({
        workspace_id: "12",
        user_id: "member-1",
        agent_id: "42",
        run_id: "a63ddd17-fb7e-4384-8d9a-c74897d713f7",
        tool: "list_contact_messages",
        arguments: { contact_id: "31", from: "2026-11-29T00:00:00.000Z" },
        ...override,
      }),
    }),
  )

describe("workspace AgentOS tool bridge", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.authorizeInternal.mockReturnValue(null)
    mocks.authorizeWorkspace.mockResolvedValue({
      role: "owner",
      workspace: { timezone: "Asia/Ho_Chi_Minh" },
    })
    mocks.resolveAgent.mockResolvedValue({ id: "42", mcpGroups: ["read"] })
    mocks.findConversation.mockResolvedValue({ id: "33" })
    mocks.listMessages.mockResolvedValue({ messages: [], next: null })
  })

  it("rejects requests from public hosts before looking up membership", async () => {
    mocks.authorizeInternal.mockReturnValue(404)
    expect((await call()).status).toBe(404)
    expect(mocks.authorizeWorkspace).not.toHaveBeenCalled()
  })

  it("checks the existing workspace and its current agent before running a tool", async () => {
    mocks.resolveAgent.mockResolvedValue({ id: "13" })
    expect((await call()).status).toBe(404)
    expect(mocks.findConversation).not.toHaveBeenCalled()
  })

  it("denies a caller whose membership was revoked after the turn was queued", async () => {
    mocks.authorizeWorkspace.mockRejectedValue(new Error("Not a member"))
    expect((await call()).status).toBe(404)
    expect(mocks.findConversation).not.toHaveBeenCalled()
  })

  it.each([
    "count_contacts",
    "count_inbound_contacts",
    "list_waiting_conversations",
    "search_contacts",
    "list_tags",
    "list_working_hours",
  ])("rejects the former adapter for %s", async (tool) => {
    expect((await call({ tool, arguments: {} })).status).toBe(400)
    expect(mocks.authorizeWorkspace).not.toHaveBeenCalled()
  })

  it("returns only the live name of the exact visible contact for a CRM proposal", async () => {
    const target = {
      tool: "prepare_tag_contact",
      arguments: { contactId: "31" },
    }
    expect((await call(target)).status).toBe(404)
    mocks.resolveAgent.mockResolvedValue({ id: "42", mcpGroups: ["crm"] })
    mocks.contactScope.mockResolvedValue({
      restrictToAssignedUserId: "member-1",
    })
    mocks.findContact.mockResolvedValue({
      id: "31",
      fullName: "Alice",
      email: "private@example.org",
    })
    expect(await (await call(target)).json()).toEqual({
      result: { contactId: "31", contactName: "Alice" },
    })
    expect(mocks.findContact).toHaveBeenCalledWith({
      workspaceId: "12",
      id: "31",
      accessScope: { restrictToAssignedUserId: "member-1" },
    })
    expect(
      (
        await call({
          ...target,
          arguments: { contactId: "31", contactName: "Mallory" },
        })
      ).status,
    ).toBe(400)
  })

  it("requires a date bound so unbounded history uses MCP", async () => {
    expect((await call({ arguments: { contact_id: "31" } })).status).toBe(400)
    expect(mocks.authorizeWorkspace).not.toHaveBeenCalled()
  })

  it("rejects unknown tools and workspace overrides inside arguments", async () => {
    expect((await call({ tool: "send_message" })).status).toBe(400)
    expect((await call({ arguments: { workspace_id: "other" } })).status).toBe(
      400,
    )
    expect(mocks.findConversation).not.toHaveBeenCalled()
  })

  it("pages customer history with the same workspace, conversation and date limit", async () => {
    const start = "2026-11-29T00:00:00.000Z"
    const end = "2026-11-30T00:00:00.000Z"
    const next = { id: "420", createdAt: start }
    mocks.listMessages
      .mockResolvedValueOnce({ messages: [{ messageId: "420" }], next })
      .mockResolvedValueOnce({ messages: [{ messageId: "419" }], next: null })
    const args = { contact_id: "31", from: start, to: end }
    const first = await call({ tool: "list_contact_messages", arguments: args })
    const { result: firstPage } = await first.json()
    expect(firstPage.nextCursor).toBeTruthy()
    const second = await call({
      tool: "list_contact_messages",
      arguments: { ...args, cursor: firstPage.nextCursor },
    })
    const { result: secondPage } = await second.json()
    expect(secondPage.messages.map(({ id }: { id: string }) => id)).toEqual([
      "419",
    ])
    expect(secondPage.nextCursor).toBeNull()
    expect(mocks.findConversation).toHaveBeenCalledWith({
      workspaceId: "12",
      contactId: "31",
    })
    expect(mocks.listMessages).toHaveBeenLastCalledWith({
      workspaceId: "12",
      conversationId: "33",
      limit: 20,
      from: start,
      to: end,
      before: next,
    })
  })

  it("returns a safe field name for an invalid date and never echoes user input", async () => {
    const response = await call({
      arguments: { contact_id: "31", from: "private note" },
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      code: "invalid_arguments",
      field: "from",
    })
  })

  it("checks visibility of the resolved conversation before reading its messages", async () => {
    mocks.assertAccess.mockRejectedValueOnce(new Error("denied"))
    await call()
    expect(mocks.assertAccess).toHaveBeenCalledWith(
      expect.objectContaining({ workspace: { id: "12" } }),
      "33",
    )
    expect(mocks.listMessages).not.toHaveBeenCalled()
  })
  it("reads date-filtered history only in the authorized workspace", async () => {
    const response = await call()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      result: {
        conversationId: "33",
        messages: [],
        nextCursor: null,
        truncated: false,
      },
    })
    expect(mocks.authorizeWorkspace).toHaveBeenCalledWith("12", "member-1")
    expect(mocks.findConversation).toHaveBeenCalledWith({
      workspaceId: "12",
      contactId: "31",
    })
    expect(response.headers.get("cache-control")).toBe("no-store")
  })
})
