// @vitest-environment node

import { createHmac } from "node:crypto"
import { beforeEach, expect, test, vi } from "vitest"
import { POST } from "@/app/api/internal/agentos/mcp-credential/route"
import {
  issueJavisMcpToken,
  verifyJavisMcpToken,
} from "@/features/agentos/lib/javis-mcp-token"

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  resolveAgent: vi.fn(),
}))
const internalSecret = "local-test-javis-service-credential"
vi.mock("@/env", () => ({
  env: {
    AGENTOS_INTERNAL_SECRET: "local-test-javis-service-credential",
    BETTER_AUTH_SECRET: "local-test-builder-signing-secret",
  },
}))
vi.mock("@/features/agentos/lib/workspace-access", () => ({
  authorizeWorkspaceAssistant: mocks.authorize,
  resolveWorkspaceAgent: mocks.resolveAgent,
}))

const readGrant = {
  workspace_id: "11",
  user_id: "member-1",
  agent_id: "22",
  run_id: "1e5fef16-de60-4426-b964-e7ad0676bd98",
  access: "read" as const,
}

function call(body: unknown, host = "builder:3000", secret = internalSecret) {
  return POST(
    new Request("http://builder:3000/api/internal/agentos/mcp-credential", {
      method: "POST",
      headers: { host, authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    }),
  )
}

beforeEach(() => {
  vi.restoreAllMocks()
  mocks.authorize.mockReset().mockResolvedValue({ userId: readGrant.user_id })
  mocks.resolveAgent.mockReset().mockResolvedValue({
    id: readGrant.agent_id,
    mcpGroups: ["read", "crm", "settings"],
  })
})

test("issues a short-lived read bearer for the live member and agent", async () => {
  const response = await call(readGrant)
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  const result = await response.json()
  expect(result.expires_in).toBe(90)
  expect(await verifyJavisMcpToken(result.access_token)).toMatchObject(
    readGrant,
  )
  expect(mocks.authorize).toHaveBeenCalledWith("11", "member-1")
})

test("requires private host, service authentication, real membership and the current agent", async () => {
  expect((await call(readGrant, "public.example")).status).toBe(404)
  expect((await call(readGrant, "builder:3000", "bad")).status).toBe(401)
  expect(mocks.authorize).not.toHaveBeenCalled()
  mocks.authorize.mockRejectedValueOnce(new Error("revoked"))
  expect((await call(readGrant)).status).toBe(404)
  expect((await call({ ...readGrant, agent_id: "23" })).status).toBe(404)
})

test("the internal runtime cannot mint a manage bearer", async () => {
  const response = await call({
    ...readGrant,
    access: "manage",
    mutation: {
      operationId: "tags.create",
      approvalId: readGrant.run_id,
      inputHash: "a".repeat(64),
    },
  })
  expect(response.status).toBe(400)
  expect(mocks.authorize).not.toHaveBeenCalled()
})

test("signature tampering and expired grants fail closed", async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  const { access_token } = await issueJavisMcpToken(readGrant)
  const signatureStart = access_token.lastIndexOf(".") + 1
  const different = access_token[signatureStart] === "a" ? "b" : "a"
  const tampered =
    access_token.slice(0, signatureStart) +
    different +
    access_token.slice(signatureStart + 1)
  expect(await verifyJavisMcpToken(tampered)).toBeNull()
  clock.mockReturnValue(now + 91_000)
  expect(await verifyJavisMcpToken(access_token)).toBeNull()
})

test("the AgentOS service secret cannot sign delegation grants", async () => {
  const { access_token } = await issueJavisMcpToken(readGrant)
  const message = access_token.slice(0, access_token.lastIndexOf("."))
  const incorrectSignature = createHmac(
    "sha256",
    `chatwork/javis-mcp-delegation/v1\0${internalSecret}`,
  )
    .update(message)
    .digest("base64url")
  expect(
    await verifyJavisMcpToken(`${message}.${incorrectSignature}`),
  ).toBeNull()
})
