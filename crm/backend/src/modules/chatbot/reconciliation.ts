import { cancelTail } from './reply-queue.js';
import { projectReaction } from './delivery-reaction.js';
import { Prisma } from '@prisma/client';
import { settleSelfEchoes } from './self-echo.js';
import { BotError } from './policy.js';
import { type Db, readThread, loadBot, sendsOn, stale } from './store.js';
import { isMediaAction, type MediaReceipt } from './delivery-media.js';
import { excludeClaimedMediaIds, linkKnownMediaMessages } from './media-echo.js';
import { mediaBlocked, mediaCanDispatch, readMediaBlocks } from './media-dedup.js';
import { resolvePublishedMedia } from './catalog/media.js';
import type { ReplyMedia } from './reply-behavior.js';

function eligibleReceipts(org: string, conversation: string, delivery: string) {
  return Prisma.sql`FROM messages m JOIN chatbot_deliveries d ON d.org_id=${org} AND d.id=${delivery} AND d.thread_id=m.conversation_id AND d.action_type='text'
    WHERE m.conversation_id=${conversation} AND m.sender_type='self' AND NOT m.is_deleted
      AND m.content=d.text AND m.zalo_msg_id IS NOT NULL AND m.zalo_msg_id<>'' AND m.sent_at>=coalesce(d.attempt_started_at,d.created_at)-interval '5 seconds'
      AND NOT EXISTS(SELECT 1 FROM chatbot_deliveries other WHERE other.org_id=d.org_id AND other.message_id=m.id)`;
}

type MediaCandidate = {
  id: string;
  remote: string;
  sentAt: Date;
  contentType: string;
  albumKey: string | null;
  albumIndex: number | null;
  albumTotal: number | null;
};

function eligibleMediaReceipts(org: string, conversation: string, delivery: string) {
  return Prisma.sql`FROM messages m JOIN chatbot_deliveries d ON d.org_id=${org} AND d.id=${delivery} AND d.thread_id=m.conversation_id
    JOIN conversations c ON c.id=d.thread_id AND c.org_id=d.org_id AND c.zalo_account_id=d.account_id
    JOIN zalo_accounts a ON a.id=d.account_id AND a.org_id=d.org_id
    JOIN chatbot_threads t ON t.id=d.chat_thread_id AND t.org_id=d.org_id
      AND t.conversation_id=c.id AND t.account_id=a.id AND t.external_id=c.external_thread_id AND t.redirect_id IS NULL
    WHERE c.id=${conversation} AND d.call_started_at IS NOT NULL AND m.sender_type='self' AND NOT m.is_deleted
      AND (a.zalo_uid IS NULL OR a.zalo_uid=m.sender_uid)
      AND m.content_type=CASE d.action_type WHEN 'image_album' THEN 'image' WHEN 'file' THEN 'file' END
      AND m.zalo_msg_id IS NOT NULL AND m.zalo_msg_id<>''
      AND m.sent_at BETWEEN d.call_started_at-interval '5 seconds' AND d.call_started_at+interval '3 minutes'
      AND (m.sent_via IN ('pending','unattributed_self') OR
        (m.sent_via='user_native' AND NOT coalesce(m.metadata?'chatbotManualObserved',false)) OR
        (m.sent_via='automation' AND m.metadata->'chatbot'->>'deliveryId'=d.id))
      AND (m.metadata->>'chatbotPending' IS NULL OR m.metadata->>'chatbotPending'=d.attempt_id)
      AND (CASE WHEN jsonb_array_length(d.media_payload)>1 THEN
        m.album_key IS NOT NULL AND m.album_total=jsonb_array_length(d.media_payload)
        ELSE m.album_key IS NULL END)`;
}

const mediaColumns = Prisma.sql`m.id,m.zalo_msg_id AS remote,m.sent_at AS "sentAt",m.content_type AS "contentType",
  m.album_key AS "albumKey",m.album_index AS "albumIndex",m.album_total AS "albumTotal"`;

export function matchingReceipts(db: Db, org: string, conversation: string, delivery: string, actionType = 'text') {
  if (isMediaAction(actionType))
    return db.$queryRaw<MediaCandidate[]>`SELECT ${mediaColumns}
      ${eligibleMediaReceipts(org, conversation, delivery)} ORDER BY m.sent_at DESC,m.id LIMIT 20`;
  return db.$queryRaw<
    { id: string; remote: string; sentAt: Date }[]
  >`SELECT m.id,m.zalo_msg_id AS remote,m.sent_at AS "sentAt"
    ${eligibleReceipts(org, conversation, delivery)} ORDER BY m.sent_at DESC,m.id LIMIT 12`;
}

