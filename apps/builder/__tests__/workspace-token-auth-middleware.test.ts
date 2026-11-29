// @vitest-environment node

import { ChatbotXException } from "@chatbotx.io/business/errors"
import { SmartCoercionPlugin } from "@orpc/json-schema"
import { OpenAPIHandler } from "@orpc/openapi/fetch"
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { createBotFieldRequest } from "@/features/bot-fields/schema/action"
import { listContactsPublicRequest } from "@/features/contacts/schema/public/crud"
import { fingerprintInput } from "@/lib/idempotency/api-idempotency"
import { base } from "@/middlewares/context"

const {
  findWorkspaceByTokenHash,
  isWorkspaceScheduledForDeletion,
  loggerWarn,
  getAccessState,
  isAtLimit,
  assertApiNotRateLimited,
  resolvePrincipal,
  verifyMcpAccessToken,
  withAuditContext,
  authorizeJavis,
  resolveAgent,
  findUser,
} = vi.hoisted(() => ({
  findWorkspaceByTokenHash: vi.fn(),
  isWorkspaceScheduledForDeletion: vi.fn().mockReturnValue(false),
  loggerWarn: vi.fn(),
  getAccessState: vi.fn().mockResolvedValue({ blocked: false }),
  isAtLimit: vi.fn().mockResolvedValue(false),
  assertApiNotRateLimited: vi.fn().mockResolvedValue(undefined),
  resolvePrincipal: vi.fn().mockResolvedValue({ kind: "invalidToken" }),
  authorizeJavis: vi.fn(),
  resolveAgent: vi.fn(),
  findUser: vi.fn(),
  verifyMcpAccessToken: vi.fn().mockResolvedValue(null),
  withAuditContext: vi.fn(
    async (
      _context: Record<string, unknown>,
      callback: () => Promise<unknown>,
    ) => await callback(),
  ),
}))

vi.mock("@chatbotx.io/business", () => ({
  workspaceApiTokenService: { findWorkspaceByTokenHash },
  userService: { findById: findUser },
  mcpOAuthService: { resolvePrincipal },
  isWorkspaceScheduledForDeletion,
  userQuotaService: { getAccessState },
  quotaEnforcementService: { isAtLimit },
}))

vi.mock("@chatbotx.io/business/audit", () => ({ withAuditContext }))

vi.mock("@/lib/log", () => ({
  logger: { warn: loggerWarn, error: vi.fn() },
}))

vi.mock("@/lib/rate-limit/api-rate-limit", () => ({
  assertApiNotRateLimited,
}))

vi.mock("@/lib/rate-limit/guest-rate-limit", () => ({
  getGuestClientIp: () => "203.0.113.9",
}))

vi.mock("@/env", () => ({
  isCloud: () => true,
  env: {
    AGENTOS_INTERNAL_SECRET: "local-test-javis-service-credential",
    BETTER_AUTH_SECRET: "local-test-builder-signing-secret",
  },
}))
vi.mock("@/features/agentos/lib/workspace-access", () => ({
  authorizeWorkspaceAssistant: authorizeJavis,
  resolveWorkspaceAgent: resolveAgent,
}))

vi.mock("@/lib/auth/auth", () => ({ auth: {} }))
vi.mock("@chatbotx.io/auth/mcp-resource", () => ({
  McpTokenVerificationUnavailableError: class McpTokenVerificationUnavailableError extends Error {},
  verifyMcpAccessToken,
}))

const { workspaceTokenAuthMidddleware } = await import(
  "@/middlewares/workspace-token-auth"
)
const { issueJavisMcpToken } = await import(
  "@/features/agentos/lib/javis-mcp-token"
)
const { hashToken } = await import(
  "@chatbotx.io/business/workspace-api-token/credentials"
)

const next = vi.fn(async (opts?: { context: Record<string, unknown> }) => ({
  output: "ok",
  context: opts?.context,
}))

