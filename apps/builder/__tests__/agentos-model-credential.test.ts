import { beforeEach, expect, test, vi } from "vitest"
import { POST } from "@/app/api/internal/agentos/model-credential/route"

const m = vi.hoisted(() => ({
  member: vi.fn(),
  conversation: vi.fn(),
  inbox: vi.fn(),
  agent: vi.fn(),
  defaultAgent: vi.fn(),
  connection: vi.fn(),
  quota: vi.fn(),
}))

const testSecret = "local-test-server-credential-only"
vi.mock("@/env", () => ({
  env: {
    AGENTOS_INTERNAL_SECRET: "local-test-server-credential-only",
    AGENTOS_URL: "http://localhost",
    AGENTOS_WORKSPACE_IDS: "11",
  },
}))
vi.mock("@/lib/workspace-quota", () => ({ assertWorkspaceNotBlocked: m.quota }))
vi.mock("@/lib/public-api/member-scope", () => ({
  assertConversationAccessForCaller: m.conversation,
}))
vi.mock("@chatbotx.io/business", () => ({
  workspaceMemberService: { findMembership: m.member },
  contactInboxService: { findByIdForWorkspace: m.inbox },
  aiAgentService: {
    findByIdForWorkspace: m.agent,
    findDefault: m.defaultAgent,
    listAIAgents: vi.fn(async () => ({ data: [], pageCount: 0 })),
  },
  integrationOpenAIService: { findByWorkspaceId: m.connection },
  isWorkspaceScheduledForDeletion: (workspace: {
    scheduledDeletionAt?: string
  }) => !!workspace.scheduledDeletionAt,
}))

const identity = {
  workspace_id: "11",
  conversation_id: "23",
  contact_inbox_id: "31",
  agent_id: "41",
  user_id: "51",
  model_id: "gpt-4o-mini",
}
function call(
  input: unknown,
  token: string | null = testSecret,
  ingress: Record<string, string> = {},
) {
  return POST(
    new Request("http://builder:3000/api/internal/agentos/model-credential", {
      method: "POST",
      headers: {
        host: "builder:3000",
        "Content-Type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...ingress,
      },
      body: JSON.stringify(input),
    }),
  )
}

beforeEach(() => {
  vi.resetAllMocks()
  m.member.mockResolvedValue({
    role: "owner",
    userId: "51",
    permissions: { superAdmin: true },
    workspace: { ownerId: "51" },
  })
  m.conversation.mockResolvedValue({ id: "23", contactId: "7", sourceId: null })
  m.inbox.mockResolvedValue({ id: "31", contactId: "7", contactKind: "person" })
  m.agent.mockResolvedValue({
    models: [{ provider: "openai", model: "gpt-4o-mini" }],
  })
  m.connection.mockResolvedValue({
    auth: { authType: "secretText", secretText: "fixture-connection" },
  })
})

test("public ingress cannot reach credential lookup even with the service bearer", async () => {
  for (const ingress of [
    { host: "inbox.example.test" },
    { "x-forwarded-host": "inbox.example.test" },
    { "x-forwarded-host": "builder:3000, inbox.example.test" },
    { host: "inbox.example.test", "x-forwarded-host": "builder:3000" },
    { forwarded: "host=inbox.example.test;proto=https" },
  ] as Record<string, string>[]) {
    const response = await call(identity, testSecret, ingress)
    expect(response.status).toBe(404)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.text()).toBe("")
  }
  expect(m.member).not.toHaveBeenCalled()
  expect(m.connection).not.toHaveBeenCalled()
})

test("only an authenticated service with an authorized agent, model and inbox can resolve the current workspace credential", async () => {
  const response = await call(identity, testSecret, {
    "x-forwarded-host": "builder:3000",
  })
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(await response.json()).toEqual({ api_key: "fixture-connection" })
  expect(m.member).toHaveBeenCalledWith({ workspaceId: "11", userId: "51" })
  expect(m.agent).toHaveBeenCalledWith({ workspaceId: "11", id: "41" })
  expect(m.connection).toHaveBeenCalledWith("11")
  expect(m.quota).toHaveBeenCalledWith("51")
})

test("unauthenticated and malformed requests do not consult the workspace", async () => {
  for (const token of [null, "wrong"]) {
    expect((await call(identity, token)).status).toBe(401)
  }
  expect((await call({ ...identity, workspace_id: 11 })).status).toBe(400)
  expect((await call({ ...identity, workspace_id: "15" })).status).toBe(404)
  expect(m.member).not.toHaveBeenCalled()
  expect(m.connection).not.toHaveBeenCalled()
})

test("foreign or stale model, membership, conversation, entitlement and inbox do not resolve a key", async () => {
  const cases = [
    () => m.member.mockResolvedValueOnce(undefined),
    () => m.member.mockResolvedValueOnce({ role: "agent", permissions: {} }),
    () =>
      m.member.mockResolvedValueOnce({
        role: "owner",
        workspace: { scheduledDeletionAt: "now" },
      }),
    () => m.quota.mockRejectedValueOnce(new Error("blocked")),
    () => m.conversation.mockRejectedValueOnce(new Error("foreign")),
    () =>
      m.inbox.mockResolvedValueOnce({ contactId: "8", contactKind: "person" }),
    () => m.agent.mockResolvedValueOnce(undefined),
    () =>
      m.agent.mockResolvedValueOnce({
        models: [{ provider: "openai", model: "other" }],
      }),
    () =>
      m.agent.mockResolvedValueOnce({
        models: [
          {
            kind: "openaiCompatible",
            integrationId: "1",
            model: "gpt-4o-mini",
          },
        ],
      }),
  ]
  for (const change of cases) {
    change()
    const response = await call(identity)
    expect(response.status).toBe(404)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.text()).toBe("")
  }
  expect(m.connection).not.toHaveBeenCalled()
})

test("missing or disconnected workspace credential returns an empty non-cacheable failure", async () => {
  m.connection.mockResolvedValueOnce(null)
  const response = await call(identity)
  expect(response.status).toBe(404)
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(await response.text()).toBe("")
})

test("workspace credential authorizes the workspace agent without a customer conversation", async () => {
  m.defaultAgent.mockResolvedValue({
    id: "41",
    models: [{ provider: "openai", model: "gpt-4o-mini" }],
  })
  const scope = {
    workspace_id: "11",
    user_id: "51",
    agent_id: "41",
    model_id: "gpt-4o-mini",
  }
  const response = await call({ ...scope, purpose: "workspace" })
  expect(response.status).toBe(200)
  expect(m.conversation).not.toHaveBeenCalled()
  expect(m.inbox).not.toHaveBeenCalled()
  expect(m.member).toHaveBeenCalledWith({ workspaceId: "11", userId: "51" })
})

test("workspace credential cannot resolve a different agent or revoked membership", async () => {
  m.defaultAgent.mockResolvedValue({
    id: "42",
    models: [{ provider: "openai", model: "gpt-4o-mini" }],
  })
  const scope = {
    workspace_id: "11",
    user_id: "51",
    agent_id: "41",
    model_id: "gpt-4o-mini",
  }
  expect((await call({ ...scope, purpose: "workspace" })).status).toBe(404)
  m.member.mockResolvedValueOnce(undefined)
  expect(
    (await call({ ...scope, agent_id: "42", purpose: "workspace" })).status,
  ).toBe(404)
  expect(m.connection).not.toHaveBeenCalled()
})
