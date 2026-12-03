import { storedReplyPlan, type ReplyPlan } from '../reply-behavior.js';
import { Prisma } from '@prisma/client';
import { access, type Viewer } from '../catalog/scope.js';
import { check, field, found, rows, sql } from '../catalog/db.js';
import { staffReplyAvailable } from '../assistance.js';
import { getAssistant } from '../catalog/service.js';
import { readHistoricalDocument } from '../catalog/knowledge.js';
import { evidenceAvailable, runSourcePolicy, messages } from './context.js';
import { columns, getRun, steps, type RunRow, type SourceRef } from './store.js';

export async function runEvidenceAvailable(orgId: string, runId: string) {
  const row = await getRun(orgId, runId);
  if (!row || row.kind !== 'customer' || row.decision !== 'reply') return false;
  const assistant = await getAssistant(orgId, row.assistantId);
  return (
    !assistant.archived &&
    assistant.publishedRevisionId === row.revisionId &&
    (await evidenceAvailable(row, false))
  );
}
const visible = (v: Viewer) => sql`r.org_id=${v.orgId} AND (r.kind='customer' OR r.principal_id=${v.userId}) AND (r.kind<>'draft_trial' OR ${v.canManageBots})
  ${v.patNickScope?.length ? sql`AND r.account_id IS NOT NULL` : Prisma.empty}
  AND EXISTS(SELECT 1 FROM (SELECT r.account_id,r.org_id) d WHERE ${access(v)})
  AND (r.thread_id IS NULL OR EXISTS(SELECT 1 FROM conversations c WHERE c.org_id=r.org_id AND c.zalo_account_id=r.account_id
      AND c.id=r.thread_id AND c.deleted_at IS NULL AND NOT c.is_virtual))`;
