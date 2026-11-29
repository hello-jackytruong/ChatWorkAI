import {
  and,
  asc,
  db,
  eq,
  inArray,
  isNotNull,
  isNull,
  sql,
} from "@chatbotx.io/database/client"
import { createMessageRepository } from "@chatbotx.io/database/repositories"
import {
  contactInboxModel,
  contactModel,
  conversationModel,
} from "@chatbotx.io/database/schema"
import { validationException } from "../errors"

export type WorkspaceInboundRange = { from: Date; to: Date }

const maxInboxIdentities = 20_000

async function inboundContacts(
  workspaceId: string,
  range: WorkspaceInboundRange,
) {
  const repository = await createMessageRepository()
  const inboxIds = await repository.listInboundContactInboxIds({
    workspaceId,
    ...range,
    limit: maxInboxIdentities + 1,
  })
  if (inboxIds.length > maxInboxIdentities) {
    throw validationException(
      "from",
      "Too many inbound contacts. Choose a shorter date range.",
    )
  }
  if (!inboxIds.length) {
    return []
  }
  // Message shards store the inlet identity. Canonical contact IDs and
  // channels live in core Postgres and can change when contacts are merged.
  return await db
    .selectDistinct({
      id: contactInboxModel.contactId,
      channel: contactInboxModel.channel,
    })
    .from(contactInboxModel)
    .innerJoin(contactModel, eq(contactModel.id, contactInboxModel.contactId))
    .where(
      and(
        eq(contactModel.workspaceId, workspaceId),
        eq(contactModel.kind, "person"),
        inArray(contactInboxModel.id, inboxIds),
      ),
    )
}

export const workspaceConversationInsights = {
  async countContactProfiles(workspaceId: string) {
    return await db.$count(
      contactModel,
      and(
        eq(contactModel.workspaceId, workspaceId),
        eq(contactModel.kind, "person"),
      ),
    )
  },

  async inbound(workspaceId: string, range: WorkspaceInboundRange) {
    const rows = await inboundContacts(workspaceId, range)
    const totals = new Map<string, number>()
    for (const { channel } of rows) {
      totals.set(channel, (totals.get(channel) ?? 0) + 1)
    }
    return {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      total: new Set(rows.map((row) => row.id)).size,
      channels: [...totals]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([channel, count]) => ({ channel, count })),
    }
  },

  async waiting(
    workspaceId: string,
    limit: number,
    range?: WorkspaceInboundRange,
  ) {
    const requestedContacts =
      range && (await inboundContacts(workspaceId, range))
    const ids = requestedContacts && [
      ...new Set(requestedContacts.map((row) => row.id)),
    ]
    if (ids && !ids.length) {
      return { total: 0, conversations: [], truncated: false }
    }
    const rows = await db
      .select({
        id: conversationModel.id,
        contactId: contactModel.id,
        name: contactModel.fullName,
        since: conversationModel.awaitingHumanReplySince,
        total: sql<number>`COUNT(*) OVER ()`.mapWith(Number),
      })
      .from(conversationModel)
      .innerJoin(contactModel, eq(contactModel.id, conversationModel.contactId))
      .where(
        and(
          eq(conversationModel.workspaceId, workspaceId),
          eq(contactModel.workspaceId, workspaceId),
          eq(contactModel.kind, "person"),
          isNull(conversationModel.archivedAt),
          isNull(conversationModel.sourceId),
          isNotNull(conversationModel.awaitingHumanReplySince),
          ids && inArray(contactModel.id, ids),
        ),
      )
      .orderBy(
        asc(conversationModel.awaitingHumanReplySince),
        asc(conversationModel.id),
      )
      .limit(limit)
    const total = rows[0]?.total ?? 0
    return {
      total,
      conversations: rows.map(({ total: _, ...row }) => ({
        ...row,
        since: row.since?.toISOString() ?? null,
      })),
      truncated: total > limit,
    }
  },
}
