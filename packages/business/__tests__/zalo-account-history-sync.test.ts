import type { ZaloAccountHistoryRun } from "@chatbotx.io/database/schema"
import type { ZaloAccountRuntimeOrder } from "@chatbotx.io/sdk"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  findAccount: vi.fn(),
  updateRun: vi.fn(),
  preparedContext: vi.fn(),
  directTarget: vi.fn(),
  findGroup: vi.fn(),
  catchupTargets: vi.fn(),
  findRuntime: vi.fn(),
  findDirectConversations: vi.fn(),
  historyPageAndWait: vi.fn(),
  historyLeaseIsCurrent: vi.fn(),
  ingestPage: vi.fn(),
}))

vi.mock("@chatbotx.io/database/repositories", () => ({
  integrationZaloAccountRepository: {
    findByIdForWorkspace: mocks.findAccount,
    updateHistoryRun: mocks.updateRun,
    findConnectedRuntimeOrder: mocks.findRuntime,
  },
  integrationZaloAccountGroupRepository: {
    findByProviderId: mocks.findGroup,
    listHistoryCatchupTargets: mocks.catchupTargets,
  },
  zaloAccountSendAttemptRepository: {
    preparedContext: mocks.preparedContext,
    directTarget: mocks.directTarget,
  },
}))
vi.mock("../src/conversation/service", () => ({
  conversationService: { findDMByContactIds: mocks.findDirectConversations },
}))
vi.mock("../src/zalo-account/transport.service", () => ({
  zaloAccountCommandTransportService: {
    historyPageAndWait: mocks.historyPageAndWait,
    historyLeaseIsCurrent: mocks.historyLeaseIsCurrent,
  },
}))
vi.mock("../src/zalo-account/history-ingest", () => ({
  zaloAccountHistoryIngestService: { ingestPage: mocks.ingestPage },
}))

import { zaloAccountHistorySyncService } from "../src/zalo-account/history-sync.service"
import { isZaloAccountHistorySyncEnabled } from "../src/zalo-account/native-operation-policy"

const accountScope = { workspaceId: "1", accountId: "2" }
const target = { ...accountScope, conversationId: "3", contactInboxId: "4" }
const directContact = {
  id: target.contactInboxId,
  inboxId: "5",
  contactId: "6",
  contactKind: "person",
  channel: "zaloAccount",
  sourceId: "peer-1",
}
const directConversation = {
  id: target.conversationId,
  sourceId: null,
  contactId: "6",
}
const historyMessage = {
  threadType: "user",
  threadId: "peer-1",
  providerMessageId: "original",
}

function page(messages: unknown[] = [], details: Record<string, unknown> = {}) {
  return {
    status: "applied",
    historyLease: { ownerId: "gateway", fenceToken: "7" },
    result: {
      status: "synced",
      historyPage: {
        messages,
        providerRowCount: messages.length,
        invalidRowCount: 0,
        fingerprint: "a".repeat(64),
        providerExhausted: true,
        ...details,
      },
    },
  }
}

let latest: ZaloAccountHistoryRun | undefined
let groupLatest: ZaloAccountHistoryRun | undefined
let runtime: ZaloAccountRuntimeOrder | undefined
const RUN_ID_PATTERN = /^\d+$/

function mockAutomaticSocket() {
  vi.stubEnv("ZALO_ACCOUNT_HISTORY_AUTO_SYNC_ENABLED", "true")
  const socket = { inboxId: "5", fenceToken: "9", epoch: 2, socketAttempt: 1 }
  runtime = {
    ...socket,
    state: "connected",
    occurredAt: new Date().toISOString(),
  }
  return { ...accountScope, ...socket }
}

