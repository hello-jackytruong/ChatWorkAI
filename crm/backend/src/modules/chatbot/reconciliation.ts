import { Prisma } from '@prisma/client';
import { settleSelfEchoes } from './self-echo.js';
import { BotError } from './policy.js';
import { type Db, readThread, stale } from './store.js';

function eligibleReceipts(org: string, conversation: string, delivery: string) {
  return Prisma.sql`FROM messages m JOIN chatbot_deliveries d ON d.org_id=${org} AND d.id=${delivery} AND d.thread_id=m.conversation_id
    WHERE m.conversation_id=${conversation} AND m.sender_type='self' AND NOT m.is_deleted
      AND m.content=d.text AND m.zalo_msg_id IS NOT NULL AND m.zalo_msg_id<>'' AND m.sent_at>=d.created_at-interval '5 seconds'
      AND NOT EXISTS(SELECT 1 FROM chatbot_deliveries other WHERE other.org_id=d.org_id AND other.message_id=m.id)`;
}

export function matchingReceipts(db: Db, org: string, conversation: string, delivery: string) {
  return db.$queryRaw<
    { id: string; remote: string; sentAt: Date }[]
  >`SELECT m.id,m.zalo_msg_id AS remote,m.sent_at AS "sentAt"
    ${eligibleReceipts(org, conversation, delivery)} ORDER BY m.sent_at DESC,m.id LIMIT 12`;
}

/** A human resolution records evidence; neither outcome calls the channel again. */
export async function reconcileDelivery(
  db: Db,
  org: string,
  conversation: string,
  id: string,
  user: string,
  outcome: 'confirmed' | 'not_sent',
  messageId: string | null,
  note: string,
) {
  await readThread(db, org, conversation, true);
  const [d] = await db.$queryRaw<
    { text: string; updated_at: Date; bot_id: string; run_id: string; approved_by: string | null }[]
  >`SELECT text,updated_at,bot_id,run_id,approved_by
    FROM chatbot_deliveries WHERE org_id=${org} AND thread_id=${conversation} AND id=${id}
      AND (status='unknown' OR (status='dispatching' AND updated_at<now()-interval '3 minutes')) FOR UPDATE`;
  if (!d) stale();
  let remote: string | null = null;
  if (outcome === 'confirmed') {
    const [m] = await db.$queryRaw<{ remote: string }[]>`SELECT m.zalo_msg_id AS remote
      ${eligibleReceipts(org, conversation, id)} AND m.id=${messageId} FOR UPDATE OF m`;
    if (!m) throw new BotError('Chọn tin nhắn đã gửi khớp nội dung, thời điểm và cuộc trò chuyện.', 409);
    remote = m.remote;
    await db.$executeRaw`UPDATE messages SET sent_via='automation',metadata=coalesce(metadata,'{}'::jsonb) ||
      ${JSON.stringify({ sender: { kind: 'bot_ai' }, chatbot: { botId: d.bot_id, runId: d.run_id, approvedBy: d.approved_by } })}::jsonb WHERE id=${messageId} AND conversation_id=${conversation}`;
  }
  const status = outcome === 'confirmed' ? 'accepted' : 'failed';
  await db.$executeRaw`UPDATE chatbot_deliveries SET status=${status},reason='operator_reconciled',remote_id=${remote},
      message_id=${outcome === 'confirmed' ? messageId : null},reconciled_by=${user},reconciled_at=now(),reconciliation_note=${note},updated_at=now()
      WHERE org_id=${org} AND id=${id}`;
  await settleSelfEchoes(db, org, conversation);
  return { status };
}
