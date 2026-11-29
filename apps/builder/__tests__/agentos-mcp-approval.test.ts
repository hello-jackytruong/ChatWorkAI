import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { approveWorkspaceMcpWrite } from "@/features/agentos/lib/workspace-mcp-approval"

const m = vi.hoisted(() => ({
  authorize: vi.fn(),
  agent: vi.fn(),
  issue: vi.fn(),
  connect: vi.fn(),
  call: vi.fn(),
  close: vi.fn(),
}))
vi.mock("@/env", () => ({
  env: {
    AGENTOS_URL: "http://agentos:7777",
    AGENTOS_INTERNAL_SECRET: "fixture",
    MCP_PROXY_URL: "http://mcp:3333/mcp",
  },
}))
vi.mock("@/features/agentos/lib/workspace-access", () => ({
  authorizeWorkspaceAssistant: m.authorize,
  resolveWorkspaceAgent: m.agent,
}))
vi.mock("@/features/agentos/lib/javis-mcp-token", () => ({
  issueJavisMcpToken: m.issue,
}))
vi.mock("@ai-sdk/mcp", () => ({ createMCPClient: m.connect }))
const inputHashPattern = /^[a-f0-9]{64}$/u
const threadId = "de19d3c0-b35e-4f40-adba-586ff0819092"
const turnId = "742e7382-3e60-4a9d-8df4-06f640056698"
const stepId = "475d0a60-d766-450f-82a3-d9372cf7f072"
const input = { workspaceId: "1", threadId, turnId, stepId }
const actor = { userId: "member", isSupportSession: false }

beforeEach(() => {
  vi.resetAllMocks()
  m.agent.mockResolvedValue({ id: "2" })
  m.issue.mockResolvedValue({
    access_token: "short-lived-test",
    expires_in: 90,
  })
  m.connect.mockResolvedValue({
    tools: async () => ({ call_tool: { execute: m.call } }),
    close: m.close,
  })
  m.close.mockResolvedValue(undefined)
  m.call.mockResolvedValue({ content: [{ type: "text", text: '{"id":"3"}' }] })
})
afterEach(() => vi.unstubAllGlobals())

test("uses the exact persisted proposal and calls existing MCP once under the actual member", async () => {
  const fetchMock = vi
    .fn(async (_url: URL, _init: RequestInit) => new Response(null))
    .mockResolvedValueOnce(
      Response.json({
        tool: "tags_create",
        agent_id: "2",
        arguments: { name: "VIP" },
      }),
    )
  vi.stubGlobal("fetch", fetchMock)
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "succeeded",
  })
  expect(m.issue).toHaveBeenCalledWith({
    workspace_id: "1",
    user_id: "member",
    agent_id: "2",
    run_id: turnId,
    access: "manage",
    mutation: {
      operationId: "tags.create",
      approvalId: stepId,
      inputHash: expect.stringMatching(inputHashPattern),
    },
  })
  expect(m.connect).toHaveBeenCalledWith({
    maxRetries: 0,
    transport: expect.objectContaining({
      url: "http://mcp:3333/mcp/messages",
      headers: {
        Authorization: "Bearer short-lived-test",
        "x-workspace-id": "1",
      },
    }),
  })
  expect(m.call).toHaveBeenCalledWith(
    { name: "tags_create", arguments: { name: "VIP", _confirm: true } },
    expect.any(Object),
  )
  expect(m.call).toHaveBeenCalledTimes(1)
  expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toMatchObject({
    status: "succeeded",
  })
})

test("does not call MCP for inaccessible or already claimed proposals", async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 409 }))
  vi.stubGlobal("fetch", fetchMock)
  await expect(
    approveWorkspaceMcpWrite(input, { ...actor, isSupportSession: true }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(fetchMock).not.toHaveBeenCalled()
  await expect(approveWorkspaceMcpWrite(input, actor)).rejects.toMatchObject({
    code: "CONFLICT",
  })
  expect(m.issue).not.toHaveBeenCalled()
  expect(m.call).not.toHaveBeenCalled()
})

test("rechecks the saved snapshot before updating a schedule", async () => {
  const fetchMock = vi
    .fn(async (_url: URL, _init: RequestInit) => new Response(null))
    .mockResolvedValueOnce(
      Response.json({
        tool: "working_hours_update",
        agent_id: "2",
        arguments: { id: "3", name: "Support" },
        current_state: { id: "3", name: "Sales" },
      }),
    )
  vi.stubGlobal("fetch", fetchMock)
  m.call.mockResolvedValue({
    content: [{ type: "text", text: '{"id":"3","name":"Already changed"}' }],
  })
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "failed",
  })
  expect(m.call).toHaveBeenCalledTimes(1)
  expect(m.call).toHaveBeenCalledWith(
    { name: "working_hours_get", arguments: { id: "3" } },
    expect.any(Object),
  )
})

test("confirms an unchanged update even if PostgreSQL stored preview keys in another order", async () => {
  const fetchMock = vi
    .fn(async (_url: URL, _init: RequestInit) => new Response(null))
    .mockResolvedValueOnce(
      Response.json({
        tool: "tags_update",
        agent_id: "2",
        arguments: { id: "3", name: "VIP" },
        current_state: { name: "Old", id: "3" },
      }),
    )
  vi.stubGlobal("fetch", fetchMock)
  m.call
    .mockResolvedValueOnce({
      content: [{ type: "text", text: '{"id":"3","name":"Old"}' }],
    })
    .mockResolvedValueOnce({
      content: [{ type: "text", text: '{"id":"3","name":"VIP"}' }],
    })
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "succeeded",
  })
  expect(m.call).toHaveBeenNthCalledWith(
    2,
    {
      name: "tags_update",
      arguments: { id: "3", name: "VIP", _confirm: true },
    },
    expect.any(Object),
  )
})
