import {
  createMessageRepository,
  integrationZaloAccountGroupRepository,
  zaloAccountMessageRecallRepository,
} from "@chatbotx.io/database/repositories"
import type { IntegrationZaloAccountGroupModel } from "@chatbotx.io/database/types"
import {
  type ZaloAccountGroupAdministrationRead,
  type ZaloAccountGroupAdministrationResult,
  ZaloAccountPreDispatchError,
  zaloAccountGroupAdministrationReadSchema,
  zaloAccountGroupMessageContextSchema,
  zaloAccountGroupRosterQuerySchema,
  zaloAccountGroupRosterSchema,
} from "@chatbotx.io/sdk"
import { createId } from "@chatbotx.io/utils"
import type { ConversationMemberScope } from "../conversation/member-scope"
import { notFoundException } from "../errors"
import { parseZaloAccountSourceId } from "./message-projection"
import { hiddenZaloAccountMessageIds } from "./message-visibility"
import { zaloAccountProfileService } from "./profile.service"
import { zaloAccountService } from "./service"
import { zaloAccountCommandTransportService } from "./transport.service"

type GroupScope = { workspaceId: string; accountId: string; groupId: string }
type Account = NonNullable<
  Awaited<ReturnType<typeof zaloAccountService.findById>>
>
type Group = IntegrationZaloAccountGroupModel
type InboxScope = GroupScope & {
  conversationId: string
  memberScope?: ConversationMemberScope
}

const readsInProgress = new Map<
  string,
  Promise<ZaloAccountGroupAdministrationResult>
>()
const previewWhitespace = /\s+/g
const previewUrl = /https?:\/\/\S+/gi
const PIN_ID_LOOKUP_BATCH_SIZE = 4

async function resolveGroup(input: GroupScope) {
  const { workspaceId, accountId, groupId } = input
  const account = await zaloAccountService.findById({
    workspaceId,
    id: accountId,
  })
  const group =
    account &&
    (await integrationZaloAccountGroupRepository.find({
      workspaceId,
      accountId,
      id: groupId,
    }))
  if (!(account && group)) {
    throw notFoundException("Zalo Account group not found")
  }
  return { account, group }
}

async function resolveInboxGroup(input: InboxScope) {
  const { workspaceId, accountId, groupId, memberScope } = input
  const unavailable = () =>
    notFoundException("Zalo group conversation not found")
  if (memberScope?.chatScope === "none") {
    throw unavailable()
  }
  const { account, group } = await resolveGroup(input)
  if (
    !(group.accessible && group.contactInboxId) ||
    group.conversationId !== input.conversationId ||
    !(await integrationZaloAccountGroupRepository.canAccessInbox({
      workspaceId,
      accountId,
      id: groupId,
      ...(memberScope?.chatScope === "assigned" && {
        restrictToAssignedUserId: memberScope.userId,
        restrictToTeamIds: memberScope.teamIds,
      }),
    }))
  ) {
    throw unavailable()
  }
  return { account, group }
}

async function assertCurrentInboxGroup(
  input: InboxScope,
  account: Account,
  group: Group,
) {
  const current = await resolveInboxGroup(input)
  if (
    current.account.inboxId !== account.inboxId ||
    current.account.groupPolicyEpoch !== account.groupPolicyEpoch ||
    current.group.contactInboxId !== group.contactInboxId ||
    current.group.policyEpoch !== group.policyEpoch ||
    current.group.providerGroupId !== group.providerGroupId
  ) {
    throw notFoundException("Zalo group conversation not found")
  }
}

async function readProviderGroup(
  account: Account,
  group: Group,
  groupRead: ZaloAccountGroupAdministrationRead,
) {
  const key = JSON.stringify([
    account.workspaceId,
    account.id,
    group.id,
    account.groupPolicyEpoch,
    group.policyEpoch,
    group.providerVersion,
    group.nativeMetadataAt,
    groupRead,
  ])
  const inProgress = readsInProgress.get(key)
  if (inProgress) {
    return await inProgress
  }
  const pending =
    zaloAccountCommandTransportService.readGroupAdministrationAndWait({
      workspaceId: account.workspaceId,
      accountId: account.id,
      inboxId: account.inboxId,
      commandId: createId(),
      ttlMs: 10_000,
      waitTimeoutMs: 5000,
      groupId: group.providerGroupId,
      accountPolicyEpoch: account.groupPolicyEpoch,
      groupPolicyEpoch: group.policyEpoch,
      groupRead,
    })
  readsInProgress.set(key, pending)
  try {
    return await pending
  } finally {
    readsInProgress.delete(key)
  }
}

function storedOverview(group: Group) {
  const details = group.accessible ? group.nativeDetails : null
  return {
    groupId: group.id,
    name: group.name,
    accessible: group.accessible,
    role: "unknown" as const,
    memberCount: group.memberCount,
    ...(details?.type ? { type: details.type } : {}),
    ...(details?.description === undefined
      ? {}
      : { description: details.description }),
  }
}

