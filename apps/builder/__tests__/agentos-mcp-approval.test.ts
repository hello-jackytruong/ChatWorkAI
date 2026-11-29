import { afterEach, beforeEach, expect, test, vi } from "vitest"
import {
  approveWorkspaceMcpWrite,
  executeAuthorizedWriteCallback,
} from "@/features/agentos/lib/workspace-mcp-approval"

const m = vi.hoisted(() => ({
  authorize: vi.fn(),
  agent: vi.fn(),
  issue: vi.fn(),
  connect: vi.fn(),
  call: vi.fn(),
  close: vi.fn(),
  validateRecipient: vi.fn(),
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
  m.agent.mockResolvedValue({ id: "2", mcpGroups: ["crm", "settings"] })
  m.issue.mockResolvedValue({
    access_token: "short-lived-test",
    expires_in: 90,
  })
  m.connect.mockResolvedValue({
    tools: async () => ({ call_tool: { execute: m.call } }),
    close: m.close,
  })
  m.close.mockResolvedValue(undefined)
  m.call.mockResolvedValue({
    content: [{ type: "text", text: '{"id":"3","name":"VIP"}' }],
  })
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
    result: { id: "3", name: "VIP" },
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

vi.mock("@/features/agentos/lib/workspace-send", () => ({
  revalidateWorkspaceSend: m.validateRecipient,
}))

const sendArgs = {
  conversationId: "42",
  inboxId: "12",
  clientId: "88",
  text: "Hello",
}
const recipient = {
  contactId: "41",
  contactInboxId: "43",
  conversationId: "42",
  inboxId: "12",
  accountId: "13",
  version: "c".repeat(64),
  name: "Alice",
  inboxName: "Sales",
  channel: "zaloAccount",
}
function approveSend() {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          tool: "messages_create",
          agent_id: "2",
          arguments: sendArgs,
          current_state: recipient,
        }),
      )
      .mockResolvedValue(new Response(null)),
  )
  return approveWorkspaceMcpWrite(input, actor)
}
test("MCP acceptance records the local message and waits for an independent channel receipt", async () => {
  m.agent.mockResolvedValue({ id: "2", mcpGroups: ["send"] })
  m.validateRecipient.mockResolvedValue(recipient)
  m.call.mockResolvedValue({
    content: [
      {
        text: JSON.stringify({
          id: "91",
          conversationId: "42",
          contactInboxId: "43",
        }),
      },
    ],
  })
  await expect(approveSend()).resolves.toEqual({ status: "queued" })
  expect(m.call).toHaveBeenCalledOnce()
  expect(m.issue).toHaveBeenCalledWith(
    expect.objectContaining({
      mutation: expect.objectContaining({
        recipientVersion: recipient.version,
      }),
    }),
  )
})
test("refuses a changed recipient or a disabled send group before contacting MCP", async () => {
  m.agent.mockResolvedValue({ id: "2", mcpGroups: ["send"] })
  m.validateRecipient.mockRejectedValue(new Error("account binding changed"))
  await expect(approveSend()).resolves.toEqual({ status: "failed" })
  m.agent.mockResolvedValue({ id: "2", mcpGroups: ["read"] })
  m.validateRecipient.mockResolvedValue(recipient)
  await expect(approveSend()).resolves.toEqual({ status: "failed" })
  expect(m.call).not.toHaveBeenCalled()
})

test("canceling an unclaimed proposal never issues credentials or calls MCP", async () => {
  const post = vi.fn().mockResolvedValue(new Response(null))
  vi.stubGlobal("fetch", post)
  await expect(
    approveWorkspaceMcpWrite({ ...input, decision: "cancel" }, actor),
  ).resolves.toEqual({ status: "canceled" })
  expect(post.mock.calls[0][0].pathname).toBe("/workspace/cancel-write")
  expect(m.issue).not.toHaveBeenCalled()
  expect(m.call).not.toHaveBeenCalled()
})

