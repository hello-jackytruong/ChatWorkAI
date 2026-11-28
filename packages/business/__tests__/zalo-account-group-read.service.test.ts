import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  findAccount: vi.fn(),
  findGroup: vi.fn(),
  findByProviderId: vi.fn(),
  canAccessInbox: vi.fn(),
  listAccessibleByProviderIds: vi.fn(),
  readGroupAdministrationAndWait: vi.fn(),
  storeNativeOverview: vi.fn(),
  findGroupIdentity: vi.fn(),
  findManyForTranslation: vi.fn(),
  findMessage: vi.fn(),
  groupIdentities: vi.fn(),
  hiddenIds: vi.fn(),
}))

vi.mock("../src/zalo-account/service", () => ({
  zaloAccountService: { findById: mocks.findAccount },
}))
vi.mock("../src/zalo-account/transport.service", () => ({
  zaloAccountCommandTransportService: {
    readGroupAdministrationAndWait: mocks.readGroupAdministrationAndWait,
  },
}))
vi.mock("@chatbotx.io/database/repositories", () => ({
  createMessageRepository: async () => ({
    findManyForTranslation: mocks.findManyForTranslation,
    findById: mocks.findMessage,
  }),
  zaloAccountMessageRecallRepository: {
    findGroupIdentity: mocks.findGroupIdentity,
  },
  integrationZaloAccountGroupRepository: {
    find: mocks.findGroup,
    findByProviderId: mocks.findByProviderId,
    canAccessInbox: mocks.canAccessInbox,
    listAccessibleByProviderIds: mocks.listAccessibleByProviderIds,
    storeNativeOverview: mocks.storeNativeOverview,
  },
}))
vi.mock("../src/zalo-account/profile.service", () => ({
  zaloAccountProfileService: { groupIdentities: mocks.groupIdentities },
}))
vi.mock("../src/zalo-account/message-visibility", () => ({
  hiddenZaloAccountMessageIds: mocks.hiddenIds,
}))

const { zaloAccountGroupReadService } = await import(
  "../src/zalo-account/group-read.service"
)

const scope = {
  workspaceId: "workspace-1",
  accountId: "account-1",
  groupId: "group-1",
}
const group = {
  id: "group-1",
  providerGroupId: "provider-group-1",
  name: "Stored Group",
  accessible: true,
  policyEpoch: 3,
  conversationId: null,
  contactInboxId: null,
  sendEnabled: false,
  receiveEnabled: false,
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.findAccount.mockResolvedValue({
    id: "account-1",
    workspaceId: "workspace-1",
    inboxId: "inbox-1",
    groupPolicyEpoch: 2,
    groupMessagingEnabled: false,
  })
  mocks.groupIdentities.mockResolvedValue([])
  mocks.findGroup.mockResolvedValue(group)
  mocks.findByProviderId.mockResolvedValue(group)
})

