import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { runWorkspaceAssistant } from "@/features/agentos/lib/workspace-operation"
import { workspaceAssistantInput } from "@/features/agentos/workspace-schema"

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  resolve: vi.fn(),
  credential: vi.fn(),
}))
vi.mock("@chatbotx.io/business", () => ({ aiAgentService: {} }))
vi.mock("@/env", () => ({
  env: {
    AGENTOS_URL: "http://agentos:7777",
    AGENTOS_INTERNAL_SECRET: "fixture",
  },
}))
vi.mock("@/features/agentos/lib/workspace-access", () => ({
  authorizeWorkspaceAssistant: mocks.authorize,
  resolveWorkspaceAgent: mocks.resolve,
}))
vi.mock("@/features/agentos/lib/model", () => ({
  requireWorkspaceOpenAIKey: mocks.credential,
}))

const threadId = "3c6ef8ac-09c1-472f-8968-4ae86cc94c76"
const requestId = "78522863-d3b1-499a-9e63-515b1fdfe93e"
const actor = { userId: "actual-member", isSupportSession: false }

beforeEach(() => {
  vi.resetAllMocks()
  mocks.authorize.mockResolvedValue({
    workspace: { timezone: "Asia/Ho_Chi_Minh" },
  })
  mocks.resolve.mockResolvedValue({
    id: "2",
    name: "Javis operations",
    modelId: "gpt-4o-mini",
    mcpGroups: [],
    prompt: "",
    introduction: "",
  })
})

afterEach(() => vi.unstubAllGlobals())

test("sending a workspace request starts a durable turn without any customer identity", async () => {
  const thinking = {
    turns: [
      {
        id: requestId,
        request: "Count customers",
        status: "thinking",
        text: "",
      },
    ],
  }
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json(thinking),
  )
  vi.stubGlobal("fetch", fetchMock)
  const input = workspaceAssistantInput.parse({
    action: "chat",
    workspaceId: "1",
    threadId,
    requestId,
    message: "Count customers",
    userId: "spoofed",
    mcp_write_operations: ["messages_create"],
    agentId: "2",
  })
  await expect(runWorkspaceAssistant(input, actor)).resolves.toEqual(thinking)
  expect(mocks.authorize).toHaveBeenCalledWith("1", actor.userId)
  expect(mocks.resolve).toHaveBeenCalledWith("1", "2")
  const [[url, init]] = fetchMock.mock.calls
  expect(url.pathname).toBe("/workspace/chat")
  expect(JSON.parse(init.body as string)).toEqual({
    workspace_id: "1",
    user_id: actor.userId,
    agent_id: "2",
    agent_name: "Javis operations",
    thread_id: threadId,
    request_id: requestId,
    message: "Count customers",
    execution_mode: "safe",
    model_id: "gpt-4o-mini",
    mcp_groups: [],
    mcp_operations: [],
    mcp_write_operations: [],
    agent_prompt: "",
    introduction: "",
    workspace_timezone: "Asia/Ho_Chi_Minh",
  })
})

test("support access and revoked membership stop before any request to AgentOS", async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
  const input = { action: "list", workspaceId: "1" } as const
  await expect(
    runWorkspaceAssistant(input, { ...actor, isSupportSession: true }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(mocks.authorize).not.toHaveBeenCalled()
  mocks.authorize.mockRejectedValueOnce(new Error("revoked membership"))
  await expect(runWorkspaceAssistant(input, actor)).rejects.toThrow(
    "revoked membership",
  )
  expect(fetchMock).not.toHaveBeenCalled()
  expect(mocks.resolve).not.toHaveBeenCalled()
})

test("history remains readable to its owner after removing the workspace model", async () => {
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json({ turns: [] }),
  )
  vi.stubGlobal("fetch", fetchMock)
  await expect(
    runWorkspaceAssistant(
      { action: "history", workspaceId: "1", threadId },
      actor,
    ),
  ).resolves.toEqual({ turns: [] })
  expect(mocks.resolve).not.toHaveBeenCalled()
  expect(mocks.credential).not.toHaveBeenCalled()
  expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
    workspace_id: "1",
    user_id: actor.userId,
    thread_id: threadId,
  })
})

test("a busy thread returns conflict without starting a replacement request", async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 409 }))
  vi.stubGlobal("fetch", fetchMock)
  await expect(
    runWorkspaceAssistant(
      {
        action: "chat",
        workspaceId: "1",
        threadId,
        requestId,
        message: "test",
      },
      actor,
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

test("memory edits use the signed-in owner even when the client supplies a different identity", async () => {
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json({ memories: [] }),
  )
  vi.stubGlobal("fetch", fetchMock)
  const input = workspaceAssistantInput.parse({
    action: "edit-memory",
    workspaceId: "1",
    memoryId: requestId,
    value: "call me Mai",
    userId: "spoofed",
  })
  await expect(runWorkspaceAssistant(input, actor)).resolves.toEqual({
    memories: [],
  })
  const [[url, init]] = fetchMock.mock.calls
  expect(url.pathname).toBe("/workspace/edit-memory")
  expect(JSON.parse(init.body as string)).toEqual({
    workspace_id: "1",
    user_id: actor.userId,
    memory_id: requestId,
    value: "call me Mai",
  })
  expect(mocks.resolve).not.toHaveBeenCalled()
})

test("binds full execution to the signed-in member's new turn", async () => {
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json({ turns: [] }),
  )
  vi.stubGlobal("fetch", fetchMock)
  const input = workspaceAssistantInput.parse({
    action: "chat",
    workspaceId: "1",
    threadId,
    requestId,
    message: "create tag",
    executionMode: "full",
  })
  await runWorkspaceAssistant(input, actor)
  expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toMatchObject({
    execution_mode: "full",
    user_id: actor.userId,
  })
})