export async function authorizedRun(v: Viewer, id: string, draft = false) {
  return found(
    (await rows<RunRow>(sql`SELECT ${columns} FROM chatbot_runs r WHERE ${visible(v)} AND r.id=${id}
      AND (r.kind='draft_trial')=${draft}`))[0],
  );
}
const credentials = /(?:\b(?:bearer|basic)\s+[\w./+\-=]+|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|zcrm_mcp_)[\w-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:api[_ -]?key|session[_ -]?token|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|password|authorization|cookie)\s*["']?\s*[:=]\s*(?:["'][^"']*["']|[^\s,"';}]+)|https?:\/\/[^/\s:@]+:[^/\s@]+@)/gi;
export const traceText = (value: unknown, limit = 1800) => typeof value === 'string'
  ? value.replace(credentials, '[redacted]').slice(0, limit)
  : undefined;

export function summary(r: RunRow) {
  const {
    id,
    kind,
    assistantId,
    revisionId,
    botId,
    botRevision,
    accountId,
    threadId,
    decision,
    reason,
    createdAt,
    originId,
    sessionId,
    permission,
    mode,
  } = r;
  return {
    id,
    kind,
    assistantId,
    revisionId,
    botId,
    botRevision,
    accountId,
    threadId,
    decision,
    reason: traceText(reason, 160) ?? null,
    createdAt,
    originId,
    sessionId,
    permission,
    mode,
  };
}
// Keep simulations and replays separate from messages that were handled in a real inbox.
const conversationKey = sql`r.kind || ':' || coalesce(r.session_id,r.thread_id,r.bot_id,r.assistant_id)`;
const historyNames = sql`
  LEFT JOIN conversations c ON c.org_id=r.org_id AND c.id=r.thread_id AND c.zalo_account_id=r.account_id
  LEFT JOIN contacts person ON person.org_id=r.org_id AND person.id=c.contact_id
  LEFT JOIN friends f ON f.org_id=r.org_id AND f.zalo_account_id=c.zalo_account_id AND f.zalo_uid_in_nick=c.external_thread_id
  LEFT JOIN zalo_accounts a ON a.org_id=r.org_id AND a.id=r.account_id
  LEFT JOIN chatbot_sessions sess ON sess.org_id=r.org_id AND sess.id=r.session_id AND sess.principal_id=r.principal_id
  LEFT JOIN chatbot_bots b ON b.org_id=r.org_id AND b.id=r.bot_id
  LEFT JOIN chatbot_assistants ast ON ast.org_id=r.org_id AND ast.id=r.assistant_id`;
const historyTitle = sql`coalesce(nullif(sess.title,''),nullif(c.group_name,''),nullif(f.alias_in_nick,''),
  nullif(person.full_name,''),nullif(f.zalo_display_name,''),
  CASE WHEN r.thread_id IS NOT NULL THEN 'Hội thoại Zalo' END, b.name,ast.draft->>'name','Trợ lý')`;

const accented = 'àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ';
const plain = accented.normalize('NFD').replace(/\p{M}/gu, '').replace('đ', 'd');
const fold = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');

const parseDate = (v: unknown) => {
  const date = new Date(field(v, 40, true));
  check(!isNaN(+date), 'Thời gian không hợp lệ.');
  return date;
};
function filters(v: Viewer, p: Record<string, unknown>) {
  const clauses = [visible(v), sql`r.kind<>'draft_trial'`];
  if (p.conversation) clauses.push(sql`${conversationKey}=${field(p.conversation, 200, true)}`);
  if (p.botId) clauses.push(sql`r.bot_id=${field(p.botId, 160, true)}`);
  if (p.assistantId) clauses.push(sql`r.assistant_id=${field(p.assistantId, 160, true)}`);
  if (p.accountId) clauses.push(sql`r.account_id=${field(p.accountId, 160, true)}`);
  if (p.threadId) clauses.push(sql`r.thread_id=${field(p.threadId, 160, true)}`);
  if (p.messageId) {
    check(p.accountId && p.threadId, 'Hãy chọn nick và hội thoại của tin nhắn.');
    const messageId = field(p.messageId, 160, true);
    clauses.push(sql`EXISTS(SELECT 1 FROM messages m WHERE m.id=${messageId}
      AND m.conversation_id=r.thread_id AND NOT m.is_deleted
      AND ((m.sender_type='self' AND m.metadata#>>'{chatbot,runId}'=r.id)
        OR r.trigger_ids ? m.id
        OR EXISTS(SELECT 1 FROM chatbot_deliveries delivery WHERE delivery.org_id=r.org_id
          AND delivery.account_id=r.account_id AND delivery.thread_id=r.thread_id
          AND delivery.run_id=r.id AND delivery.message_id=m.id)))`);
  }
  if (p.status) clauses.push(sql`r.decision=${field(p.status, 32, true)}`);
  if (p.from) clauses.push(sql`r.created_at>=${parseDate(p.from)}`);
  if (p.to) clauses.push(sql`r.created_at<=${parseDate(p.to)}`);
  if (p.kind) clauses.push(sql`r.kind=${field(p.kind, 32, true)}`);
  if (p.channel === 'zalo_oa')
    clauses.push(sql`EXISTS(SELECT 1 FROM chatbot_steps s WHERE s.org_id=r.org_id AND s.run_id=r.id
      AND s.name='eligibility' AND s.detail#>>'{channel,kind}'='zalo_oa')`);
  else if (p.channel === 'zalo_personal') clauses.push(sql`r.account_id IS NOT NULL`);
  else if (p.channel) clauses.push(sql`false`);
  if (p.search) {
    const search = fold(field(p.search, 160, true));
    const names = [
      historyTitle,
      sql`r.id`,
      sql`b.name`,
      sql`a.display_name`,
      sql`ast.draft->>'name'`,
      sql`person.full_name`,
      sql`person.crm_name`,
      sql`f.zalo_display_name`,
    ];
    clauses.push(sql`EXISTS(SELECT 1 FROM (SELECT 1) base ${historyNames}
      WHERE ${Prisma.join(
        names.map((name) => sql`strpos(translate(lower(${name}),${accented},${plain}),${search}) > 0`),
        ' OR ',
      )})`);
  }
  return Prisma.join(clauses, ' AND ');
}
export async function listRuns(v: Viewer, p: Record<string, unknown>) {
  const limit = Number(p.limit ?? 40);
  check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, 'Giới hạn trang không hợp lệ.');
  let cursor = Prisma.empty;
  if (p.cursor) {
    const raw = Buffer.from(field(p.cursor, 300, true), 'base64url')
      .toString('utf8')
      .split('|');
    check(raw.length === 2, 'Con trỏ trang không hợp lệ.');
    cursor = sql`AND (r.created_at,r.id)<(${parseDate(raw[0])},${field(raw[1], 160, true)})`;
  }
  const found = await rows<RunRow>(sql`SELECT ${columns} FROM chatbot_runs r WHERE ${filters(v, p)} ${cursor}
    ORDER BY r.created_at DESC,r.id DESC LIMIT ${limit + 1}`);
  const list = found.slice(0, limit),
    last = list.at(-1);
  return {
    items: p.conversation && p.transcript === 'true' ? await transcript(v, list) : list.map(summary),
    nextCursor:
      found.length > limit && last
        ? Buffer.from(last.createdAt.toISOString() + '|' + last.id).toString('base64url')
        : null,
  };
}
export async function listHistoryConversations(v: Viewer, p: Record<string, unknown>) {
  const limit = Number(p.limit ?? 30);
  check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, 'Giới hạn trang không hợp lệ.');
  let cursor = Prisma.empty;
  if (p.cursor) {
    const [date, id, extra] = Buffer.from(field(p.cursor, 350, true), 'base64url')
      .toString('utf8')
      .split('|');
    check(date && id && !extra, 'Con trỏ trang không hợp lệ.');
    cursor = sql`WHERE ("createdAt",id)<(${parseDate(date)},${field(id, 160, true)})`;
  }
  const found = await rows<{
    id: string;
    key: string;
    title: string;
    kind: string;
    createdAt: Date;
    threadId: string | null;
    accountName: string | null;
    runCount: number;
    decision: string;
  }>(sql`
    WITH grouped AS (
      SELECT DISTINCT ON (${conversationKey}) r.id,${conversationKey} key,r.kind,
        r.thread_id "threadId",r.account_id "accountId",r.created_at "createdAt",r.decision,
        count(*) OVER (PARTITION BY ${conversationKey})::int "runCount"
      FROM chatbot_runs r WHERE ${filters(v, p)}
      ORDER BY ${conversationKey},r.created_at DESC,r.id DESC
    ), page AS (
      SELECT * FROM grouped ${cursor} ORDER BY "createdAt" DESC,id DESC LIMIT ${limit + 1}
    )
    SELECT page.*,${historyTitle} title,a.display_name "accountName"
    FROM page JOIN chatbot_runs r ON r.org_id=${v.orgId} AND r.id=page.id
    ${historyNames}
    ORDER BY page."createdAt" DESC,page.id DESC
  `);
  const items = found.slice(0, limit),
    last = items.at(-1);
  return {
    items,
    nextCursor:
      found.length > limit && last
        ? Buffer.from(last.createdAt.toISOString() + '|' + last.id).toString('base64url')
        : null,
  };
}

