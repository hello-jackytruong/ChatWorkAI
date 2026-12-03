import { Prisma } from '@prisma/client';
import type { ReplyMedia } from '../reply-behavior.js';
import { transaction } from '../store.js';
import { messageDigest } from './inputs.js';
import type { MediaMessageRef, MediaStateEvent, OrderedMediaEvidence, OrderedSentMedia, PendingMediaRequest } from './media-selection.js';
import type { RunInput } from './store.js';

type PendingRecord = Omit<PendingMediaRequest, 'source' | 'question' | 'scopeEvidence'> & {
  source: MediaMessageRef & { speaker: string }; question: MediaMessageRef; scopeEvidence?: MediaMessageRef[];
};
export type RecordedMediaTurn = Omit<OrderedMediaEvidence, 'pending' | 'offer'> & {
  pending?: PendingRecord; offer?: PendingRecord;
};
type Message = { id: string; content: string | null };
type Anchor = {
  thread: string; epoch: number; actor: string; firstSeq: bigint; throughSeq: bigint; bot: string; revision: number;
  sentAt: Date; group: boolean; stale: boolean;
};
type Prior = {
  state: MediaStateEvent | null; sourceId: string; sourceContent: string | null; decision: string;
  question: (Message & { deliveredText: string; approved: boolean; approvedEdit: boolean })[];
  scopeEvidence: Message[]; mediaAccepted: boolean;
};
const sentStatuses = Prisma.sql`('accepted','delivered','read')`;
const actor = Prisma.sql`COALESCE(NULLIF(m.sender_uid,''),NULLIF(e.metadata->>'senderId',''),
  CASE WHEN c."threadType"<>'group' THEN c.external_thread_id END)`;
const ref = (message: Message): MediaMessageRef => ({ id: message.id, hash: messageDigest(message.content ?? '') });

// Each native ingress advances the turn epoch once. Copies made by consolidation
// do not account for that advance and must not conceal a takeover or recall.
function ingressAdvances(orgId: string, anchor: Anchor, after: Prisma.Sql) {
  return Prisma.sql`(SELECT count(*) FROM chatbot_ingress newer WHERE newer.org_id=${orgId}
    AND newer.thread_id=${anchor.thread} AND newer.seq<=${anchor.throughSeq} AND newer.seq>${after}
    AND NOT EXISTS (SELECT 1 FROM chatbot_threads prior JOIN chatbot_ingress copied
      ON copied.org_id=prior.org_id AND copied.thread_id=prior.id AND copied.remote_id=newer.remote_id
      WHERE prior.org_id=newer.org_id AND prior.redirect_id=newer.thread_id))`;
}

async function evidenceRows(i: Pick<RunInput, 'orgId' | 'accountId' | 'threadId'>, ids: string[]) {
  if (!i.threadId || !i.accountId || !ids.length) return [];
  return transaction(i.orgId, db => db.$queryRaw<(Message & { epoch: number | null })[]>`
    SELECT m.id,m.content,t.epoch FROM messages m
    JOIN conversations c ON c.id=m.conversation_id AND c.org_id=${i.orgId} AND c.zalo_account_id=${i.accountId}
    LEFT JOIN chatbot_threads t ON t.org_id=c.org_id AND t.account_id=c.zalo_account_id AND t.conversation_id=c.id AND t.redirect_id IS NULL
    WHERE c.id=${i.threadId} AND c.deleted_at IS NULL AND NOT m.is_deleted AND m.id=ANY(${ids}::text[])`);
}

export async function orderedMediaEvidenceMatches(i: Pick<RunInput, 'orgId' | 'accountId' | 'threadId'> &
  Partial<Pick<RunInput, 'kind' | 'historical'>>,
  evidence: readonly MediaMessageRef[] = []) {
  if (!evidence.length) return true;
  const checkEpoch = !(i.kind === 'replay' && i.historical);
  const messages = new Map((await evidenceRows(i, [...new Set(evidence.map(item => item.id))])).map(row => [row.id, row]));
  return evidence.every(pin => {
    const current = messages.get(pin.id);
    return current && (!checkEpoch || pin.epoch === undefined || pin.epoch === current.epoch) && ref(current).hash === pin.hash;
  });
}