const callMiddleware = (
  headers: Headers,
  method: string | undefined,
  url?: string,
  path?: string,
  input?: unknown,
) =>
  (
    workspaceTokenAuthMidddleware as unknown as (
      opts: {
        context: { headers: Headers; url?: string }
        next: typeof next
        procedure: { "~orpc": { route: { method?: string; path?: string } } }
      },
      input?: unknown,
    ) => Promise<unknown>
  )(
    {
      context: { headers, url },
      next,
      procedure: { "~orpc": { route: { method, path } } },
    },
    input,
  )

const authResult = (permission: "full" | "read_only" = "full") => ({
  workspace: { id: "ws-1", ownerId: "owner-1" },
  apiToken: { id: "token-1", permission },
})

const oauthPrincipal = {
  workspace: { id: "ws-oauth", ownerId: "owner-oauth" },
  user: { id: "user-oauth", email: "oauth@example.com" },
  clientId: "client-oauth",
}

beforeEach(() => {
  vi.clearAllMocks()
  isWorkspaceScheduledForDeletion.mockReturnValue(false)
  getAccessState.mockResolvedValue({ blocked: false })
  isAtLimit.mockResolvedValue(false)
  assertApiNotRateLimited.mockResolvedValue(undefined)
  resolvePrincipal.mockResolvedValue({ kind: "invalidToken" })
  verifyMcpAccessToken.mockResolvedValue(null)
  withAuditContext.mockImplementation(
    async (_context, callback) => await callback(),
  )
})