export const receiptJoin = sql`LEFT JOIN messages m ON d.action_type='text' AND m.id=d.message_id AND m.conversation_id=d.thread_id AND m.sender_type='self'
  AND m.zalo_msg_id=d.remote_id AND d.status IN ('accepted','delivered','read')`;
export const receiptStatus = sql`CASE WHEN m.seen_at IS NOT NULL THEN 'read' WHEN m.delivered_at IS NOT NULL THEN 'delivered' ELSE d.status END`;
export const actionColumns = sql`d.position,d.action_type "actionType",d.reaction_kind "reactionKind",d.target_message_id "targetMessageId",
  d.media_payload "mediaPayload",d.media_receipt "mediaReceipt",
  (SELECT jsonb_agg(jsonb_build_object('remoteId', receipt->>'remoteId', 'deliveredAt', item.delivered_at, 'readAt', item.seen_at))
    FROM jsonb_array_elements(COALESCE(d.media_receipt->'items','[]'::jsonb)) receipt
    LEFT JOIN messages item ON item.conversation_id=d.thread_id AND item.zalo_msg_id=receipt->>'remoteId'
      AND item.sender_type='self' AND item.sent_via='automation' AND item.metadata#>>'{chatbot,deliveryId}'=d.id) "mediaMessages"`;