function mockCatchupGroups() {
  const groups = [
    { conversationId: "3", contactInboxId: "4", providerGroupId: "group-1" },
    { conversationId: "7", contactInboxId: "8", providerGroupId: "group-2" },
  ]
  mocks.catchupTargets.mockResolvedValue(groups)
  mocks.preparedContext.mockImplementation(({ conversationId }) => {
    const group = groups.find(
      (candidate) => candidate.conversationId === conversationId,
    )
    return (
      group && {
        contactInbox: {
          ...directContact,
          contactKind: "group",
          sourceId: `za:group:${group.providerGroupId}`,
        },
      }
    )
  })
  mocks.findGroup.mockImplementation(({ providerGroupId }) => {
    const group = groups.find(
      (candidate) => candidate.providerGroupId === providerGroupId,
    )
    return (
      group && {
        ...group,
        accessible: true,
        receiveEnabled: true,
        policyEpoch: 8,
      }
    )
  })
  return groups
}

beforeEach(() => {
  latest = undefined
  groupLatest = undefined
  runtime = undefined
  vi.resetAllMocks()
  vi.stubEnv("ZALO_ACCOUNT_HISTORY_SYNC_ENABLED", "true")
  mocks.findAccount.mockImplementation(async () => ({
    id: "2",
    inboxId: "5",
    operations: { history: latest, automaticGroupHistory: groupLatest },
    zaloUid: "own-peer",
    groupMessagingEnabled: true,
    groupPolicyEpoch: 7,
  }))
  mocks.catchupTargets.mockResolvedValue([])
  mocks.findRuntime.mockImplementation(async () => ({ runtime }))
  mocks.updateRun.mockImplementation((_input, apply, lane) => {
    if (lane === "automaticGroupHistory") {
      groupLatest = apply(groupLatest, runtime) ?? groupLatest
      return Promise.resolve(groupLatest)
    }
    latest = apply(latest, runtime) ?? latest
    return Promise.resolve(latest)
  })
  mocks.preparedContext.mockResolvedValue({
    contactInbox: directContact,
    conversation: directConversation,
  })
  mocks.directTarget.mockResolvedValue(directContact)
  mocks.findDirectConversations.mockResolvedValue([directConversation])
  mocks.historyPageAndWait.mockResolvedValue(page())
  mocks.historyLeaseIsCurrent.mockResolvedValue(true)
  mocks.ingestPage.mockResolvedValue({
    imported: 1,
    existing: 0,
    skipped: 0,
    deferred: 0,
    mediaQueued: 1,
    partial: false,
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("Zalo Account history sync", () => {
  it("performs no provider work when explicitly disabled", async () => {
    vi.stubEnv("ZALO_ACCOUNT_HISTORY_SYNC_ENABLED", "false")
    expect(isZaloAccountHistorySyncEnabled()).toBe(false)
    await expect(
      zaloAccountHistorySyncService.start({ ...target, commandId: "request" }),
    ).rejects.toThrow()
    expect(mocks.historyPageAndWait).not.toHaveBeenCalled()
  })

  it("separates a timed-out DM request, an empty accepted page, and no eligible groups", async () => {
    const automatic = mockAutomaticSocket()
    mocks.historyPageAndWait.mockResolvedValueOnce({
      status: "failed",
      error: "history_timeout",
    })
    await zaloAccountHistorySyncService.startAutomatic(automatic)
    const first =
      await zaloAccountHistorySyncService.accountStatus(accountScope)
    expect(first).toMatchObject({
      run: {
        status: "failed",
        error: "timeout",
        pages: 0,
        messages: 0,
        canResume: true,
      },
      groupCatchup: { status: "complete", pages: 0, messages: 0, skipped: 0 },
    })
    expect(first.run).toBeTruthy()
    const resumed = await zaloAccountHistorySyncService.resume({
      ...accountScope,
      commandId: "resume",
      runId: first.run?.runId ?? "",
    })
    expect(resumed).toMatchObject({
      status: "complete",
      pages: 1,
      messages: 0,
      canResume: false,
    })
    expect(mocks.ingestPage).not.toHaveBeenCalled()
  })

  it("checks the exact contact and conversation before requesting DM history", async () => {
    mocks.historyPageAndWait.mockResolvedValue(page([historyMessage]))
    const result = await zaloAccountHistorySyncService.start({
      ...target,
      commandId: "request",
    })

    expect(mocks.preparedContext).toHaveBeenCalledWith({
      workspaceId: "1",
      inboxId: "5",
      conversationId: "3",
      contactInboxId: "4",
    })
    expect(mocks.historyPageAndWait).toHaveBeenCalledWith(
      expect.objectContaining({
        history: { threadType: "user", threadId: "peer-1" },
      }),
    )
    expect(result).toMatchObject({
      runId: expect.stringMatching(RUN_ID_PATTERN),
      conversationId: "3",
      status: "complete",
      pages: 1,
      messages: 1,
      mediaQueued: 1,
    })
    await expect(
      zaloAccountHistorySyncService.status(accountScope),
    ).resolves.toBeNull()
  })

  it("stops a replayed provider page without ingesting it or keeping a stale cursor", async () => {
    mocks.historyPageAndWait.mockResolvedValue(
      page([historyMessage], {
        providerExhausted: false,
        oldestProviderMessageId: "next-id",
      }),
    )
    const first = await zaloAccountHistorySyncService.start({
      ...target,
      commandId: "request",
    })
    await expect(
      zaloAccountHistorySyncService.resume({
        ...target,
        commandId: "resume",
        runId: first.runId,
      }),
    ).resolves.toMatchObject({
      status: "partial",
      canResume: false,
      error: "repeated_page",
    })
    expect(mocks.ingestPage).toHaveBeenCalledOnce()
    expect(latest?.cursor).toBeUndefined()
  })

  it("claims one page and deduplicates start and resume requests", async () => {
    mocks.historyPageAndWait.mockResolvedValueOnce(
      page([historyMessage], {
        providerExhausted: false,
        oldestProviderMessageId: "next-id",
      }),
    )
    const request = { ...target, commandId: "request" }
    const first = await zaloAccountHistorySyncService.start(request)
    await expect(zaloAccountHistorySyncService.start(request)).resolves.toEqual(
      first,
    )
    const resume = { ...target, commandId: "resume", runId: first.runId }
    const completed = await zaloAccountHistorySyncService.resume(resume)
    await expect(zaloAccountHistorySyncService.resume(resume)).resolves.toEqual(
      completed,
    )

    expect(mocks.historyPageAndWait).toHaveBeenCalledTimes(2)
    expect(mocks.historyPageAndWait.mock.calls[1]?.[0].history).toEqual({
      threadType: "user",
      threadId: "peer-1",
      cursor: "next-id",
    })
  })

  it("keeps ad-hoc account history quiet and skips unknown provider peers", async () => {
    mocks.historyPageAndWait.mockResolvedValue(
      page([
        historyMessage,
        {
          ...historyMessage,
          threadId: "unknown-peer",
        },
      ]),
    )
    mocks.directTarget
      .mockResolvedValueOnce(directContact)
      .mockResolvedValueOnce(null)

    const run = await zaloAccountHistorySyncService.start({
      ...accountScope,
      commandId: "account",
    })

    expect(run).toMatchObject({
      status: "partial",
      pages: 1,
      messages: 1,
      skipped: 1,
    })
    expect(mocks.ingestPage).toHaveBeenCalledTimes(1)
    expect(mocks.ingestPage).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: target.conversationId,
        contactInboxId: target.contactInboxId,
        messages: [historyMessage],
      }),
    )
  })

  it("does not advance the cursor or count a page with incomplete persistence", async () => {
    mocks.historyPageAndWait.mockResolvedValue(
      page([historyMessage], {
        providerExhausted: false,
        oldestProviderMessageId: "next-id",
      }),
    )
    mocks.ingestPage.mockResolvedValue({
      imported: 1,
      existing: 0,
      skipped: 0,
      deferred: 1,
      mediaQueued: 1,
      partial: true,
    })

    const run = await zaloAccountHistorySyncService.start({
      ...target,
      commandId: "request",
    })

    expect(run).toMatchObject({
      status: "partial",
      error: "persistence_incomplete",
      pages: 0,
      messages: 0,
      canResume: true,
    })
    expect(latest?.cursor).toBeUndefined()
  })

  it("counts a permanent omission and advances the provider cursor without claiming completeness", async () => {
    mocks.historyPageAndWait.mockResolvedValue(
      page([historyMessage], {
        providerExhausted: false,
        oldestProviderMessageId: "next-id",
      }),
    )
    mocks.ingestPage.mockResolvedValue({
      imported: 1,
      existing: 0,
      skipped: 1,
      deferred: 0,
      mediaQueued: 1,
      partial: true,
    })

    const run = await zaloAccountHistorySyncService.start({
      ...target,
      commandId: "request",
    })

    expect(run).toMatchObject({
      status: "partial",
      pages: 1,
      messages: 1,
      skipped: 1,
      canResume: true,
    })
    expect(latest?.cursor).toBe("next-id")
  })

  it("leaves the checkpoint untouched if the gateway lease changed during import", async () => {
    mocks.historyPageAndWait.mockResolvedValue(page([historyMessage]))
    mocks.historyLeaseIsCurrent.mockResolvedValue(false)

    const run = await zaloAccountHistorySyncService.start({
      ...target,
      commandId: "request",
    })

    expect(mocks.ingestPage).toHaveBeenCalledTimes(1)
    expect(run).toMatchObject({
      error: "socket_changed",
      pages: 0,
      messages: 0,
      canResume: true,
    })
  })

  it("catches up an eligible group once per socket without replacing the direct checkpoint", async () => {
    vi.stubEnv("ZALO_ACCOUNT_HISTORY_AUTO_SYNC_ENABLED", "true")
    const socket = { inboxId: "5", fenceToken: "9", epoch: 2, socketAttempt: 1 }
    runtime = {
      ...socket,
      state: "connected",
      occurredAt: new Date().toISOString(),
    }
    mocks.catchupTargets.mockResolvedValue([
      { conversationId: "3", contactInboxId: "4" },
    ])
    mocks.preparedContext.mockResolvedValue({
      contactInbox: {
        ...directContact,
        contactKind: "group",
        sourceId: "za:group:provider-group",
      },
      conversation: directConversation,
    })
    mocks.findGroup.mockResolvedValue({
      id: "group-row",
      providerGroupId: "provider-group",
      conversationId: "3",
      contactInboxId: "4",
      accessible: true,
      receiveEnabled: true,
      policyEpoch: 8,
    })

    await zaloAccountHistorySyncService.startAutomatic({
      ...accountScope,
      ...socket,
    })
    await zaloAccountHistorySyncService.startAutomatic({
      ...accountScope,
      ...socket,
    })

    expect(
      mocks.historyPageAndWait.mock.calls.map(([request]) => request.history),
    ).toEqual([
      { threadType: "user" },
      {
        threadType: "group",
        threadId: "provider-group",
        accountPolicyEpoch: 7,
        groupPolicyEpoch: 8,
      },
    ])
    expect(latest?.scope).toEqual({ threadType: "user" })
    expect(groupLatest?.scope).toEqual({ threadType: "group" })
    expect(
      await zaloAccountHistorySyncService.accountStatus(accountScope),
    ).toMatchObject({
      run: { pages: 1 },
      groupCatchup: { pages: 1 },
    })
  })

  it("continues a bounded group batch on the next eligible reconnect", async () => {
    vi.stubEnv("ZALO_ACCOUNT_HISTORY_AUTO_SYNC_ENABLED", "true")
    const socket = { inboxId: "5", fenceToken: "9", epoch: 2, socketAttempt: 1 }
    runtime = {
      ...socket,
      state: "connected",
      occurredAt: new Date().toISOString(),
    }
    mocks.catchupTargets.mockResolvedValueOnce([
      { conversationId: null, contactInboxId: null },
      { conversationId: null, contactInboxId: null },
      { conversationId: null, contactInboxId: null },
      { conversationId: null, contactInboxId: null },
    ])

    await zaloAccountHistorySyncService.startAutomatic({
      ...accountScope,
      ...socket,
    })
    expect(groupLatest).toMatchObject({
      status: "partial",
      skipped: 3,
      cursor: "3",
    })
    if (groupLatest) {
      groupLatest.updatedAt = new Date(Date.now() - 6 * 60_000).toISOString()
    }
    runtime = { ...runtime, socketAttempt: 2 }
    await zaloAccountHistorySyncService.startAutomatic({
      ...accountScope,
      ...socket,
      socketAttempt: 2,
    })
    expect(mocks.catchupTargets).toHaveBeenLastCalledWith({
      ...accountScope,
      offset: 3,
      limit: 4,
    })
  })

  it("continues past an accepted group window and advances the bounded batch offset", async () => {
    const automatic = mockAutomaticSocket()
    const groups = mockCatchupGroups()
    mocks.catchupTargets.mockResolvedValue([
      ...groups,
      { conversationId: null, contactInboxId: null },
      { conversationId: "9", contactInboxId: "10" },
    ])
    mocks.historyPageAndWait
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(
        page(
          [{ ...historyMessage, threadType: "group", threadId: "group-1" }],
          { providerExhausted: false },
        ),
      )
      .mockResolvedValueOnce(
        page([{ ...historyMessage, threadType: "group", threadId: "group-2" }]),
      )

    await zaloAccountHistorySyncService.startAutomatic(automatic)

    expect(
      mocks.historyPageAndWait.mock.calls.map(
        ([request]) => request.history.threadId,
      ),
    ).toEqual([undefined, "group-1", "group-2"])
    expect(mocks.ingestPage).toHaveBeenCalledTimes(2)
    expect(groupLatest).toMatchObject({
      status: "partial",
      pages: 2,
      messages: 2,
      skipped: 1,
      error: "page_limit",
      cursor: "3",
      canResume: false,
    })
  })

  it("stops after a socket change between groups and keeps the already accepted page", async () => {
    const automatic = mockAutomaticSocket()
    mockCatchupGroups()
    mocks.historyPageAndWait
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(
        page([{ ...historyMessage, threadType: "group", threadId: "group-1" }]),
      )
    // The first group has a verified socket before the fetch and after ingest.
    mocks.findRuntime
      .mockImplementationOnce(async () => ({ runtime }))
      .mockImplementationOnce(() => {
        const verified = runtime
        if (runtime) {
          runtime = { ...runtime, socketAttempt: 2 }
        }
        return { runtime: verified }
      })

    await zaloAccountHistorySyncService.startAutomatic(automatic)

    expect(mocks.historyPageAndWait).toHaveBeenCalledTimes(2)
    expect(mocks.ingestPage).toHaveBeenCalledOnce()
    expect(groupLatest).toMatchObject({
      status: "partial",
      pages: 1,
      messages: 1,
      error: "socket_changed",
      canResume: false,
    })
  })

  it("automatically reads one page from the current socket and coalesces reconnects", async () => {
    vi.stubEnv("ZALO_ACCOUNT_HISTORY_AUTO_SYNC_ENABLED", "true")
    const socket = { inboxId: "5", fenceToken: "9", epoch: 2, socketAttempt: 1 }
    runtime = {
      state: "connected",
      fenceToken: "9",
      epoch: 2,
      socketAttempt: 1,
      occurredAt: new Date().toISOString(),
    }

    await zaloAccountHistorySyncService.startAutomatic({
      ...accountScope,
      ...socket,
      fenceToken: "8",
    })
    expect(mocks.historyPageAndWait).not.toHaveBeenCalled()
    await zaloAccountHistorySyncService.startAutomatic({
      ...accountScope,
      ...socket,
    })
    runtime = { ...runtime, socketAttempt: 2 }
    await zaloAccountHistorySyncService.startAutomatic({
      ...accountScope,
      ...socket,
      socketAttempt: 2,
    })

    expect(mocks.historyPageAndWait).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        history: { threadType: "user" },
        expectedFenceToken: "9",
      }),
    )
  })
})