describe("workspaceTokenAuthMidddleware", () => {
  test("hash hit authenticates the workspace and does not warn", async () => {
    const token = "ws1_abc"
    const tokenHash = await hashToken(token)
    findWorkspaceByTokenHash.mockImplementation(
      async ({ tokenHash: candidate }: { tokenHash: string }) =>
        candidate === tokenHash ? authResult() : undefined,
    )

    const headers = new Headers({ Authorization: `Bearer ${token}` })
    await callMiddleware(headers, "GET")

    expect(findWorkspaceByTokenHash).toHaveBeenCalledTimes(1)
    expect(loggerWarn).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalled()
    // Coarse pre-auth IP bucket first, then the per-workspace bucket.
    expect(assertApiNotRateLimited).toHaveBeenNthCalledWith(1, {
      scope: "workspace-token-preauth-rate-limit",
      key: "203.0.113.9",
      limit: 600,
    })
    expect(assertApiNotRateLimited).toHaveBeenNthCalledWith(2, {
      scope: "workspace-token-rate-limit",
      key: "ws-1",
    })
  })

  test("stale cached token pointing at a purged workspace → INVALID_CHATBOT_TOKEN, not a raw notFound", async () => {
    findWorkspaceByTokenHash.mockRejectedValue(
      new ChatbotXException("Workspace not found", "notFound"),
    )

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })

    await expect(callMiddleware(headers, "GET")).rejects.toMatchObject({
      code: "INVALID_CHATBOT_TOKEN",
      status: 401,
    })
  })

  test("hash miss → INVALID_CHATBOT_TOKEN (no plaintext fallback)", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(undefined)

    const headers = new Headers({ Authorization: "Bearer nope" })

    await expect(callMiddleware(headers, "GET")).rejects.toMatchObject({
      code: "INVALID_CHATBOT_TOKEN",
      status: 401,
    })
    expect(findWorkspaceByTokenHash).toHaveBeenCalledTimes(1)
    // Invalid guesses never resolve a workspace, so only the pre-auth
    // IP bucket throttles them — it must have been consulted.
    expect(assertApiNotRateLimited).toHaveBeenCalledTimes(1)
    expect(assertApiNotRateLimited).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "workspace-token-preauth-rate-limit",
      }),
    )
  })

  test("GET procedure with a blocked owner still passes", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(authResult())
    getAccessState.mockResolvedValue({ blocked: true, reason: "status" })

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })
    await callMiddleware(headers, "GET")

    expect(next).toHaveBeenCalled()
  })

  test("POST procedure with a blocked owner is rejected with trialExpired 403", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(authResult())
    getAccessState.mockResolvedValue({ blocked: true, reason: "status" })

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })

    await expect(callMiddleware(headers, "POST")).rejects.toMatchObject({
      code: "trialExpired",
      status: 403,
    })
  })

  test("allows the conversations list POST path for a trial-expired workspace", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(authResult())
    getAccessState.mockResolvedValue({ blocked: true, reason: "status" })

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })
    await callMiddleware(
      headers,
      "POST",
      undefined,
      "/workspaces/{workspaceId}/conversations/list",
    )

    expect(next).toHaveBeenCalled()
    expect(getAccessState).not.toHaveBeenCalled()
  })

  test("DELETE procedure with a blocked owner still passes (invariant #14)", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(authResult())
    getAccessState.mockResolvedValue({ blocked: true, reason: "status" })

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })
    await callMiddleware(headers, "DELETE")

    expect(next).toHaveBeenCalled()
    expect(getAccessState).not.toHaveBeenCalled()
  })

  test("scheduled-deletion workspace is rejected with FORBIDDEN", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(authResult())
    isWorkspaceScheduledForDeletion.mockReturnValue(true)

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })

    await expect(callMiddleware(headers, "GET")).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Workspace deletion scheduled",
    })
  })

  test("rate-limited workspace token is rejected before the owner-access gate", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(authResult())
    assertApiNotRateLimited.mockRejectedValue(
      Object.assign(new Error("Too many requests. Retry after 5s."), {
        code: "tooManyRequests",
      }),
    )

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })

    await expect(callMiddleware(headers, "GET")).rejects.toMatchObject({
      code: "tooManyRequests",
    })
    expect(getAccessState).not.toHaveBeenCalled()
  })

  test("query-param token warns about the deprecated ?token= usage", async () => {
    const token = "ws1_abc"
    const tokenHash = await hashToken(token)
    findWorkspaceByTokenHash.mockImplementation(
      async ({ tokenHash: candidate }: { tokenHash: string }) =>
        candidate === tokenHash ? authResult() : undefined,
    )

    const headers = new Headers()
    await callMiddleware(
      headers,
      "GET",
      `https://example.com/api/v1/tags?token=${token}`,
    )

    expect(loggerWarn).toHaveBeenCalledWith(
      { path: "/api/v1/tags" },
      "Workspace token authenticated via deprecated ?token= query param",
    )
  })

  test("read_only token on a mutation is rejected with FORBIDDEN before the owner-quota gate", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(authResult("read_only"))

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })

    await expect(callMiddleware(headers, "POST")).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Read-only token cannot perform this operation",
    })
    expect(getAccessState).not.toHaveBeenCalled()
  })

  test("read_only token on a GET request passes", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(authResult("read_only"))

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })
    await callMiddleware(headers, "GET")

    expect(next).toHaveBeenCalled()
    expect(getAccessState).not.toHaveBeenCalled()
  })

  test("read_only token on a DELETE request is rejected with FORBIDDEN", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(authResult("read_only"))

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })

    await expect(callMiddleware(headers, "DELETE")).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Read-only token cannot perform this operation",
    })
    expect(getAccessState).not.toHaveBeenCalled()
  })

  test("full-permission token on a mutation reaches the owner-quota gate", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(authResult("full"))

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })
    await callMiddleware(headers, "POST")

    expect(getAccessState).toHaveBeenCalledWith("owner-1")
    expect(next).toHaveBeenCalled()
  })

  test("forwards the authenticated token and its credential identity downstream", async () => {
    const auth = authResult("full")
    findWorkspaceByTokenHash.mockResolvedValue(auth)

    const headers = new Headers({ Authorization: "Bearer ws1_abc" })
    await callMiddleware(headers, "GET")

    expect(next).toHaveBeenCalledWith({
      context: {
        workspace: auth.workspace,
        apiToken: {
          id: "token-1",
          workspaceId: undefined,
          permission: "full",
          scopes: undefined,
          isDefault: undefined,
        },
        apiCredentialId: "api-token:token-1",
      },
    })
  })

  test("authenticates an OAuth principal with user attribution and forwards x-workspace-id", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(undefined)
    verifyMcpAccessToken.mockResolvedValue({
      clientId: "client-oauth",
      userId: "user-oauth",
    })
    resolvePrincipal.mockResolvedValue({
      kind: "principal",
      principal: oauthPrincipal,
    })
    const headers = new Headers({
      Authorization: "Bearer header.payload.signature",
      "User-Agent": "MCP Inspector",
      "x-workspace-id": "ws-oauth",
    })

    await callMiddleware(headers, "GET")

    expect(resolvePrincipal).toHaveBeenCalledWith({
      clientId: "client-oauth",
      userId: "user-oauth",
      workspaceId: "ws-oauth",
    })
    expect(next).toHaveBeenCalledWith({
      context: {
        workspace: oauthPrincipal.workspace,
        apiToken: {
          id: "oauth:client-oauth:user-oauth",
          workspaceId: "ws-oauth",
          permission: "full",
          scopes: null,
          isDefault: false,
        },
        apiCredentialId: "mcp-oauth:client-oauth",
      },
    })
    expect(withAuditContext).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-oauth",
        workspaceId: "ws-oauth",
        source: "mcp-oauth:client-oauth",
        userAgent: "MCP Inspector",
      }),
      expect.any(Function),
    )
  })

  test("maps a forbidden OAuth principal to 403", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(undefined)
    verifyMcpAccessToken.mockResolvedValue({
      clientId: "client-oauth",
      userId: "user-oauth",
    })
    resolvePrincipal.mockResolvedValue({ kind: "forbidden" })

    await expect(
      callMiddleware(
        new Headers({ Authorization: "Bearer header.payload.signature" }),
        "GET",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 })
  })

  test("maps OAuth workspace selection to a documented 400", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(undefined)
    verifyMcpAccessToken.mockResolvedValue({
      clientId: "client-oauth",
      userId: "user-oauth",
    })
    resolvePrincipal.mockResolvedValue({
      kind: "workspaceSelectionRequired",
      workspaces: [{ id: "ws-1", name: "Alpha" }],
    })

    await expect(
      callMiddleware(
        new Headers({ Authorization: "Bearer header.payload.signature" }),
        "GET",
      ),
    ).rejects.toMatchObject({
      code: "WORKSPACE_SELECTION_REQUIRED",
      status: 400,
      message: expect.stringContaining("ws-1 (Alpha)"),
    })
  })

  test("maps an invalid OAuth token to 401", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(undefined)
    resolvePrincipal.mockResolvedValue({ kind: "invalidToken" })

    await expect(
      callMiddleware(
        new Headers({ Authorization: "Bearer header.payload.signature" }),
        "GET",
      ),
    ).rejects.toMatchObject({ code: "INVALID_CHATBOT_TOKEN", status: 401 })
  })

  test("rejects a non-JWT bearer without verifying it as an OAuth token", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(undefined)

    await expect(
      callMiddleware(
        new Headers({ Authorization: "Bearer revoked-api-key" }),
        "GET",
      ),
    ).rejects.toMatchObject({ code: "INVALID_CHATBOT_TOKEN", status: 401 })
    expect(verifyMcpAccessToken).not.toHaveBeenCalled()
    expect(resolvePrincipal).not.toHaveBeenCalled()
  })

  test("maps a token the verifier rejects to 401", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(undefined)
    verifyMcpAccessToken.mockResolvedValue(null)

    await expect(
      callMiddleware(
        new Headers({ Authorization: "Bearer header.payload.signature" }),
        "GET",
      ),
    ).rejects.toMatchObject({ code: "INVALID_CHATBOT_TOKEN", status: 401 })
    expect(resolvePrincipal).not.toHaveBeenCalled()
  })

  test("maps a JWKS outage to 503 instead of 500", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(undefined)
    const { McpTokenVerificationUnavailableError } = await import(
      "@chatbotx.io/auth/mcp-resource"
    )
    verifyMcpAccessToken.mockRejectedValue(
      new McpTokenVerificationUnavailableError(),
    )

    await expect(
      callMiddleware(
        new Headers({ Authorization: "Bearer header.payload.signature" }),
        "GET",
      ),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", status: 503 })
  })

  test("never sends a query-string workspace token to OAuth resolution", async () => {
    findWorkspaceByTokenHash.mockResolvedValue(undefined)

    await expect(
      callMiddleware(
        new Headers(),
        "GET",
        "https://example.com/api/v1/tags?token=legacy-workspace-token",
      ),
    ).rejects.toMatchObject({ code: "INVALID_CHATBOT_TOKEN", status: 401 })
    expect(resolvePrincipal).not.toHaveBeenCalled()
  })
})