export type ActionReceipt = {
  position: number;
  actionType: 'text' | 'reaction' | 'image_album' | 'file';
  reactionKind: string | null;
  targetMessageId: string | null;
  status: string;
  mediaPayload?: { name: string }[] | null;
  mediaReceipt?: { items?: { remoteId: string }[]; missingIndexes?: number[] } | null;
  mediaMessages?: { remoteId: string; deliveredAt: string | null; readAt: string | null }[] | null;
};
export function deliveryMedia({ mediaPayload, mediaReceipt, mediaMessages }: ActionReceipt, readable: boolean) {
  if (!mediaPayload) return undefined;
  return {
    expected: mediaPayload.length,
    confirmed: Math.min(mediaPayload.length, new Set(mediaReceipt?.items?.map(item => item.remoteId) ?? []).size),
    missing: mediaReceipt?.missingIndexes?.length ?? 0,
    delivered: mediaMessages?.filter(item => !!(item.deliveredAt || item.readAt)).length ?? 0,
    read: mediaMessages?.filter(item => !!item.readAt).length ?? 0,
    ...(readable && { names: mediaPayload.map(item => item.name) }),
  };
}
export function deliveryOutcome(receipts: { status: string }[]) {
  if (!receipts.length) return null;
  if (receipts.some((row) => row.status === 'unknown')) return 'unknown';
  const completed = receipts.filter((row) => ['accepted', 'delivered', 'read'].includes(row.status));
  if (completed.length && completed.length < receipts.length) return 'partial';
  if (completed.length === receipts.length) {
    if (completed.every((row) => row.status === 'read')) return 'read';
    if (completed.every((row) => row.status !== 'accepted')) return 'delivered';
    return 'accepted';
  }
  return receipts.find((row) => row.status === 'dispatching')?.status ?? receipts[0].status;
}
async function transcript(v: Viewer, list: RunRow[]) {
  if (!list.length) return [];
  const receipts = await rows<ActionReceipt & { runId: string; id:string; kind:string; text:string; approvedBy:string|null }>(sql`
    SELECT d.id,d.kind,d.text,d.approved_by "approvedBy",d.run_id "runId",${receiptStatus} status,${actionColumns}
    FROM chatbot_deliveries d ${receiptJoin}
    WHERE d.org_id=${v.orgId} AND d.run_id IN (${Prisma.join(list.map((r) => r.id))})
    ORDER BY d.run_id,d.kind,d.position
  `);
  // Resolve only trigger messages and the visible reply. References and trace are loaded on demand.
  const entries = [];
  for (const r of list) {
    const pins = r.pins.filter((p) => r.triggerIds.includes(p.id));
    const [available, pinned] = await Promise.all([
      r.text || r.replyPlan ? runSourcePolicy(r).then(policy => policy ? evidenceAvailable(r, true, policy.scope) : false) : true,
      pins.length
        ? messages({
            kind: r.kind,
            orgId: r.orgId,
            assistantId: r.assistantId,
            principalId: r.principalId,
            accountId: r.accountId ?? undefined,
            threadId: r.threadId ?? undefined,
            pins,
          })
        : null,
    ]);
    const deliveries = await Promise.all(
      receipts
        .filter((d) => d.runId === r.id)
        .map(async (d) => {
          const readable =
            available &&
            (d.kind !== 'staff_reply' || (await staffReplyAvailable(v.orgId, r.id, d.text, !!d.approvedBy, d.id)));
          const { mediaPayload: _payload, mediaReceipt: _receipt, mediaMessages: _messages, ...view } = d;
          return {
            ...view,
            media: deliveryMedia(d, readable),
            text: readable ? d.text : null,
            reactionKind: readable ? d.reactionKind : null,
            targetMessageId: readable ? d.targetMessageId : null,
          };
        }),
    );
    entries.push({
      ...summary(r),
      input: r.input,
      text: available ? r.text : null,
      inputs: pinned?.lines ?? [],
      triggerIds: r.triggerIds,
      evidenceAvailable: available,
      replyPlan: available ? storedReplyPlan(r) : null,
      deliveries, deliveryStatus: deliveryOutcome(deliveries),
    });
  }
  return entries;
}

