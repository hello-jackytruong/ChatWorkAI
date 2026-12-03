import { Prisma } from '@prisma/client';
import type { ChannelEvent } from './channel.js';
import type { MediaReceipt } from './delivery-media.js';
import type { Db } from './store.js';

type MediaDelivery = {
  id: string;
  org_id: string;
  thread_id: string;
  account_id: string;
  action_type: string;
};
type MediaMetadata = {
  sender: { kind: string; name?: string };
  chatbot: { runId: string; botId: string; approvedBy: string | null };
};

function echoQuery(org: string, conversation: string, event: ChannelEvent, lock = false) {
  const contentType = event.contentType;
  if (event.kind !== 'zalo_personal' || !event.self || (contentType !== 'file' && contentType !== 'image'))
    return null;
  const sent = new Date(event.sentAt);
  const exact = Prisma.sql`EXISTS(SELECT 1 FROM jsonb_array_elements(d.media_receipt->'items') item
    WHERE item->>'remoteId'=${event.remoteId})`;
  return Prisma.sql`SELECT d.id,d.action_type,d.attempt_id,d.run_id,d.bot_id,d.approved_by,d.media_receipt,b.name,
    ${exact} AS exact
    FROM chatbot_deliveries d JOIN chatbot_threads t ON t.id=d.chat_thread_id AND t.org_id=d.org_id
    JOIN conversations c ON c.id=d.thread_id AND c.org_id=d.org_id AND c.zalo_account_id=d.account_id
    JOIN zalo_accounts a ON a.id=c.zalo_account_id AND a.org_id=c.org_id
    LEFT JOIN chatbot_bots b ON b.id=d.bot_id AND b.org_id=d.org_id
    WHERE d.org_id=${org} AND d.account_id=${event.accountId} AND d.thread_id=${conversation}
      AND t.account_id=a.id AND (c."threadType"='group')=${event.group}
      AND ((t.conversation_id=c.id AND t.external_id=${event.threadId} AND t.redirect_id IS NULL AND c.external_thread_id=${event.threadId})
        OR (${exact} AND t.redirect_id IS NOT NULL AND EXISTS(SELECT 1 FROM chatbot_threads canonical
          WHERE canonical.id=t.redirect_id AND canonical.org_id=d.org_id AND canonical.account_id=d.account_id
            AND canonical.conversation_id=c.id AND canonical.redirect_id IS NULL
            AND (canonical.external_id=${event.threadId} OR EXISTS(SELECT 1 FROM chatbot_conversation_aliases ca
              WHERE ca.org_id=d.org_id AND ca.account_id=d.account_id AND ca.conversation_id=c.id AND ca.external_id=${event.threadId})))))
      AND (a.zalo_uid IS NULL OR a.zalo_uid=${event.senderId})
      AND d.action_type=${contentType === 'image' ? 'image_album' : 'file'} AND d.attempt_id IS NOT NULL
      AND (${exact} OR (d.status IN ('dispatching','unknown') AND d.call_started_at IS NOT NULL
        AND ${sent} BETWEEN d.call_started_at-interval '5 seconds' AND d.call_started_at+interval '3 minutes'
        AND (CASE WHEN jsonb_array_length(d.media_payload)>1 THEN
          ${!!event.albumKey} AND ${event.albumTotal ?? -1}=jsonb_array_length(d.media_payload)
          ELSE ${!event.albumKey} END))) ORDER BY exact DESC,d.created_at DESC LIMIT 1
    ${lock ? Prisma.sql`FOR UPDATE OF d` : Prisma.empty}`;
}

type MediaEcho = {
  id: string;
  action_type: string;
  attempt_id: string;
  run_id: string;
  bot_id: string;
  approved_by: string | null;
  name: string | null;
  media_receipt: MediaReceipt | null;
  exact: boolean;
};

export async function couldBeMediaEcho(db: Db, org: string, conversation: string, event: ChannelEvent) {
  const query = echoQuery(org, conversation, event);
  return !!query && !!(await db.$queryRaw<MediaEcho[]>(query))[0];
}