test.each([
  [401, "INVALID_CHATBOT_TOKEN", "failed"],
  [403, "FORBIDDEN", "failed"],
  [404, "NOT_FOUND", "failed"],
  [422, "invalidRequestData", "failed"],
  [403, "provider_rejected", "unknown"],
  [422, "UNKNOWN", "unknown"],
])("classifies HTTP %s with Builder code %s as %s", async (status, code, expected) => {
  m.agent.mockResolvedValue({ id: "2", mcpGroups: ["send"] })
  m.validateRecipient.mockResolvedValue(recipient)
  m.call.mockResolvedValue({
    isError: true,
    content: [
      {
        text: `Error ${status}:\n${JSON.stringify({ defined: true, status, code, message: "fixture" })}`,
      },
    ],
  })
  await expect(approveSend()).resolves.toEqual({ status: expected })
})

const tagArgs = { identifier: "id:31", tagIds: ["3"] }
const initialTags = { data: [] }
const newTag = { id: "3", name: "VIP" }
const mcpText = (value: unknown) => ({
  content: [{ text: JSON.stringify(value) }],
})

function claimTagAssignment() {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        tool: "contacts_add_tags",
        agent_id: "2",
        arguments: tagArgs,
        current_state: initialTags,
        expected_tag: newTag,
      }),
    )
    .mockResolvedValue(new Response(null))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

test("confirms the exact existing tag, checks the contact state and verifies attachment after a 204 write", async () => {
  const fetchMock = claimTagAssignment()
  m.call
    .mockResolvedValueOnce(mcpText(newTag))
    .mockResolvedValueOnce(mcpText(initialTags))
    .mockResolvedValueOnce(mcpText(""))
    .mockResolvedValueOnce(mcpText({ data: [newTag] }))
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "succeeded",
  })
  expect(m.call.mock.calls.map(([request]) => request)).toEqual([
    { name: "tags_get", arguments: { idOrName: "3" } },
    { name: "contacts_list_tags", arguments: { identifier: "id:31" } },
    { name: "contacts_add_tags", arguments: { ...tagArgs, _confirm: true } },
    { name: "contacts_list_tags", arguments: { identifier: "id:31" } },
  ])
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({
    status: "succeeded",
    result: tagArgs,
  })
})

test("stops before attachment when the approved tag has been renamed", async () => {
  claimTagAssignment()
  m.call.mockResolvedValueOnce(mcpText({ ...newTag, name: "Renamed" }))
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "failed",
  })
  expect(m.call).toHaveBeenCalledOnce()
})

test("reports unknown when the successful write cannot be verified on the contact", async () => {
  claimTagAssignment()
  m.call
    .mockResolvedValueOnce(mcpText(newTag))
    .mockResolvedValueOnce(mcpText(initialTags))
    .mockResolvedValueOnce(mcpText(""))
    .mockResolvedValueOnce(mcpText(initialTags))
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "unknown",
  })
})

test("does not issue a write token after the CRM permission is revoked", async () => {
  claimTagAssignment()
  m.agent.mockResolvedValue({ id: "2", mcpGroups: ["read"] })
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "failed",
  })
  expect(m.issue).not.toHaveBeenCalled()
  expect(m.call).not.toHaveBeenCalled()
})

test("a create reply must include the verified tag id and requested name for dependent steps", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          tool: "tags_create",
          agent_id: "2",
          arguments: { name: "VIP" },
        }),
      )
      .mockResolvedValue(new Response(null)),
  )
  m.call.mockResolvedValue(mcpText({ id: "3", name: "Other" }))
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "unknown",
  })
})

const authorizedStep = {
  tool: "execute_write",
  workspace_id: "1",
  user_id: "member",
  thread_id: threadId,
  turn_id: turnId,
  step_id: stepId,
}

test("automatic execution rejects caller-supplied authority, proposal and mode", async () => {
  const post = vi.fn()
  vi.stubGlobal("fetch", post)
  for (const extra of [
    { mode: "full" },
    { decision: "approve" },
    { arguments: { name: "different" } },
    { agent_id: "9" },
  ]) {
    expect(
      (await executeAuthorizedWriteCallback({ ...authorizedStep, ...extra }))
        .status,
    ).toBe(400)
  }
  expect(post).not.toHaveBeenCalled()
  expect(m.call).not.toHaveBeenCalled()
})

