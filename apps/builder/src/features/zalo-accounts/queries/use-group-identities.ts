"use client"

import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import { listZaloGroupSenderIdentitiesAction } from "../actions/group-inbox.action"
import type {
  ZaloGroupIdentity,
  ZaloGroupSenderRef,
} from "../schema/group-members"

type GroupScope = { accountId: string; groupId: string; conversationId: string }
type IdentityCache = Record<
  string,
  { identity: ZaloGroupIdentity; expiresAt: number }
>
const TTL_MS = 5 * 60_000
const BATCH_SIZE = 20
const MAX_IDENTITIES = 500
const identityKey = (workspaceId: string, group?: GroupScope) =>
  [
    "zalo-group-identities",
    workspaceId,
    group?.accountId,
    group?.groupId,
    group?.conversationId,
  ] as const

export function rememberZaloGroupIdentities(
  client: QueryClient,
  workspaceId: string,
  group: GroupScope,
  identities: ZaloGroupIdentity[],
) {
  if (identities.length === 0) {
    return
  }
  const expiresAt = Date.now() + TTL_MS
  client.setQueryData<IdentityCache>(
    identityKey(workspaceId, group),
    (current) => {
      const entries = new Map(Object.entries(current ?? {}))
      for (const identity of identities) {
        entries.delete(identity.uid)
        entries.set(identity.uid, { identity, expiresAt })
      }
      return Object.fromEntries([...entries].slice(-MAX_IDENTITIES))
    },
  )
}

export function useKnownZaloGroupIdentities(
  workspaceId: string,
  group?: GroupScope,
) {
  return useQuery<IdentityCache>({
    queryKey: identityKey(workspaceId, group),
    enabled: false,
  }).data
}

export function useZaloGroupIdentities(
  workspaceId: string,
  group: GroupScope | undefined,
  senders: ZaloGroupSenderRef[],
) {
  const client = useQueryClient()
  const cacheKey = identityKey(workspaceId, group)
  const records = useKnownZaloGroupIdentities(workspaceId, group)
  const distinct = [
    ...new Map(senders.map((sender) => [sender.uid, sender])).values(),
  ]
    .sort((left, right) => left.uid.localeCompare(right.uid))
    .slice(0, BATCH_SIZE * 3)
  useQuery({
    queryKey: [...cacheKey, "request", distinct.map(({ uid }) => uid)],
    enabled: !!group && distinct.length > 0,
    staleTime: TTL_MS,
    refetchInterval: TTL_MS,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!group) {
        return null
      }
      const cache = client.getQueryData<IdentityCache>(cacheKey)
      const missing = distinct.filter(
        ({ uid }) => (cache?.[uid]?.expiresAt ?? 0) <= Date.now(),
      )
      for (let offset = 0; offset < missing.length; offset += BATCH_SIZE) {
        const refs = missing.slice(offset, offset + BATCH_SIZE)
        const result = await listZaloGroupSenderIdentitiesAction(
          workspaceId,
          group.accountId,
          {
            conversationId: group.conversationId,
            groupId: group.groupId,
            senders: refs,
          },
        )
        signal.throwIfAborted()
        if (!result?.data) {
          throw new Error("Zalo Account sender identities unavailable")
        }
        const identities = new Map(
          result.data.map((identity) => [identity.uid, identity]),
        )
        rememberZaloGroupIdentities(
          client,
          workspaceId,
          group,
          refs.map(({ uid }) => identities.get(uid) ?? { uid }),
        )
      }
      return null
    },
  })
  return new Map(
    Object.values(records ?? {}).map(({ identity }) => [
      identity.uid,
      identity,
    ]),
  )
}