describe("Zalo account group administration reads", () => {
  it("reads the exact account group without an Inbox conversation or send policy", async () => {
    const members = {
      kind: "members",
      members: [{ uid: "account-native", role: "owner" }],
      complete: true,
      visibility: "visible",
    }
    mocks.readGroupAdministrationAndWait.mockResolvedValue(members)
    await expect(
      zaloAccountGroupReadService.members(scope),
    ).resolves.toMatchObject(members)
    expect(mocks.findGroup).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      accountId: "account-1",
      id: "group-1",
    })
    expect(mocks.readGroupAdministrationAndWait).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace-1",
        accountId: "account-1",
        inboxId: "inbox-1",
        groupId: "provider-group-1",
        accountPolicyEpoch: 2,
        groupPolicyEpoch: 3,
        groupRead: { kind: "members", limit: 20 },
      }),
    )
  })

  it("rejects current native reads when access was lost or the runtime belongs to another Inbox", async () => {
    const admission = {
      ...scope,
      providerGroupId: group.providerGroupId,
      inboxId: "inbox-1",
      accountPolicyEpoch: 2,
      groupPolicyEpoch: 3,
    }
    await expect(
      zaloAccountGroupReadService.admit(admission),
    ).resolves.toBeUndefined()
    await expect(
      zaloAccountGroupReadService.admit({
        ...admission,
        inboxId: "other-inbox",
      }),
    ).rejects.toThrow()
    mocks.findByProviderId.mockResolvedValue({ ...group, accessible: false })
    await expect(zaloAccountGroupReadService.admit(admission)).rejects.toThrow()
    mocks.findGroup.mockResolvedValue(null)
    await expect(zaloAccountGroupReadService.members(scope)).rejects.toThrow()
    expect(mocks.readGroupAdministrationAndWait).not.toHaveBeenCalled()
  })

  it("retains a safe legacy overview with explicitly unknown role when the account cannot be queried", async () => {
    mocks.readGroupAdministrationAndWait.mockRejectedValue(new Error("offline"))
    await expect(
      zaloAccountGroupReadService.overview(scope),
    ).resolves.toMatchObject({
      groupId: "group-1",
      name: "Stored Group",
      role: "unknown",
      accessible: true,
    })
    expect(mocks.storeNativeOverview).not.toHaveBeenCalled()
  })

  it("returns only known accessible groups for an explicitly selected member", async () => {
    mocks.readGroupAdministrationAndWait.mockResolvedValue({
      kind: "related",
      providerGroupIds: [
        "provider-group-1",
        "provider-group-2",
        "hidden-group",
      ],
      complete: true,
    })
    mocks.listAccessibleByProviderIds.mockResolvedValue([
      { id: "group-2", name: "Shared group" },
    ])
    await expect(
      zaloAccountGroupReadService.related({ ...scope, uid: "20" }),
    ).resolves.toEqual({
      groups: [{ groupId: "group-2", name: "Shared group" }],
      complete: false,
    })
    expect(mocks.listAccessibleByProviderIds).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace-1",
      accountId: "account-1",
      providerGroupIds: ["provider-group-2", "hidden-group"],
    })
  })
})

