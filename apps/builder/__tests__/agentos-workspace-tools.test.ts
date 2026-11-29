import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  authorizeInternal: vi.fn(),
  authorizeWorkspace: vi.fn(),
  resolveAgent: vi.fn(),
  findConversation: vi.fn(),
  listMessages: vi.fn(),
}))

vi.mock("@/features/agentos/lib/internal-auth", () => ({
  authorizeInternalAgentOS: mocks.authorizeInternal,
}))

vi.mock("@/features/agentos/lib/workspace-access", () => ({
  authorizeWorkspaceAssistant: mocks.authorizeWorkspace,
  resolveWorkspaceAgent: mocks.resolveAgent,
}))

vi.mock("@chatbotx.io/business", () => ({
  conversationService: { findDMByContact: mocks.findConversation },
  messageService: { listForConversation: mocks.listMessages },
}))

vi.mock("@chatbotx.io/business/zalo-account/message-projection", () => ({
  projectZaloAccountRetainedMessage: (value: unknown) => value,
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
    mocks.resolveAgent.mockResolvedValue({ id: "42" })
    mocks.findConversation.mockResolvedValue({ id: "33" })
    mocks.listMessages.mockResolvedValue({ data: [], nextCursor: null })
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
    const pageOne = [{ id: "420", createdAt: new Date(start), text: "first" }]
    mocks.findConversation.mockResolvedValue({ id: "33" })
    mocks.listMessages
      .mockResolvedValueOnce({ data: pageOne, nextCursor: pageOne[0] })
      .mockResolvedValueOnce({
        data: [
          { id: "419", createdAt: new Date(start), text: "boundary" },
          {
            id: "418",
            createdAt: new Date("2026-11-28"),
            text: "out of range",
          },
        ],
        nextCursor: { id: "418", createdAt: new Date("2026-11-28") },
      })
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
      cursor: { id: "420", createdAt: new Date(start) },
    })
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