type MediaResolution = {
  attemptId: string;
  messageIds: string[];
  missingIndexes?: number[];
  missingEvidence?: { index: number; note: string }[];
};
type MediaOutcome = 'confirmed' | 'not_sent' | 'partial';
type MediaDelivery = {
  id: string;
  org_id: string;
  thread_id: string;
  account_id: string;
  action_type: string;
  attempt_id: string | null;
  run_id: string;
  bot_id: string;
  approved_by: string | null;
  media_payload: ReplyMedia[] | null;
  media_receipt: MediaReceipt | null;
  kind: string;
  position: number;
};

async function reconcileMedia(
  db: Db, d: MediaDelivery, user: string, outcome: MediaOutcome, note: string, evidence?: MediaResolution,
) {
  const expected = d.media_payload?.length ?? 0;
  if (!d.attempt_id || !evidence || evidence.attemptId !== d.attempt_id || !expected) stale();
  const receipt: MediaReceipt = {
    ...(d.media_receipt ?? { attemptId: d.attempt_id, expected, textId: null, attachmentIds: [], items: [] }),
    source: 'operator',
  };
  const selected = [...new Set(evidence.messageIds)];
  if (selected.length !== evidence.messageIds.length || selected.length > expected) stale();
  const candidates = await db.$queryRaw<MediaCandidate[]>`SELECT ${mediaColumns}
    ${eligibleMediaReceipts(d.org_id, d.thread_id, d.id)}
    AND (m.id=ANY(${selected}::text[]) OR m.zalo_msg_id=ANY(${receipt.items.map(item => item.remoteId)}::text[]))
    FOR UPDATE OF m`;
  const selectedRows = candidates.filter(row => selected.includes(row.id));
  if (selectedRows.length !== selected.length) stale();
  const albumKeys = new Set(candidates.map(row => row.albumKey).filter(Boolean));
  const albumIndexes = candidates.flatMap(row => row.albumIndex === null ? [] : [row.albumIndex]);
  if (albumKeys.size > 1 || new Set(albumIndexes).size !== albumIndexes.length)
    throw new BotError('Chọn các tin thuộc cùng một album gửi.', 409);
  for (const row of candidates) {
    const item = receipt.items.find(value => value.remoteId === row.remote);
    const index = expected === 1 ? 0 : row.albumIndex;
    const attribution = { messageId: row.id, ...(index !== null && index >= 0 && index < expected && { index }) };
    if (item) Object.assign(item, attribution);
    else if (selected.includes(row.id)) receipt.items.push({ remoteId: row.remote, ...attribution });
  }
  const beforeDedup = receipt.items.length;
  await excludeClaimedMediaIds(db, d, receipt);
  if (receipt.items.length !== beforeDedup) stale();
  const observed = receipt.items.length;
  const missing = evidence.missingIndexes ?? [];
  const itemProof = evidence.missingEvidence ?? [];
  if (
    (outcome === 'confirmed' && (observed !== expected || missing.length > 0)) ||
    (outcome === 'not_sent' && (observed !== 0 || receipt.attachmentIds.length > 0 || missing.length > 0)) ||
    (outcome === 'partial' && (observed === 0 || observed >= expected || (missing.length > 0 && missing.length !== expected - observed))) ||
    new Set(missing).size !== missing.length || itemProof.length !== missing.length ||
    missing.some(index => !Number.isInteger(index) || index < 0 || index >= expected ||
      receipt.items.some(item => item.index === index) ||
      !itemProof.some(proof => proof.index === index && !!proof.note.trim() && proof.note.length <= 1000))
  ) throw new BotError('Biên nhận và số mục còn thiếu chưa khớp với kết quả đối soát.', 409);
  if (outcome === 'not_sent') {
    receipt.missingIndexes = Array.from({ length: expected }, (_, i) => i);
    receipt.missingEvidence = receipt.missingIndexes.map(index => ({ index, note }));
  } else if (missing.length) {
    receipt.missingIndexes = missing;
    receipt.missingEvidence = itemProof;
  }
  const bot = await loadBot(db, d.org_id, d.bot_id);
  await linkKnownMediaMessages(db, d, receipt, {
    sender: { kind: 'bot_ai', name: bot?.name },
    chatbot: { botId: d.bot_id, runId: d.run_id, approvedBy: d.approved_by },
  });
  const status = outcome === 'confirmed' ? 'accepted' : outcome === 'partial' ? 'partial' : 'failed';
  await db.$executeRaw`UPDATE chatbot_deliveries SET status=${status},reason='operator_reconciled',
    media_receipt=${JSON.stringify(receipt)}::jsonb,reconciled_by=${user},reconciled_at=now(),reconciliation_note=${note},updated_at=now()
    WHERE org_id=${d.org_id} AND id=${d.id} AND attempt_id=${d.attempt_id}`;
  if (status !== 'accepted') await cancelTail(db, d.org_id, d.run_id, d.kind, d.position);
  await settleSelfEchoes(db, d.org_id, d.thread_id);
  return { status };
}