/** Only ids and fingerprints of customer or outbound messages are written to run history. */
export function recordMediaTurn(context: OrderedMediaEvidence): RecordedMediaTurn {
  const freeze = (value: PendingMediaRequest | undefined) => value && {
    ...value, source: { id: value.source.id, hash: value.source.hash, speaker: value.source.speaker },
    question: { id: value.question.id, hash: value.question.hash },
    ...(value.scopeEvidence && { scopeEvidence: value.scopeEvidence.map(({ id, hash }) => ({ id, hash })) }),
  };
  return { ...context, pending: freeze(context.pending), offer: freeze(context.offer) };
}

export async function restoreMediaTurn(i: RunInput, saved: RecordedMediaTurn): Promise<OrderedMediaEvidence | null> {
  const pins = [saved.pending?.source, saved.pending?.question, saved.offer?.source, saved.offer?.question,
    ...(saved.pending?.scopeEvidence ?? []), ...(saved.offer?.scopeEvidence ?? []),
    saved.preferenceEvidence, ...(saved.sent?.flatMap(value => value.evidence ?? []) ?? [])].filter(pin => pin !== undefined);
  if (!(await orderedMediaEvidenceMatches(i, pins))) return null;
  const messages = new Map((await evidenceRows(i, pins.map(pin => pin.id))).map(row => [row.id, row.content]));
  const restore = (value: PendingRecord | undefined): PendingMediaRequest | undefined => {
    if (!value) return undefined;
    const { source: sourcePin, question: questionPin, scopeEvidence: scopePins, ...fields } = value;
    const source = messages.get(sourcePin.id), question = messages.get(questionPin.id);
    if (source == null || question == null || messageDigest(source) !== sourcePin.hash || messageDigest(question) !== questionPin.hash)
      return undefined;
    const scopeEvidence = scopePins?.flatMap(pin => {
      const content = messages.get(pin.id);
      return content != null && messageDigest(content) === pin.hash ? [{ ...pin, content: content.slice(0, 1200), speaker: sourcePin.speaker }] : [];
    });
    if (scopeEvidence?.length !== scopePins?.length) return undefined;
    return { ...fields, source: { ...sourcePin, content: source.slice(0, 1200) },
      question: { ...questionPin, content: question.slice(0, 1200) }, ...(scopeEvidence && { scopeEvidence }) };
  };
  const pending = restore(saved.pending), offer = restore(saved.offer);
  return (saved.pending && !pending) || (saved.offer && !offer) ? null : { ...saved, pending, offer };
}