export async function observeMediaEcho(
  db: Db, org: string, conversation: string, messageId: string, event: ChannelEvent,
) {
  const query = echoQuery(org, conversation, event, true);
  if (!query) return false;
  const [match] = await db.$queryRaw<MediaEcho[]>(query);
  if (!match) return false;
  if (!match.exact || !match.media_receipt) {
    await db.$executeRaw`UPDATE messages SET sent_via='pending',
      metadata=coalesce(metadata,'{}'::jsonb)||${JSON.stringify({ chatbotPending: match.attempt_id })}::jsonb
      WHERE id=${messageId} AND conversation_id=${conversation} AND sent_via='user_native'`;
    return true;
  }
  const receipt = match.media_receipt;
  const items = receipt.items.filter(item => item.remoteId === event.remoteId);
  await linkKnownMediaMessages(
    db, { id: match.id, org_id: org, thread_id: conversation, account_id: event.accountId, action_type: match.action_type },
    { ...receipt, items }, {
      sender: { kind: 'bot_ai', name: match.name ?? undefined },
      chatbot: { runId: match.run_id, botId: match.bot_id, approvedBy: match.approved_by },
    },
  );
  if (items[0]?.messageId) {
    await db.$executeRaw`UPDATE chatbot_deliveries SET media_receipt=${JSON.stringify(receipt)}::jsonb
      WHERE org_id=${org} AND id=${match.id} AND attempt_id=${match.attempt_id}`;
  }
  return true;
}

/** Attach proven remote IDs to receiver echoes. Album ordering comes from the listener. */
export async function linkKnownMediaMessages(
  db: Db, delivery: MediaDelivery, receipt: MediaReceipt, metadata: MediaMetadata,
) {
  const contentType = delivery.action_type === 'file' ? 'file' : 'image';
  const linkedMetadata = { ...metadata, chatbot: { ...metadata.chatbot, deliveryId: delivery.id } };
  const ids: string[] = [];
  for (const item of receipt.items) {
    const [row] = await db.$queryRaw<{ id: string }[]>`UPDATE messages m SET sent_via='automation',
      metadata=(coalesce(m.metadata,'{}'::jsonb)-'chatbotPending')||${JSON.stringify(linkedMetadata)}::jsonb,
      replied_by_user_id=${metadata.chatbot.approvedBy}
      FROM conversations c, zalo_accounts a WHERE m.conversation_id=c.id AND c.zalo_account_id=a.id
        AND c.org_id=${delivery.org_id} AND a.org_id=c.org_id AND a.id=${delivery.account_id}
        AND c.id=${delivery.thread_id} AND m.zalo_msg_id=${item.remoteId} AND m.sender_type='self'
        AND m.content_type=${contentType} AND NOT m.is_deleted
        AND (a.zalo_uid IS NULL OR m.sender_uid=a.zalo_uid)
        AND (m.sent_via IN ('user_native','pending','unattributed_self')
          OR (m.sent_via='automation' AND m.metadata->'chatbot'->>'deliveryId'=${delivery.id}))
        RETURNING m.id`;
    if (row) {
      item.messageId = row.id;
      ids.push(row.id);
    }
  }
  if (ids.length) {
    await db.$executeRaw`UPDATE conversations c SET last_message_at=greatest(c.last_message_at,(
        SELECT max(m.sent_at) FROM messages m WHERE m.conversation_id=c.id AND m.id=ANY(${ids}::text[])
      )),is_replied=true WHERE c.id=${delivery.thread_id} AND c.org_id=${delivery.org_id} AND c.zalo_account_id=${delivery.account_id}`;
  }
  return ids;
}

export async function excludeClaimedMediaIds(db: Db, d: MediaDelivery, receipt: MediaReceipt) {
  for (const [index, item] of [...receipt.items.entries()].reverse()) {
    const [other] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM chatbot_deliveries
      WHERE org_id=${d.org_id} AND account_id=${d.account_id} AND thread_id=${d.thread_id} AND id<>${d.id}
        AND (remote_id=${item.remoteId} OR EXISTS(SELECT 1 FROM jsonb_array_elements(media_receipt->'items') r
          WHERE r->>'remoteId'=${item.remoteId})) LIMIT 1`;
    if (other) receipt.items.splice(index, 1);
  }
}