test.each([
  "/v1/zalo-accounts/{accountId}/conversations/{conversationId}/messages/{messageId}/hide-locally",
  "/v1/zalo-accounts/{accountId}/conversations/{conversationId}/messages/{messageId}/recall",
  "/v1/zalo-accounts/{accountId}/conversations/{conversationId}/messages/{messageId}/delete-on-zalo",
  "/v1/zalo-accounts/{accountId}/conversations/{conversationId}/delete-on-zalo",
])("Zalo deletion route uses real token gates: %s", async (path) => {
  const headers = new Headers({ Authorization: "Bearer ws1_abc" })
  getAccessState.mockResolvedValue({ blocked: true, reason: "status" })
  findWorkspaceByTokenHash.mockResolvedValue(authResult())
  await callMiddleware(headers, "POST", undefined, path)
  expect(next).toHaveBeenCalledTimes(1)
  next.mockClear()
  findWorkspaceByTokenHash.mockResolvedValue(authResult("read_only"))
  await expect(
    callMiddleware(headers, "POST", undefined, path),
  ).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(next).not.toHaveBeenCalled()
  findWorkspaceByTokenHash.mockResolvedValue(authResult())
  isWorkspaceScheduledForDeletion.mockReturnValue(true)
  await expect(
    callMiddleware(headers, "POST", undefined, path),
  ).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(next).not.toHaveBeenCalled()
})