export async function runDetail(v: Viewer, id: string) {
  const r = await authorizedRun(v, id),
    events = await steps(v.orgId, id);
  const policy = await runSourcePolicy(r);
  const available = !!policy && await evidenceAvailable(r, true, policy.scope);
  const enriched = [];
  for (const e of events) {
    if (e.name === 'media_catalog' || e.name === 'media_intent') {
      enriched.push({ ...e, detail: { ...(typeof e.detail.reason === 'string' && { reason: e.detail.reason }),
        ...(available && e.name === 'media_catalog' && Array.isArray(e.detail.filtered) && { filtered: e.detail.filtered }) } });
      continue;
    }
    const refs = e.detail.sources as SourceRef[] | undefined;
    const detail = refs
      ? {
          ...e.detail,
          sources: await Promise.all(
            refs.map(async (ref) => {
              const hit = policy ? await readHistoricalDocument(policy.scope, ref.versionId, ref.chunkId) : null;
              return hit
                ? { ...ref, title: hit.title, locator: hit.locator, text: hit.text.slice(0, 1800) }
                : { ...ref, unavailable: true };
            }),
          ),
        }
      : e.detail;
    enriched.push({ ...e, detail });
  }
  const draft = (
    await rows<{
      id: string;
      originalText: string;
      originalPlan: ReplyPlan|null; replyPlan: ReplyPlan|null;
      text: string;
      status: string;
      revision: number;
      approvedBy: string | null;
    }>(sql`
    SELECT id,original_text "originalText",original_plan "originalPlan",edited_plan "replyPlan",text,status,revision,approved_by "approvedBy" FROM chatbot_drafts WHERE org_id=${v.orgId} AND run_id=${id}`)
  )[0];
  const delivery = await rows<ActionReceipt & {
    id:string;
    kind: string;
    status: string;
    text: string;
    remoteId: string | null;
    messageId: string | null;
    approvedBy: string | null;
  }>(sql`
    SELECT d.id,d.kind,${actionColumns},${receiptStatus} status,d.text,d.remote_id "remoteId",d.message_id "messageId",d.approved_by "approvedBy",
     m.delivered_at "deliveredAt",m.seen_at "readAt" FROM chatbot_deliveries d ${receiptJoin} WHERE d.org_id=${v.orgId} AND d.run_id=${id} ORDER BY d.kind,d.position,d.id`);
  const actions = await rows<{
    id: string;
    tool: string;
    status: string;
    detail: object;
  }>(sql`SELECT id,tool,status,detail,approved_by "approvedBy" FROM chatbot_operations
    WHERE org_id=${v.orgId} AND run_id=${id} ORDER BY created_at,id`);
  const pinned = await messages({
    kind: r.kind,
    orgId: r.orgId,
    assistantId: r.assistantId,
    principalId: r.principalId,
    accountId: r.accountId ?? undefined,
    threadId: r.threadId ?? undefined,
    pins: r.pins,
  });
  const canReadDraft =
    available &&
    (!draft || r.decision !== 'needs_staff' || (await staffReplyAvailable(v.orgId, id, draft.originalText)));
  const deliveries = await Promise.all(
    delivery.map(async d => {
      const readable = available && (d.kind !== 'staff_reply' ||
        await staffReplyAvailable(v.orgId, id, d.text, !!d.approvedBy, d.id));
      const { mediaPayload: _payload, mediaReceipt: _receipt, mediaMessages: _messages, ...view } = d;
      return { ...view, media: deliveryMedia(d, readable), text:readable ? d.text : null, reactionKind:readable ? d.reactionKind : null,
        targetMessageId:readable ? d.targetMessageId : null };
    }),
  );
  return {
    ...summary(r),
    triggerIds: r.triggerIds,
    inputs: pinned.lines,
    replyPlan: available ? storedReplyPlan(r) : null,
    input: r.input,
    text: available ? r.text : null,
    evidenceAvailable: available,
    steps: enriched,
    ...(r.kind === 'owner' && r.principalId === v.userId && {
    }),
    draft: draft
      ? {
          ...draft,
          originalPlan:canReadDraft ? draft.originalPlan : null, replyPlan:canReadDraft ? draft.replyPlan : null,
          text: canReadDraft ? draft.text : null,
          originalText: canReadDraft ? draft.originalText : null,
        }
      : null,
    deliveries,
    operations: actions.map((a) => ({ ...a, detail: available ? a.detail : null })),
  };
}