export async function readOrderedMediaTurn(i: RunInput, speaker: string): Promise<OrderedMediaEvidence> {
  const ids = i.triggerIds ?? [];
  if (!i.threadId || !i.accountId || !ids.length) return { eligible: i.kind !== 'customer' };
  return transaction(i.orgId, async db => {
    const [anchor] = await db.$queryRaw<Anchor[]>`
      WITH current AS (
        SELECT t.id AS thread,t.epoch,${actor} AS actor,e.seq,m.sent_at,c."threadType"='group' AS "group",
          e.bot_id AS bot,e.bot_revision AS revision
        FROM chatbot_threads t
        JOIN conversations c ON c.id=t.conversation_id AND c.org_id=t.org_id AND c.zalo_account_id=t.account_id
        JOIN chatbot_ingress e ON e.org_id=t.org_id AND e.thread_id=t.id
        JOIN messages m ON m.id=e.message_id AND m.conversation_id=c.id AND m.sender_type='contact' AND NOT m.is_deleted
        WHERE t.org_id=${i.orgId} AND t.account_id=${i.accountId} AND c.id=${i.threadId}
          AND c.deleted_at IS NULL AND t.redirect_id IS NULL AND m.id=ANY(${ids}::text[])
      )
      SELECT cur.thread,cur.epoch,cur.actor,cur."group",cur.sent_at AS "sentAt",cur.bot,cur.revision,
        (SELECT min(seq) FROM current) AS "firstSeq",
        (SELECT max(seq) FROM chatbot_ingress WHERE org_id=${i.orgId} AND thread_id=cur.thread) AS "throughSeq",
        (EXISTS(SELECT 1 FROM chatbot_ingress e JOIN messages m ON m.id=e.message_id AND NOT m.is_deleted
          JOIN conversations c ON c.id=m.conversation_id AND c.id=${i.threadId} AND c.org_id=e.org_id
          WHERE e.org_id=${i.orgId} AND e.thread_id=cur.thread AND e.seq<cur.seq AND NOT (m.id=ANY(${ids}::text[]))
            AND ${actor}=cur.actor AND m.sent_at>cur.sent_at)
          OR EXISTS(SELECT 1 FROM current earlier JOIN current later ON earlier.seq<later.seq AND earlier.sent_at>later.sent_at)) AS stale
      FROM current cur WHERE cur.actor IS NOT NULL
        AND (SELECT count(*) FROM current same WHERE same.actor=cur.actor AND same.bot=cur.bot AND same.revision=cur.revision)=${ids.length}
      ORDER BY cur.sent_at DESC,cur.seq DESC LIMIT 1`;
    if (!anchor || anchor.stale || (anchor.group && speaker === 'unknown')) return { eligible: false };
    const previousTurnFence = Prisma.sql`COALESCE((s.detail->'state'->>'throughSeq')::bigint,(
      SELECT max(origin.seq) FROM (
        SELECT min(entry.seq) AS seq FROM chatbot_ingress entry WHERE entry.org_id=r.org_id
          AND entry.thread_id=${anchor.thread} AND r.trigger_ids ? entry.message_id GROUP BY entry.message_id
      ) origin))`;
    const prior = await db.$queryRaw<Prior[]>`
      SELECT s.detail->'state' AS state,m.id AS "sourceId",CASE WHEN NOT m.is_deleted THEN m.content END AS "sourceContent",r.decision,
        COALESCE(questions.items,'[]'::jsonb) AS question,
        COALESCE(confirmed.items,'[]'::jsonb) AS "scopeEvidence",
        EXISTS(SELECT 1 FROM chatbot_deliveries d WHERE d.org_id=r.org_id AND d.run_id=r.id
          AND d.chat_thread_id=${anchor.thread} AND d.epoch::text=s.detail->'state'->>'epoch' AND d.kind='reply'
          AND d.media_payload IS NOT NULL AND d.status IN ${sentStatuses}) AS "mediaAccepted"
      FROM chatbot_runs r
      LEFT JOIN LATERAL (SELECT step.detail FROM chatbot_steps step WHERE step.org_id=r.org_id AND step.run_id=r.id
          AND step.kind='policy' AND step.name='media_intent' AND step.status='ok' ORDER BY step.id DESC LIMIT 1) s ON true
      JOIN chatbot_ingress e ON e.org_id=r.org_id AND e.thread_id=${anchor.thread}
        AND e.message_id=COALESCE(s.detail->'state'->>'sourceId',r.trigger_ids->>0) AND e.seq<${anchor.firstSeq}
      JOIN messages m ON m.id=e.message_id AND m.conversation_id=r.thread_id AND m.sender_type='contact'
      JOIN conversations c ON c.id=r.thread_id AND c.org_id=r.org_id
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('id',out.id,'content',CASE WHEN NOT out.is_deleted THEN out.content END,
          'deliveredText',d.text,'approved',d.approved_by IS NOT NULL,'approvedEdit',EXISTS(SELECT 1 FROM chatbot_drafts draft
            WHERE draft.org_id=d.org_id AND draft.run_id=d.run_id AND draft.thread_id=d.chat_thread_id
              AND draft.conversation_id=d.thread_id AND draft.account_id=d.account_id AND draft.epoch=d.epoch
              AND draft.status='approved' AND draft.approved_by=d.approved_by
              AND draft.edited_plan->'actions'->d.position->>'type'='text'
              AND draft.edited_plan->'actions'->d.position->>'ref'=s.detail->'state'->>'questionRef'
              AND draft.edited_plan->'actions'->d.position->>'text'=d.text))) AS items
        FROM chatbot_deliveries d JOIN messages out ON out.id=d.message_id AND out.conversation_id=d.thread_id
          AND out.sender_type='self' AND out.sent_at<${anchor.sentAt}
        WHERE d.org_id=r.org_id AND d.run_id=r.id AND d.chat_thread_id=${anchor.thread} AND d.epoch::text=s.detail->'state'->>'epoch'
          AND d.kind='reply' AND d.action_type='text' AND d.status IN ${sentStatuses} AND d.updated_at<${anchor.sentAt}
          AND out.sent_at>=${anchor.sentAt}::timestamptz-interval '24 hours'
          AND (s.detail->'state'->>'questionPosition' IS NULL OR d.approved_by IS NOT NULL
            OR d.position::text=s.detail->'state'->>'questionPosition')
      ) questions ON s.detail->'state'->>'kind' IN ('open','offer')
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('id',prior.id,'content',prior.content)) AS items
        FROM jsonb_array_elements(s.detail->'state'->'scopeEvidence') AS refs(pin)
        JOIN messages prior ON prior.id=refs.pin->>'id' AND prior.conversation_id=r.thread_id
          AND prior.sender_type='contact' AND NOT prior.is_deleted AND prior.sent_at<${anchor.sentAt}
      ) confirmed ON s.detail->'state'->>'kind' IN ('open','offer')
      WHERE r.org_id=${i.orgId} AND r.account_id=${i.accountId} AND r.thread_id=${i.threadId}
        AND r.assistant_id=${i.assistantId} AND r.kind='customer' AND r.decision IN ('reply','silent','needs_staff')
        AND r.bot_id=${anchor.bot} AND r.bot_revision=${anchor.revision} AND r.original_thread_id IS NULL
        AND r.finished_at<${anchor.sentAt} AND m.sent_at<${anchor.sentAt} AND ${actor}=${anchor.actor}
        AND (r.decision='needs_staff' OR (s.detail->'state'->>'epoch')::int +
          ${ingressAdvances(i.orgId, anchor, previousTurnFence)}=${anchor.epoch})
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(r.trigger_ids) AS source(id) WHERE source.id=ANY(${ids}::text[]))
      ORDER BY e.seq DESC,r.created_at DESC LIMIT 48`;
    const context: OrderedMediaEvidence = { eligible: true, epoch: anchor.epoch, throughSeq: anchor.throughSeq.toString() };
    let pendingResolved = false;
    for (const row of prior) {
      const state = row.state;
      if (row.decision === 'needs_staff') pendingResolved = true;
      if (!state) continue;
      const source = row.sourceContent == null ? null : ref({ id: row.sourceId, content: row.sourceContent });
      if (!source || source.hash !== state.sourceHash) {
        pendingResolved = true;
        if (context.preference === undefined && ['text_only','request','resend'].includes(state.kind)) context.preference = false;
        continue;
      }
      if (context.preference === undefined && ['text_only','request','resend'].includes(state.kind)) {
        context.preference = state.kind === 'text_only';
        context.preferenceEvidence = source;
      }
      if (pendingResolved) continue;
      if (['text_only','decline','topic_change'].includes(state.kind) || row.mediaAccepted) pendingResolved = true;
      if (row.decision !== 'reply' || (state.kind !== 'open' && state.kind !== 'offer') || !state.purpose || !state.questionHash) continue;
      // A later draft cannot eclipse the last question the customer actually received.
      const question = row.question.find(message => state.questionPosition !== undefined && message.approved
        ? message.approvedEdit : messageDigest(message.deliveredText) === state.questionHash);
      if (!question) continue;
      pendingResolved = true;
      if (!question.content || question.content !== question.deliveredText) continue;
      const scopeEvidence = state.scopeEvidence?.flatMap(pin => {
        const message = row.scopeEvidence.find(item => item.id === pin.id && ref(item).hash === pin.hash);
        return message?.content ? [{ ...pin, speaker, content: message.content.slice(0, 1200) }] : [];
      });
      if (scopeEvidence?.length !== state.scopeEvidence?.length) continue;
      const request = { source: { ...source, speaker, content: row.sourceContent!.slice(0, 1200) },
        question: { ...ref(question), content: question.content.slice(0, 1200) }, purpose: state.purpose,
        mediaKind: state.mediaKind, missing: state.missing ?? [], ...(scopeEvidence && { scopeEvidence }) };
      if (state.kind === 'open') context.pending = request;
      else context.offer = request;
    }
    const receipts = await db.$queryRaw<{ items: ReplyMedia[]; evidence: Message[] }[]>`
      SELECT d.media_payload AS items,media.evidence
      FROM chatbot_deliveries d
      LEFT JOIN LATERAL (
        SELECT s.detail->'state' AS value FROM chatbot_steps s WHERE s.org_id=d.org_id AND s.run_id=d.run_id
          AND s.kind='policy' AND s.name='media_intent' AND s.status='ok' ORDER BY s.id DESC LIMIT 1
      ) state ON true
      JOIN LATERAL (
        SELECT max(e.seq) AS seq FROM chatbot_ingress e
        JOIN messages m ON m.id=e.message_id AND m.conversation_id=d.thread_id AND m.sender_type='contact' AND NOT m.is_deleted
        JOIN conversations c ON c.id=d.thread_id AND c.org_id=d.org_id
        WHERE e.org_id=d.org_id AND e.thread_id=d.chat_thread_id AND e.message_id=ANY(d.trigger_ids)
          AND e.seq<${anchor.firstSeq} AND m.sent_at<${anchor.sentAt} AND ${actor}=${anchor.actor}
        HAVING count(DISTINCT e.message_id)>0 AND count(DISTINCT e.message_id)=cardinality(d.trigger_ids)
      ) recipient ON true
      JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('id',out.id,'content',out.content)) AS evidence,count(*) AS count
        FROM jsonb_array_elements(d.media_receipt->'items') item
        JOIN messages out ON out.id=item->>'messageId' AND out.conversation_id=d.thread_id AND NOT out.is_deleted
          AND out.sender_type='self' AND out.metadata->'chatbot'->>'deliveryId'=d.id AND out.sent_at<${anchor.sentAt}
      ) media ON media.count=jsonb_array_length(d.media_payload)
      WHERE d.org_id=${i.orgId} AND d.thread_id=${i.threadId} AND d.account_id=${i.accountId}
        AND d.chat_thread_id=${anchor.thread} AND d.bot_id=${anchor.bot} AND d.bot_revision=${anchor.revision} AND d.kind='reply'
        AND d.epoch+${ingressAdvances(i.orgId, anchor, Prisma.sql`COALESCE((state.value->>'throughSeq')::bigint,recipient.seq)`)}=${anchor.epoch}
        AND d.status IN ${sentStatuses} AND d.action_type IN ('image_album','file')
        AND d.media_payload IS NOT NULL AND d.updated_at<${anchor.sentAt}
        AND d.updated_at>=${anchor.sentAt}::timestamptz-interval '24 hours'
      ORDER BY d.updated_at DESC,d.position DESC LIMIT 8`;
    context.sent = receipts.flatMap(({ items, evidence }, index): OrderedSentMedia[] => items?.length && evidence?.length === items.length
      ? [{ ref: 'sent' + (index + 1), label: [...new Set(items.map(item => item.name))].join(', '), items, evidence: evidence.map(ref) }]
      : []);
    return context;
  });
}