/** A human resolution records evidence; neither outcome calls the channel again. */
export async function reconcileDelivery(
  db: Db,
  org: string,
  conversation: string,
  id: string,
  user: string,
  outcome: MediaOutcome,
  messageId: string | null,
  note: string,
  media?: MediaResolution,
) {
  if (!note.trim() || note.length > 1000) throw new BotError('Cần ghi chú kết quả đối soát.');
  await readThread(db, org, conversation, true);
  const [d] = await db.$queryRaw<
    (MediaDelivery & {
      text: string;
      updated_at: Date;
      bot_id: string;
      run_id: string;
      approved_by: string | null;
      action_type: string;
      kind: string;
      position: number;
      reaction_kind: 'heart' | 'like';
      target_message_id: string;
      reaction_actor_uid: string | null;
      attempt_id: string | null;
    })[]
  >`SELECT id,org_id,thread_id,account_id,text,updated_at,bot_id,run_id,approved_by,action_type,kind,position,
    reaction_kind,target_message_id,reaction_actor_uid,attempt_id,media_payload,media_receipt
    FROM chatbot_deliveries d WHERE d.org_id=${org} AND d.thread_id=${conversation} AND d.id=${id}
      AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=d.thread_id AND c.org_id=d.org_id AND c.zalo_account_id=d.account_id)
      AND (status='unknown' OR (status='dispatching' AND updated_at<now()-interval '3 minutes'
        AND (action_type IN ('text','reaction') OR call_started_at IS NOT NULL))) FOR UPDATE`;
  if (!d) stale();
  if (isMediaAction(d.action_type)) return reconcileMedia(db, d, user, outcome, note, media);
  if (outcome === 'partial') throw new BotError('Chỉ đối soát từng phần đối với album.', 409);
  let remote: string | null = null;
  let receipt: string | null = null;
  if (d.action_type === 'reaction') {
    if (messageId) throw new BotError('Xác nhận cảm xúc trên tin gốc bằng ghi chú kiểm tra.', 409);
    if (outcome === 'confirmed') {
      if (!d.reaction_actor_uid || !d.attempt_id)
        throw new BotError('Thiếu danh tính nick hoặc lần gửi để đối soát.', 409);
      receipt = JSON.stringify({
        source: 'operator',
        reactorUid: d.reaction_actor_uid,
        attemptId: d.attempt_id,
        targetMessageId: d.target_message_id,
        kind: d.reaction_kind,
      });
      const [target] = await db.$queryRaw<
        { id: string; name: string | null }[]
      >`SELECT m.id,a.display_name AS name FROM messages m
        JOIN conversations c ON c.id=m.conversation_id AND c.org_id=${org}
        JOIN zalo_accounts a ON a.id=c.zalo_account_id AND a.org_id=c.org_id
        WHERE m.id=${d.target_message_id} AND c.id=${conversation} AND NOT m.is_deleted AND a.zalo_uid=${d.reaction_actor_uid}`;
      if (target)
        await projectReaction(db, {
          messageId: target.id,
          reactorUid: d.reaction_actor_uid,
          reactorName: target.name,
          kind: d.reaction_kind,
        });
    }
  } else if (outcome === 'confirmed') {
    const [m] = await db.$queryRaw<{ remote: string }[]>`SELECT m.zalo_msg_id AS remote
      ${eligibleReceipts(org, conversation, id)} AND m.id=${messageId} FOR UPDATE OF m`;
    if (!m) throw new BotError('Chọn tin nhắn đã gửi khớp nội dung, thời điểm và cuộc trò chuyện.', 409);
    remote = m.remote;
    await db.$executeRaw`UPDATE messages SET sent_via='automation',metadata=coalesce(metadata,'{}'::jsonb) ||
      ${JSON.stringify({ sender: { kind: 'bot_ai' }, chatbot: { botId: d.bot_id, runId: d.run_id, approvedBy: d.approved_by } })}::jsonb WHERE id=${messageId} AND conversation_id=${conversation}`;
  }
  const status = outcome === 'confirmed' ? 'accepted' : 'failed';
  await db.$executeRaw`UPDATE chatbot_deliveries SET status=${status},reason='operator_reconciled',remote_id=${remote},
      reaction_receipt=${receipt}::jsonb,message_id=${outcome === 'confirmed' ? messageId : null},reconciled_by=${user},reconciled_at=now(),reconciliation_note=${note},updated_at=now()
      WHERE org_id=${org} AND id=${id}`;
  if (status === 'failed') await cancelTail(db, org, d.run_id, d.kind, d.position);
  await settleSelfEchoes(db, org, conversation);
  return { status };
}