describe("Javis delegation", () => {
  const grant = {
    workspace_id: "11",
    user_id: "member-1",
    agent_id: "22",
    run_id: "1e5fef16-de60-4426-b964-e7ad0676bd98",
  }
  const approvalId = "ae0fb952-f52d-44ac-b515-b926eef2ef09"
  const contextHeaders = (token: string, workspaceId = "11") =>
    new Headers({
      authorization: `Bearer ${token}`,
      "x-workspace-id": workspaceId,
      "idempotency-key": "untrusted",
    })

  beforeEach(() => {
    authorizeJavis.mockReset().mockResolvedValue({
      id: "membership",
      userId: grant.user_id,
      workspaceId: grant.workspace_id,
      role: "admin",
      workspace: { id: grant.workspace_id, ownerId: "another-user" },
    })
    resolveAgent.mockReset().mockResolvedValue({
      id: grant.agent_id,
      mcpGroups: ["read", "crm", "settings"],
    })
    findUser.mockReset().mockResolvedValue({
      id: grant.user_id,
      connectionAuthorizations: { fixture: "not exposed" },
    })
  })

  test("reauthorizes the actual member and audits their identity for a read", async () => {
    const { access_token } = await issueJavisMcpToken({
      ...grant,
      access: "read",
    })
    await callMiddleware(
      contextHeaders(access_token),
      "GET",
      undefined,
      "/v1/tags",
    )
    expect(authorizeJavis).toHaveBeenCalledWith("11", "member-1")
    expect(resolveAgent).toHaveBeenCalledWith(
      grant.workspace_id,
      grant.agent_id,
    )
    expect(withAuditContext).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: grant.user_id,
        source: `javis:${grant.run_id}`,
        workspaceId: "11",
      }),
      expect.any(Function),
    )
    const ctx = next.mock.calls.at(-1)?.[0]?.context
    expect(ctx).toMatchObject({
      workspace: { id: "11" },
      member: { userId: "member-1" },
      user: { id: "member-1" },
      apiToken: { permission: "read_only" },
    })
    expect(ctx?.user).not.toHaveProperty("connectionAuthorizations")
    expect(findWorkspaceByTokenHash).not.toHaveBeenCalled()
  })

  test("an integration-only grant cannot gain channel access through a dual-scope public route", async () => {
    resolveAgent.mockResolvedValue({
      id: grant.agent_id,
      mcpGroups: ["api_integrations"],
    })
    const { access_token } = await issueJavisMcpToken({
      ...grant,
      access: "read",
    })
    await callMiddleware(
      contextHeaders(access_token),
      "GET",
      undefined,
      "/v1/connection-providers",
    )
    expect(next.mock.calls.at(-1)?.[0]?.context).toMatchObject({
      apiToken: { scopes: ["integrations"] },
    })
    await expect(
      callMiddleware(
        contextHeaders(access_token),
        "GET",
        undefined,
        "/v1/products",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
  test("rejects a different workspace, disallowed operation, and query-token transport", async () => {
    const { access_token } = await issueJavisMcpToken({
      ...grant,
      access: "read",
    })
    await expect(
      callMiddleware(
        contextHeaders(access_token, "12"),
        "GET",
        undefined,
        "/v1/tags",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      callMiddleware(
        contextHeaders(access_token),
        "POST",
        undefined,
        "/v1/tags",
        { name: "x" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      callMiddleware(
        new Headers(),
        "GET",
        `https://example.test/api/v1/tags?token=${access_token}`,
        "/v1/tags",
      ),
    ).rejects.toMatchObject({ code: "INVALID_CHATBOT_TOKEN" })
    expect(authorizeJavis).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
  })

  test("rechecks live membership and selected agent on previously issued grants", async () => {
    const { access_token } = await issueJavisMcpToken({
      ...grant,
      access: "read",
    })
    authorizeJavis.mockRejectedValueOnce(new Error("membership removed"))
    await expect(
      callMiddleware(
        contextHeaders(access_token),
        "GET",
        undefined,
        "/v1/tags",
      ),
    ).rejects.toThrow("membership removed")
    resolveAgent.mockResolvedValueOnce({ id: "changed" })
    await expect(
      callMiddleware(
        contextHeaders(access_token),
        "GET",
        undefined,
        "/v1/tags",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(next).not.toHaveBeenCalled()
  })

  test("rejects a still-valid read grant after the agent MCP group is removed", async () => {
    const { access_token } = await issueJavisMcpToken({
      ...grant,
      access: "read",
    })
    resolveAgent.mockResolvedValueOnce({ id: grant.agent_id, mcpGroups: [] })
    await expect(
      callMiddleware(
        contextHeaders(access_token),
        "GET",
        undefined,
        "/v1/tags",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(next).not.toHaveBeenCalled()
  })

  test("a manage grant has one operation and replaces client idempotency with the approval ID", async () => {
    const { access_token } = await issueJavisMcpToken({
      ...grant,
      access: "manage",
      mutation: {
        operationId: "tags.create",
        approvalId,
        inputHash: await fingerprintInput({ name: "test tag" }),
      },
    })
    await expect(
      callMiddleware(
        contextHeaders(access_token),
        "PUT",
        undefined,
        "/v1/tags/{id}",
        { id: "13", name: "other" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      callMiddleware(
        contextHeaders(access_token),
        "POST",
        undefined,
        "/v1/tags",
        { name: "x", unexpected: true },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await callMiddleware(
      contextHeaders(access_token),
      "POST",
      undefined,
      "/v1/tags",
      { name: "test tag" },
    )
    const ctx = next.mock.calls.at(-1)?.[0]?.context
    expect(ctx?.approvedIdempotencyKey).toBe(approvalId)
    await callMiddleware(
      contextHeaders(access_token),
      "GET",
      undefined,
      "/v1/tags",
    )
    expect(next.mock.calls.at(-1)?.[0]?.context).toMatchObject({
      apiToken: { permission: "read_only" },
    })
  })
  test("send-only REST delegation accepts a targeted lookup and denies profile access before dispatch", async () => {
    resolveAgent.mockResolvedValue({ id: grant.agent_id, mcpGroups: ["send"] })
    const { access_token } = await issueJavisMcpToken({
      ...grant,
      access: "read",
    })
    const list = vi.fn()
    const router = {
      list: base
        .route({ method: "GET", path: "/v1/contacts" })
        .use(workspaceTokenAuthMidddleware)
        .input(
          listContactsPublicRequest.extend({
            view: z.literal("recipients").optional(),
          }),
        )
        .handler(({ input }) => {
          list(input)
          return {}
        }),
    }
    const handler = new OpenAPIHandler(router, {
      plugins: [
        new SmartCoercionPlugin({
          schemaConverters: [new ZodToJsonSchemaConverter()],
        }),
      ],
    })
    const send = (query: string) =>
      handler.handle(
        new Request(`http://builder:3000/api/v1/contacts?${query}`, {
          headers: contextHeaders(access_token),
        }),
        {
          prefix: "/api",
          context: { headers: contextHeaders(access_token) },
        },
      )
    const query = "view=recipients&keyword=An&perPage=3&withCount=false"
    expect((await send(query)).response?.status).toBe(200)
    expect((await send("keyword=An")).response?.status).toBe(403)
    expect(
      (await send(query.replace("perPage=3", "perPage=51"))).response?.status,
    ).toBe(403)
    expect(
      (await send(query.replace("keyword=An", "keyword=%20"))).response?.status,
    ).toBe(403)
    expect((await send(`${query}&page=2`)).response?.status).toBe(403)
    expect(list).toHaveBeenCalledTimes(1)
  })

  test("a catalog write binds the JSON on the wire before applying the public procedure's defaults", async () => {
    resolveAgent.mockResolvedValue({
      id: grant.agent_id,
      mcpGroups: ["api_automation"],
    })
    const payload = { name: "lead_origin", type: "shortText" }
    const { access_token } = await issueJavisMcpToken({
      ...grant,
      access: "manage",
      mutation: {
        operationId: "botFields.create",
        approvalId,
        inputHash: await fingerprintInput(payload),
      },
    })
    const handler = new OpenAPIHandler(
      {
        create: base
          .route({ method: "POST", path: "/v1/bot-fields" })
          .use(workspaceTokenAuthMidddleware)
          .input(
            createBotFieldRequest.extend({
              value: createBotFieldRequest.shape.value.default(null),
              description:
                createBotFieldRequest.shape.description.default(null),
            }),
          )
          .handler(({ input }) => input),
      },
      {
        plugins: [
          new SmartCoercionPlugin({
            schemaConverters: [new ZodToJsonSchemaConverter()],
          }),
        ],
      },
    )
    const headers = contextHeaders(access_token)
    headers.set("content-type", "application/json")
    const send = (body: Record<string, unknown>) =>
      handler.handle(
        new Request("http://builder:3000/api/v1/bot-fields", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
        { prefix: "/api", context: { headers } },
      )
    const allowed = await send(payload)
    expect(allowed.response?.status).toBe(200)
    expect(await allowed.response?.json()).toMatchObject({
      ...payload,
      value: null,
      description: null,
    })
    expect((await send({ ...payload, value: "other" })).response?.status).toBe(
      403,
    )
  })

  test("REST parser presents path and body fields to the delegated mutation check", async () => {
    const { access_token } = await issueJavisMcpToken({
      ...grant,
      access: "manage",
      mutation: {
        operationId: "workingHours.update",
        approvalId,
        inputHash: await fingerprintInput({ id: "72", name: "Morning" }),
      },
    })
    const changed = vi.fn()
    const router = {
      update: base
        .route({ method: "PATCH", path: "/v1/working-hours/{id}" })
        .use(workspaceTokenAuthMidddleware)
        .input(z.object({ id: z.string(), name: z.string() }))
        .handler(({ input }) => {
          changed(input)
          return input
        }),
    }
    const handler = new OpenAPIHandler(router)
    const headers = contextHeaders(access_token)
    headers.set("content-type", "application/json")
    const send = (id: string, name: string) =>
      handler.handle(
        new Request(`http://builder:3000/api/v1/working-hours/${id}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ name }),
        }),
        { prefix: "/api", context: { headers: contextHeaders(access_token) } },
      )
    expect((await send("72", "Later")).response?.status).toBe(403)
    expect((await send("73", "Morning")).response?.status).toBe(403)
    expect((await send("72", "Morning")).response?.status).toBe(200)
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      id: "72",
      name: "Morning",
    })
  })
})

vi.mock(
  "@/features/agentos/lib/public-mcp-catalog.server",
  () => import("./helpers/javis-catalog-fixture"),
)
