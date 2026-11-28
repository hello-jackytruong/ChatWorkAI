// @vitest-environment node

import { call } from "@orpc/server"
import { beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  findWorkspaceByTokenHash: vi.fn(),
  checkConversation: vi.fn(),
  conversationScope: vi.fn(),
  inboxRoster: vi.fn(),
  inboxPinnedMessages: vi.fn(),
  listMembers: vi.fn(),
  overview: vi.fn(),
  roster: vi.fn(),
}))

vi.mock("@chatbotx.io/business", () => ({
  workspaceApiTokenService: {
    findWorkspaceByTokenHash: mocks.findWorkspaceByTokenHash,
  },
  mcpOAuthService: {
    resolvePrincipal: vi.fn().mockResolvedValue({ kind: "invalidToken" }),
  },
  isWorkspaceScheduledForDeletion: vi.fn().mockReturnValue(false),
  userQuotaService: {
    getAccessState: vi.fn().mockResolvedValue({ blocked: false }),
  },
  quotaEnforcementService: { isAtLimit: vi.fn().mockResolvedValue(false) },
}))
vi.mock("@chatbotx.io/business/zalo-account", () => ({
  zaloAccountGroupService: { listMembers: mocks.listMembers },
  zaloAccountGroupReadService: {
    overview: mocks.overview,
    members: mocks.roster,
    inboxMembers: mocks.inboxRoster,
    inboxPinnedMessages: mocks.inboxPinnedMessages,
  },
}))
vi.mock("@/lib/public-api/member-scope", () => ({
  assertConversationAccessForCaller: mocks.checkConversation,
  conversationScopeForCaller: mocks.conversationScope,
}))
vi.mock("@/lib/log", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/lib/rate-limit/api-rate-limit", () => ({
  assertApiNotRateLimited: vi.fn(),
}))
vi.mock("@/lib/rate-limit/guest-rate-limit", () => ({
  getGuestClientIp: () => "203.0.113.9",
}))
vi.mock("@/env", () => ({ isCloud: () => true }))
vi.mock("@/middlewares/auth", () => ({ authMiddleware: vi.fn() }))

import { zaloAccountGroupAdministrationOperations } from "../src/features/zalo-accounts/api/group-administration"
import { zaloAccountGroupMemberOperations } from "../src/features/zalo-accounts/api/group-members"

const input = { accountId: "1", groupId: "2", conversationId: "3" }
const invoke = () =>
  call(zaloAccountGroupMemberOperations.listGroupMembers, input, {
    context: {
      headers: new Headers({ Authorization: "Bearer cbx_ws_fixture" }),
    },
  })
const token = (scopes: string[]) => ({
  workspace: { id: "w", ownerId: "owner" },
  apiToken: { id: "token", permission: "read_only", scopes },
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.findWorkspaceByTokenHash.mockResolvedValue(token(["inbox"]))
  mocks.checkConversation.mockResolvedValue({ id: input.conversationId })
})

it("allows bounded reads in the Inbox scope and calls the shared anchored service", async () => {
  const result = { members: [{ uid: "1000", name: "Linh" }], complete: false }
  mocks.listMembers.mockResolvedValue(result)
  await expect(invoke()).resolves.toEqual(result)
  expect(mocks.checkConversation).toHaveBeenCalledWith(
    expect.anything(),
    input.conversationId,
  )
  expect(mocks.listMembers).toHaveBeenCalledWith({
    ...input,
    workspaceId: "w",
    limit: 20,
  })
})

it("requires Inbox scope before accessing the selected group", async () => {
  mocks.findWorkspaceByTokenHash.mockResolvedValue(token(["channels"]))
  await expect(invoke()).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(mocks.checkConversation).not.toHaveBeenCalled()
  expect(mocks.listMembers).not.toHaveBeenCalled()
})

it("uses the shared anchored roster projection with the Inbox token scope", async () => {
  const roster = { members: [], complete: false, visibility: "restricted" }
  mocks.inboxRoster.mockResolvedValue(roster)
  const invokeRoster = () =>
    call(
      zaloAccountGroupMemberOperations.listGroupInboxMembers,
      { ...input, cursor: "next-page" },
      {
        context: {
          headers: new Headers({ Authorization: "Bearer cbx_ws_fixture" }),
        },
      },
    )

  await expect(invokeRoster()).resolves.toEqual(roster)
  expect(mocks.inboxRoster).toHaveBeenCalledExactlyOnceWith({
    ...input,
    cursor: "next-page",
    workspaceId: "w",
  })
  mocks.inboxRoster.mockClear()

  mocks.findWorkspaceByTokenHash.mockResolvedValue(token(["channels"]))
  await expect(invokeRoster()).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(mocks.inboxRoster).not.toHaveBeenCalled()
})

it("reads a scoped administration roster without an Inbox conversation", async () => {
  mocks.findWorkspaceByTokenHash.mockResolvedValue(token(["channels"]))
  const roster = { members: [], complete: false, visibility: "restricted" }
  mocks.roster.mockResolvedValue(roster)
  await expect(
    call(
      zaloAccountGroupAdministrationOperations.listGroupAdministrationMembers,
      {
        accountId: "1",
        groupId: "2",
        cursor: "cursor",
        limit: 15,
      },
      {
        context: {
          headers: new Headers({ Authorization: "Bearer cbx_ws_fixture" }),
        },
      },
    ),
  ).resolves.toEqual(roster)
  expect(mocks.roster).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "w",
    accountId: "1",
    groupId: "2",
    cursor: "cursor",
    limit: 15,
  })
  expect(mocks.checkConversation).not.toHaveBeenCalled()
})

it("uses Inbox scope and the shared anchored projection for group pinned messages", async () => {
  const result = { items: [], partial: true }
  mocks.inboxPinnedMessages.mockResolvedValue(result)
  const invokePinned = () =>
    call(zaloAccountGroupMemberOperations.listInboxGroupPinnedMessages, input, {
      context: {
        headers: new Headers({ Authorization: "Bearer cbx_ws_fixture" }),
      },
    })
  await expect(invokePinned()).resolves.toEqual(result)
  expect(mocks.inboxPinnedMessages).toHaveBeenCalledExactlyOnceWith({
    ...input,
    workspaceId: "w",
  })
  mocks.inboxPinnedMessages.mockClear()
  mocks.findWorkspaceByTokenHash.mockResolvedValue(token(["channels"]))
  await expect(invokePinned()).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(mocks.inboxPinnedMessages).not.toHaveBeenCalled()
})

it("denies an Inbox-only token before reading management metadata", async () => {
  await expect(
    call(
      zaloAccountGroupAdministrationOperations.getGroupAdministration,
      {
        accountId: "1",
        groupId: "2",
      },
      {
        context: {
          headers: new Headers({ Authorization: "Bearer cbx_ws_fixture" }),
        },
      },
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(mocks.overview).not.toHaveBeenCalled()
})