test.each([
  409, 404,
])("a rejected automatic claim (%s) never falls back to an interactive claim", async (status) => {
  const post = vi.fn().mockResolvedValue(new Response(null, { status }))
  vi.stubGlobal("fetch", post)
  expect((await executeAuthorizedWriteCallback(authorizedStep)).status).toBe(
    status,
  )
  expect(post).toHaveBeenCalledOnce()
  expect(post.mock.calls[0][0].pathname).toBe(
    "/workspace/claim-authorized-write",
  )
  const { tool: _tool, ...scope } = authorizedStep
  expect(JSON.parse(post.mock.calls[0][1].body)).toEqual(scope)
  expect(m.call).not.toHaveBeenCalled()
})

const categoryProposal = {
  tool: "product_categories_create",
  agent_id: "2",
  arguments: { name: "Coats" },
  current_state_unavailable: "no read operation",
}
function claimCategory() {
  m.agent.mockResolvedValue({ id: "2", mcpGroups: ["api_ecommerce"] })
  const post = vi
    .fn()
    .mockResolvedValueOnce(Response.json(categoryProposal))
    .mockResolvedValue(new Response(null))
  vi.stubGlobal("fetch", post)
  return post
}
function publicPreview(state: Record<string, unknown>) {
  return {
    ...mcpText({
      code: "CONFIRMATION_REQUIRED",
      tool: categoryProposal.tool,
      proposed: categoryProposal.arguments,
      ...state,
    }),
    isError: true,
  }
}
test("re-previews an ordinary catalog write with read-only credentials and records a minimal result", async () => {
  const post = claimCategory()
  m.call
    .mockResolvedValueOnce(
      publicPreview({ currentStateUnavailable: "no read operation" }),
    )
    .mockResolvedValueOnce(
      mcpText({ id: "43", name: "Coats", extra: "server-only" }),
    )
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "succeeded",
  })
  expect(m.issue.mock.calls.map(([grant]) => grant.access)).toEqual([
    "read",
    "manage",
  ])
  expect(m.call.mock.calls.map(([call]) => call.arguments)).toEqual([
    { name: "Coats" },
    { name: "Coats", _confirm: true },
  ])
  expect(JSON.parse(post.mock.calls[1][1].body).result).toEqual({
    id: "43",
    name: "Coats",
  })
})
test("a fresh MCP preview with changed state cannot authorize the live catalog write", async () => {
  claimCategory()
  m.call.mockResolvedValueOnce(
    publicPreview({ currentState: { id: "existing" } }),
  )
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "failed",
  })
  expect(m.issue.mock.calls.map(([grant]) => grant.access)).toEqual(["read"])
  expect(m.call).toHaveBeenCalledOnce()
})

test("an ordinary tool returning mixed results or unreadable output cannot complete a chain", async () => {
  for (const reply of [
    mcpText({ succeeded: ["1"], failed: ["2"] }),
    { content: [{ text: "invalid JSON" }] },
  ]) {
    claimCategory()
    m.call
      .mockResolvedValueOnce(
        publicPreview({ currentStateUnavailable: "no read operation" }),
      )
      .mockResolvedValueOnce(reply)
    await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
      status: "unknown",
    })
  }
})

vi.mock(
  "@/features/agentos/lib/public-mcp-catalog.server",
  () => import("./helpers/javis-catalog-fixture"),
)

test("a 200 with a pending job retains its reference and cannot release dependent steps", async () => {
  const post = claimCategory()
  m.call
    .mockResolvedValueOnce(
      publicPreview({ currentStateUnavailable: "no read operation" }),
    )
    .mockResolvedValueOnce(
      mcpText({
        data: {
          jobId: "job-17",
          fileId: "21",
          state: "queued",
          privateUrl: "not returned",
        },
      }),
    )
  await expect(approveWorkspaceMcpWrite(input, actor)).resolves.toEqual({
    status: "unknown",
  })
  expect(JSON.parse(post.mock.calls[1][1].body)).toMatchObject({
    status: "unknown",
    result: { jobId: "job-17", fileId: "21", state: "queued" },
  })
  expect(JSON.parse(post.mock.calls[1][1].body).result).not.toHaveProperty(
    "privateUrl",
  )
})