describe("Zalo account group Inbox roster", () => {
  const anchor = {
    ...group,
    conversationId: "conversation-1",
    contactInboxId: "contact-inbox-1",
  }
  const input = { ...scope, conversationId: anchor.conversationId }

  it("exposes only current exact Inbox message pointers and removes retained originals", async () => {
    mocks.findGroup.mockResolvedValue(anchor)
    mocks.canAccessInbox.mockResolvedValue(true)
    mocks.readGroupAdministrationAndWait.mockResolvedValue({
      kind: "pinned",
      providerMessageIds: ["1", "2", "3"],
      complete: true,
    })
    const createdAt = new Date("2026-01-01T00:00:00Z")
    mocks.findGroupIdentity.mockImplementation(({ providerMessageId }) => ({
      messageId: `m${providerMessageId}`,
      messageCreatedAt: createdAt,
    }))
    const row = (providerMessageId: string, conversationId: string) => ({
      id: `m${providerMessageId}`,
      createdAt,
      conversationId,
      contactInboxId: anchor.contactInboxId,
      sourceId: `za:account-1:group:provider-group-1:${providerMessageId}`,
      text: "  Local\n preview  ",
    })
    mocks.findManyForTranslation.mockResolvedValue([
      row("1", anchor.conversationId),
      row("2", anchor.conversationId),
      row("3", "foreign-conversation"),
    ])
    mocks.hiddenIds.mockResolvedValue(new Set(["m2"]))

    await expect(
      zaloAccountGroupReadService.inboxPinnedMessages(input),
    ).resolves.toEqual({
      items: [
        {
          messageId: "m1",
          messageCreatedAt: createdAt.toISOString(),
          preview: "Local preview",
        },
      ],
      partial: true,
    })
    expect(mocks.findGroupIdentity).toHaveBeenCalledWith(
      expect.objectContaining({
        ...scope,
        inboxId: "inbox-1",
        threadId: "provider-group-1",
        threadType: "group",
        providerMessageId: "1",
      }),
    )
  })

  it("batches evidenced senders and excludes the same UID from another account", async () => {
    const createdAt = "2026-01-01T00:00:00.000Z"
    mocks.findGroup.mockResolvedValue(anchor)
    mocks.canAccessInbox.mockResolvedValue(true)
    mocks.hiddenIds.mockResolvedValue(new Set())
    const expectedIdentities = [
      { uid: "10", name: "Linh", avatarUrl: "https://cdn.zalo.me/v2" },
    ]
    mocks.groupIdentities.mockResolvedValue(expectedIdentities)
    const message = (id: string, accountId: string, senderId: string) => ({
      id,
      conversationId: anchor.conversationId,
      contactInboxId: anchor.contactInboxId,
      sourceId: `za:${accountId}:group:provider-group-1:${id}`,
      messageType: "incoming",
      contentAttributes: {
        zaloAccount: {
          group: {
            senderId,
            senderName: "Old name",
            threadId: "provider-group-1",
            providerMessageId: id,
            isSelf: false,
            threadType: "group",
            timestampMs: Date.parse(createdAt),
            msgType: "webchat",
          },
        },
      },
    })
    mocks.findMessage
      .mockResolvedValueOnce(message("1", "account-1", "10"))
      .mockResolvedValueOnce(message("2", "account-2", "11"))
    await expect(
      zaloAccountGroupReadService.senderIdentities({
        ...input,
        senders: [
          { uid: "10", messageId: "1", createdAt },
          { uid: "11", messageId: "2", createdAt },
        ],
      }),
    ).resolves.toEqual(expectedIdentities)
    expect(mocks.groupIdentities).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      inboxId: "inbox-1",
      uids: ["10"],
    })
  })

  it("reads a bounded page for a scoped Inbox reader with sending disabled", async () => {
    mocks.findGroup.mockResolvedValue(anchor)
    mocks.canAccessInbox.mockResolvedValue(true)
    const roster = {
      members: [{ uid: "1001", name: "Linh", role: "member" }],
      complete: false,
      visibility: "visible",
      nextCursor: "cursor-next",
    }
    mocks.readGroupAdministrationAndWait.mockResolvedValue({
      kind: "members",
      ...roster,
    })

    await expect(
      zaloAccountGroupReadService.inboxMembers({
        ...input,
        cursor: "cursor-start",
        memberScope: { chatScope: "assigned", userId: "agent-1", teamIds: [] },
      }),
    ).resolves.toEqual(roster)
    expect(mocks.canAccessInbox).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "group-1",
        restrictToAssignedUserId: "agent-1",
      }),
    )
    expect(
      mocks.readGroupAdministrationAndWait,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        groupRead: { kind: "members", cursor: "cursor-start", limit: 20 },
      }),
    )
  })

  it("does not dispatch a provider read for a conversation outside the group anchor", async () => {
    mocks.findGroup.mockResolvedValue(anchor)
    mocks.canAccessInbox.mockResolvedValue(true)

    await expect(
      zaloAccountGroupReadService.inboxMembers({
        ...input,
        conversationId: "other-conversation",
      }),
    ).rejects.toThrow()
    expect(mocks.readGroupAdministrationAndWait).not.toHaveBeenCalled()
  })

  it("does not dispatch a provider read for a member outside the Inbox assignment", async () => {
    mocks.findGroup.mockResolvedValue(anchor)
    mocks.canAccessInbox.mockResolvedValue(false)

    await expect(
      zaloAccountGroupReadService.inboxMembers({
        ...input,
        memberScope: {
          chatScope: "assigned",
          userId: "agent-2",
          teamIds: ["team-2"],
        },
      }),
    ).rejects.toThrow()
    expect(mocks.readGroupAdministrationAndWait).not.toHaveBeenCalled()
  })

  it("withholds the roster when provider access changes during the request", async () => {
    mocks.findGroup.mockResolvedValue(anchor)
    mocks.canAccessInbox.mockResolvedValue(true)
    mocks.readGroupAdministrationAndWait.mockImplementationOnce(() => {
      mocks.findGroup.mockResolvedValue({
        ...anchor,
        accessible: false,
        policyEpoch: anchor.policyEpoch + 1,
      })
      return {
        kind: "members",
        members: [{ uid: "1001", role: "member" }],
        complete: true,
        visibility: "visible",
      }
    })

    await expect(
      zaloAccountGroupReadService.inboxMembers(input),
    ).rejects.toThrow()
  })
})