/** An explicit operator retry is its own delivery and retains the original evidence. */
export async function recoverMediaItem(
  db: Db, org: string, conversation: string, delivery: string, attempt: string, index: number,
  approver: { id: string; sessionId: string; tokenVersion: number },
) {
  const thread = await readThread(db, org, conversation, true);
  const [d] = await db.$queryRaw<(MediaDelivery & { epoch: number; trigger_ids: string[] })[]>`SELECT
    id,org_id,thread_id,account_id,action_type,attempt_id,run_id,bot_id,media_payload,media_receipt,epoch,trigger_ids
    FROM chatbot_deliveries WHERE org_id=${org} AND thread_id=${conversation} AND id=${delivery}
      AND attempt_id=${attempt} AND status IN ('failed','partial') AND reconciled_at IS NOT NULL AND recovery_of IS NULL FOR UPDATE`;
  if (!d || !thread || thread.accountId !== d.account_id || thread.botId !== d.bot_id || thread.epoch !== d.epoch ||
      !isMediaAction(d.action_type) || d.media_receipt?.source !== 'operator' || !d.media_receipt.missingIndexes?.includes(index) ||
      !d.media_receipt.missingEvidence?.some(proof => proof.index === index && !!proof.note.trim())) stale();
  const item = d.media_payload?.[index];
  if (!item) stale();
  const [existing] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM chatbot_deliveries
    WHERE org_id=${org} AND recovery_of=${d.id} AND recovery_index=${index}`;
  if (existing) return existing;
  const bot = await loadBot(db, org, d.bot_id, true);
  if (!sendsOn() || !bot?.enabled || !mediaCanDispatch(true, [], [item])) stale();
  const blocks = await readMediaBlocks(db, org, conversation, d.run_id);
  if (mediaBlocked({ ...item, resend: false }, blocks, d.trigger_ids)) stale();
  const current = await resolvePublishedMedia({ orgId: org, assistantId: bot.assistantId, accountId: d.account_id, threadId: conversation },
    { revisionId: item.version, assetId: item.assetId }, { db, lock: true });
  if (!current || current.kind !== item.kind || current.originalHash !== item.hash) stale();
  const [created] = await db.$queryRaw<{ id: string }[]>`INSERT INTO chatbot_deliveries
    (org_id,thread_id,chat_thread_id,bot_id,run_id,account_id,epoch,bot_revision,trigger_ids,kind,action_type,position,text,
      media_payload,approved_by,approval_session_id,approval_token_version,recovery_of,recovery_index)
    SELECT ${org},${conversation},${thread.id},${d.bot_id},${d.run_id},${d.account_id},${d.epoch},${bot.revision},
      ${d.trigger_ids}::text[],'reply',${d.action_type},max(position)+1,'',${JSON.stringify([item])}::jsonb,
      ${approver.id},${approver.sessionId},${approver.tokenVersion},${delivery},${index}
    FROM chatbot_deliveries WHERE org_id=${org} AND run_id=${d.run_id} AND kind='reply'
    RETURNING id`;
  return created;
}
