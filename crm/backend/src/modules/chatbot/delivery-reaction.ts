import type { Delivery } from './delivery.js';
import type { Db } from './store.js';
import {
  reactionDisplay,
  canAddressReaction,
  mapReaction,
  reactionDestination,
} from '../chat/reaction-target.js';
import { markExpected } from '../chat/reaction-echo-cache.js';
import { withSendPolicy } from '../../shared/zalo-send-policy.js';
import { randomUUID } from 'node:crypto';

export type ReactionTarget = {
  msgId: string;
  cliMsgId: string;
  kind: 'heart' | 'like';
  messageId: string;
  reactorUid: string;
  reactorName: string | null;
  avatar: string | null;
};

type ReactionScope = {
  org: string;
  accountId: string;
  conversationId: string;
  threadId: string;
  triggerIds: string[];
};

export async function eligibleReactionTargets(db: Db, scope: ReactionScope) {
  const targets = await db.$queryRaw<Array<Omit<ReactionTarget, 'kind'> & { text: string | null }>>`
    SELECT m.id AS "messageId",m.content AS text,m.zalo_msg_id AS "msgId",
      coalesce(m.zalo_cli_msg_id,m.zalo_msg_id) AS "cliMsgId",a.zalo_uid AS "reactorUid",a.display_name AS "reactorName",a.avatar_url AS avatar
    FROM messages m JOIN conversations c ON c.id=m.conversation_id AND c.org_id=${scope.org} AND c.zalo_account_id=${scope.accountId}
      JOIN zalo_accounts a ON a.id=c.zalo_account_id AND a.org_id=c.org_id AND a.archived_at IS NULL AND a.privacy_mode='sub'
      JOIN chatbot_threads t ON t.org_id=c.org_id AND t.id=${scope.threadId} AND t.conversation_id=c.id AND t.account_id=a.id AND t.redirect_id IS NULL
      JOIN chatbot_ingress i ON i.org_id=t.org_id AND i.thread_id=t.id AND i.message_id=m.id
    WHERE m.id=ANY(${scope.triggerIds}::text[]) AND c.id=${scope.conversationId} AND c.deleted_at IS NULL AND NOT c.is_virtual
      AND m.sender_type='contact' AND NOT m.is_deleted AND a.zalo_uid IS NOT NULL
      AND (c."threadType"<>'group' OR (m.sender_uid=i.metadata->>'senderId' AND NOT EXISTS (
        SELECT 1 FROM chatbot_ingress other WHERE other.org_id=i.org_id AND other.thread_id=i.thread_id
          AND other.message_id=ANY(${scope.triggerIds}::text[]) AND other.metadata->>'senderId' IS DISTINCT FROM m.sender_uid)))
    ORDER BY i.seq`;
  return targets.filter((t) => t.reactorUid && canAddressReaction(t.msgId, t.cliMsgId));
}

export async function resolveReactionTarget(db: Db, d: Delivery): Promise<ReactionTarget | undefined> {
  if (!d.target_message_id || !d.reaction_kind) return;
  const targets = await eligibleReactionTargets(db, {
    org: d.org_id,
    accountId: d.account_id,
    conversationId: d.thread_id,
    threadId: d.chat_thread_id,
    triggerIds: d.trigger_ids,
  });
  const target = targets.find((t) => t.messageId === d.target_message_id);
  if (target) return { ...target, kind: d.reaction_kind };
}

export async function sendReaction(
  session: object,
  target: ReactionTarget,
  external: string,
  group: boolean,
) {
  const dest = reactionDestination(target.msgId, target.cliMsgId, external, group ? 1 : 0);
  const api = session as {
    addReaction(icon: string, destination: typeof dest): Promise<{ msgIds?: unknown }>;
  };
  markExpected(target.msgId, reactionDisplay(target.kind), target.reactorUid);
  const response = await withSendPolicy(true, () => api.addReaction(mapReaction(target.kind), dest));
  // A successful reaction has its own SDK result. It never creates a message.
  return (
    Array.isArray(response?.msgIds) &&
    response.msgIds.every((id) => typeof id === 'number' && Number.isFinite(id))
  );
}

/** Use the Zalo nick's UID so an eventual native echo upserts the same row after a restart. */
export async function projectReaction(
  db: Db,
  target: Pick<ReactionTarget, 'messageId' | 'reactorUid' | 'reactorName' | 'kind'>,
) {
  const emoji = reactionDisplay(target.kind);
  await db.$executeRaw`INSERT INTO message_reactions(id,message_id,reactor_id,reactor_source,reactor_name,emoji)
    VALUES(${randomUUID()},${target.messageId},${target.reactorUid},'zalo',${target.reactorName},${emoji})
    ON CONFLICT(message_id,reactor_id,emoji) DO UPDATE SET reactor_name=coalesce(excluded.reactor_name,message_reactions.reactor_name)`;
  const [row] = await db.$queryRaw<
    { totalCount: number }[]
  >`SELECT count(*)::int AS "totalCount" FROM message_reactions
    WHERE message_id=${target.messageId} AND emoji=${emoji}`;
  return {
    userId: target.reactorUid,
    userName: target.reactorName,
    reaction: emoji,
    action: 'add',
    totalCount: row.totalCount,
  };
}