export const zaloAccountGroupReadService = {
  async admit(input: {
    workspaceId: string
    accountId: string
    inboxId: string
    providerGroupId: string
    accountPolicyEpoch: number
    groupPolicyEpoch: number
  }): Promise<void> {
    const { workspaceId, accountId, providerGroupId } = input
    const account = await zaloAccountService.findById({
      workspaceId,
      id: accountId,
    })
    if (
      account?.inboxId !== input.inboxId ||
      account.groupPolicyEpoch !== input.accountPolicyEpoch
    ) {
      throw new ZaloAccountPreDispatchError(
        "This Zalo group read is no longer authorized",
      )
    }
    const group = await integrationZaloAccountGroupRepository.findByProviderId({
      workspaceId,
      accountId,
      providerGroupId,
    })
    if (!group?.accessible || group.policyEpoch !== input.groupPolicyEpoch) {
      throw new ZaloAccountPreDispatchError(
        "This Zalo group read is no longer authorized",
      )
    }
  },

  async overview(input: GroupScope) {
    const { account, group } = await resolveGroup(input)
    if (!group.accessible) {
      return storedOverview(group)
    }
    const requestedAt = new Date()
    const result = await readProviderGroup(account, group, {
      kind: "overview",
    }).catch(() => null)
    if (result?.kind !== "overview") {
      return storedOverview((await resolveGroup(input)).group)
    }
    const { overview } = result
    if (overview.accessible && overview.observedAt) {
      const stored =
        await integrationZaloAccountGroupRepository.storeNativeOverview({
          workspaceId: input.workspaceId,
          accountId: input.accountId,
          id: group.id,
          policyEpoch: group.policyEpoch,
          requestedAt,
          overview: { ...overview, observedAt: overview.observedAt },
        })
      if (!stored) {
        const { group: current } = await resolveGroup(input)
        if (
          !current.accessible ||
          current.nativeDetails?.observedAt !== overview.observedAt
        ) {
          return storedOverview(current)
        }
      }
    }
    return { ...overview, groupId: group.id }
  },

  async members(input: GroupScope & { cursor?: string; limit?: number }) {
    const query = zaloAccountGroupRosterQuerySchema.parse({
      cursor: input.cursor,
      limit: input.limit,
    })
    const { account, group } = await resolveGroup(input)
    if (!group.accessible) {
      throw notFoundException("Accessible Zalo Account group not found")
    }
    const result = await readProviderGroup(account, group, {
      kind: "members",
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit ?? 20,
    })
    if (result.kind !== "members") {
      throw new Error("Zalo Account group roster unavailable")
    }
    return result
  },

  async senderIdentities(
    input: InboxScope & {
      senders: { uid: string; messageId: string; createdAt: string }[]
    },
  ) {
    const { account, group } = await resolveInboxGroup(input)
    const repository = await createMessageRepository()
    const verified = await Promise.all(
      input.senders.map(async ({ uid, messageId, createdAt }) => {
        if (uid === account.zaloUid || uid === "0") {
          return
        }
        const row = await repository.findById({
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          id: messageId,
          createdAt: new Date(createdAt),
        })
        const source = parseZaloAccountSourceId(row?.sourceId)
        const attributes = row?.contentAttributes?.zaloAccount as
          | { group?: unknown }
          | undefined
        const sender = zaloAccountGroupMessageContextSchema.safeParse(
          attributes?.group,
        )
        if (
          !row ||
          row.deletedAt ||
          row.messageType !== "incoming" ||
          row.contactInboxId !== group.contactInboxId ||
          source?.accountId !== account.id ||
          source.threadType !== "group" ||
          source.threadId !== group.providerGroupId ||
          !sender.success ||
          sender.data.isSelf ||
          sender.data.threadId !== group.providerGroupId ||
          sender.data.senderId !== uid
        ) {
          return
        }
        return { uid, senderName: sender.data.senderName, row }
      }),
    )
    const matches = verified.filter((identity) => identity !== undefined)
    const hidden = matches.length
      ? await hiddenZaloAccountMessageIds(
          input.workspaceId,
          matches.map(({ row }) => row),
        )
      : new Set<string>()
    const available = matches.filter(({ row }) => !hidden.has(row.id))
    const profiles = await zaloAccountProfileService.groupIdentities({
      workspaceId: input.workspaceId,
      accountId: account.id,
      groupId: group.id,
      inboxId: account.inboxId,
      uids: available.map(({ uid }) => uid),
    })
    await assertCurrentInboxGroup(input, account, group)
    const hiddenAfterRefresh = available.length
      ? await hiddenZaloAccountMessageIds(
          input.workspaceId,
          available.map(({ row }) => row),
        )
      : new Set<string>()
    const byUid = new Map(profiles.map((profile) => [profile.uid, profile]))
    return available
      .filter(({ row }) => !hiddenAfterRefresh.has(row.id))
      .map(({ uid, senderName }) => {
        const profile = byUid.get(uid)
        return {
          uid,
          name: profile?.name || senderName || undefined,
          avatarUrl: profile?.avatarUrl,
        }
      })
  },

  async inboxMembers(input: InboxScope & { cursor?: string; limit?: number }) {
    const { cursor, limit } = zaloAccountGroupRosterQuerySchema.parse({
      cursor: input.cursor,
      limit: input.limit,
    })
    const { account, group } = await resolveInboxGroup(input)
    const result = await readProviderGroup(account, group, {
      kind: "members",
      ...(cursor ? { cursor } : {}),
      limit: limit ?? 20,
    })
    if (result.kind !== "members") {
      throw new Error("Zalo Account group roster unavailable")
    }
    await assertCurrentInboxGroup(input, account, group)
    const { visibility } = result
    if (visibility !== "visible") {
      return { members: [], complete: false, visibility }
    }
    const profiles = await zaloAccountProfileService.groupIdentities({
      workspaceId: input.workspaceId,
      accountId: account.id,
      groupId: group.id,
      inboxId: account.inboxId,
      uids: result.members
        .filter(
          (member) => !(member.isSelf || (member.name && member.avatarUrl)),
        )
        .map(({ uid }) => uid),
    })
    if (profiles.length) {
      await assertCurrentInboxGroup(input, account, group)
    }
    const byUid = new Map(profiles.map((profile) => [profile.uid, profile]))
    return zaloAccountGroupRosterSchema.parse({
      members: result.members.map((member) => {
        const profile = byUid.get(member.uid)
        return {
          ...member,
          name: member.name ?? profile?.name,
          avatarUrl: member.avatarUrl ?? profile?.avatarUrl,
        }
      }),
      complete: result.complete,
      visibility,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    })
  },

  async inboxPinnedMessages(input: InboxScope) {
    const { account, group } = await resolveInboxGroup(input)
    const result = await readProviderGroup(account, group, { kind: "pinned" })
    if (result.kind !== "pinned") {
      throw new Error("Zalo Account pinned messages unavailable")
    }
    const providerMessageIds = [...new Set(result.providerMessageIds)]
    const refs: Array<{
      id: string
      createdAt: Date
      providerMessageId: string
    }> = []
    for (
      let offset = 0;
      offset < providerMessageIds.length;
      offset += PIN_ID_LOOKUP_BATCH_SIZE
    ) {
      const batch = providerMessageIds.slice(
        offset,
        offset + PIN_ID_LOOKUP_BATCH_SIZE,
      )
      const identities = await Promise.all(
        batch.map(async (providerMessageId) => {
          const identity =
            await zaloAccountMessageRecallRepository.findGroupIdentity({
              workspaceId: input.workspaceId,
              accountId: input.accountId,
              inboxId: account.inboxId,
              groupId: group.id,
              threadType: "group",
              threadId: group.providerGroupId,
              providerMessageId,
            })
          return identity && !(identity.discardedAt || identity.undoneAt)
            ? {
                id: identity.messageId,
                createdAt: identity.messageCreatedAt,
                providerMessageId,
              }
            : null
        }),
      )
      refs.push(...identities.filter((identity) => identity !== null))
    }
    const repository = await createMessageRepository()
    const rows = await repository.findManyForTranslation(
      input.workspaceId,
      refs,
    )
    const messages = refs.flatMap((ref) => {
      const row = rows.find((item) => item.id === ref.id)
      const source = parseZaloAccountSourceId(row?.sourceId)
      return row &&
        !row.deletedAt &&
        row.createdAt.getTime() === ref.createdAt.getTime() &&
        row.conversationId === input.conversationId &&
        row.contactInboxId === group.contactInboxId &&
        source?.accountId === input.accountId &&
        source.threadType === "group" &&
        source.threadId === group.providerGroupId &&
        source.providerMessageId === ref.providerMessageId
        ? [row]
        : []
    })
    const hidden = await hiddenZaloAccountMessageIds(
      input.workspaceId,
      messages,
    )
    await assertCurrentInboxGroup(input, account, group)
    const items = messages
      .filter(({ id }) => !hidden.has(id))
      .map((message) => ({
        messageId: message.id,
        messageCreatedAt: message.createdAt.toISOString(),
        preview:
          message.text
            ?.replace(previewUrl, " ")
            .replace(previewWhitespace, " ")
            .trim()
            .slice(0, 200) || null,
      }))
    return {
      items,
      partial: !result.complete || items.length !== providerMessageIds.length,
    }
  },

  async related(input: GroupScope & { uid: string }) {
    const groupRead = zaloAccountGroupAdministrationReadSchema.parse({
      kind: "related",
      uid: input.uid,
    })
    const { account, group } = await resolveGroup(input)
    if (!group.accessible) {
      throw notFoundException("Accessible Zalo Account group not found")
    }
    const result = await readProviderGroup(account, group, groupRead).catch(
      () => null,
    )
    if (result?.kind !== "related") {
      return { groups: [], complete: false }
    }
    const providerGroupIds = [...new Set(result.providerGroupIds)].filter(
      (id) => id !== group.providerGroupId,
    )
    const groups =
      await integrationZaloAccountGroupRepository.listAccessibleByProviderIds({
        workspaceId: input.workspaceId,
        accountId: input.accountId,
        providerGroupIds,
      })
    return {
      groups: groups.map(({ id, name }) => ({ groupId: id, name })),
      complete: result.complete && groups.length === providerGroupIds.length,
    }
  },
}