export async function privateSessionMessage(v: Viewer, id: string) {
  const run = await authorizedRun(v, id);
  const policy = await runSourcePolicy(run);
  const available = !!policy && await evidenceAvailable(run, true, policy.scope);
  return {
    ...summary(run),
    input: traceText(run.input, 8000) ?? null,
    text: available ? traceText(run.text, 10000) ?? null : null,
    evidenceAvailable: available,
  };
}

export async function stats(v: Viewer, p: Record<string, unknown>) {
  const [result] = await rows<Record<string, number | null>>(sql`WITH scoped AS (
    SELECT r.* FROM chatbot_runs r WHERE ${filters(v, p)} AND r.kind='customer'
  ), sends AS (SELECT d.action_type,${receiptStatus} status FROM chatbot_deliveries d JOIN scoped r ON r.org_id=d.org_id AND r.id=d.run_id ${receiptJoin})
  SELECT count(*)::int total,count(*) FILTER(WHERE decision='reply')::int generated,count(*) FILTER(WHERE decision='silent')::int silent,
    count(*) FILTER(WHERE decision='error')::int failed,count(*) FILTER(WHERE decision='needs_staff')::int handoff,
    count(*) FILTER(WHERE reason='missing_evidence')::int gaps,
    (SELECT count(*)::int FROM chatbot_drafts d JOIN scoped r ON r.org_id=d.org_id AND r.id=d.run_id) draft,
    (SELECT count(*)::int FROM sends WHERE action_type='text' AND status IN ('accepted','delivered','read')) accepted,
    (SELECT count(*)::int FROM sends WHERE action_type='reaction' AND status='accepted') "reactionsAccepted",
    (SELECT count(*)::int FROM sends WHERE status IN ('delivered','read')) delivered,(SELECT count(*)::int FROM sends WHERE status='read') read,(SELECT count(*)::int FROM sends WHERE status='unknown') unknown,
    (SELECT count(*)::int FROM chatbot_steps s JOIN scoped r ON r.org_id=s.org_id AND r.id=s.run_id WHERE s.kind='model') "modelCalls",
    (SELECT sum(CASE WHEN jsonb_typeof(s.detail->'estimatedUsd')='number' THEN (s.detail->>'estimatedUsd')::numeric END)::float FROM chatbot_steps s JOIN scoped r ON r.org_id=s.org_id AND r.id=s.run_id WHERE s.kind='model') "estimatedUsd",
    (SELECT count(*) FILTER(WHERE jsonb_typeof(s.detail->'estimatedUsd')='number')::int FROM chatbot_steps s JOIN scoped r ON r.org_id=s.org_id AND r.id=s.run_id WHERE s.kind='model') "pricedCalls",
    (SELECT COALESCE(sum(CASE WHEN jsonb_typeof(s.detail#>'{usage,total_tokens}')='number' THEN (s.detail#>>'{usage,total_tokens}')::numeric END),0)::float FROM chatbot_steps s JOIN scoped r ON r.org_id=s.org_id AND r.id=s.run_id WHERE s.kind='model') tokens,
    (SELECT count(*)::int FROM chatbot_judge_cases c JOIN scoped r ON r.org_id=c.org_id AND r.id=c.run_id WHERE c.verdict='missed') missed,
    (SELECT count(*)::int FROM chatbot_judge_cases c JOIN scoped r ON r.org_id=c.org_id AND r.id=c.run_id WHERE c.verdict='intruded') intruded
  FROM scoped`);
  return result;
}
