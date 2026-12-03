import { Prisma } from '@prisma/client';
import { check, field, rows, sql } from '../catalog/db.js';
import { readHistoricalDocument } from '../catalog/knowledge.js';
import type { KnowledgeScope, Viewer } from '../catalog/scope.js';
import { staffReplyAvailable } from '../assistance.js';
import { evidenceAvailable, runSourcePolicy, messages } from './context.js';
import { storedReplyPlan, type ReplyPlan } from '../reply-behavior.js';
import { actionColumns, deliveryMedia, deliveryOutcome, type ActionReceipt, authorizedRun, receiptJoin, receiptStatus, summary, traceText as text } from './history.js';
import type { RunRow, SourceRef, Step } from './store.js';


function shortList(value: unknown) {
  return Array.isArray(value)
    ? value.slice(0, 25).flatMap(item => typeof item === 'string' ? [text(item, 160)!] : [])
    : undefined;
}

function numeric(value: unknown, keys: string[]) {
  const input = object(value);
  return Object.fromEntries(keys.flatMap(key =>
    typeof input[key] === 'number' && Number.isFinite(input[key]) ? [[key, input[key]]] : [],
  ));
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

const usageKeys = [
  'prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens', 'reasoning_tokens',
];
const present = (value: Record<string, unknown>) => Object.keys(value).length > 0;
const flag = (param: unknown) => param === 'true' || param === true;
const numberField = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const recordState = (available: boolean, value: unknown) => value === null || value === undefined ? 'not_recorded'
  : available ? 'recorded' : 'redacted';

function projectStep(step: Step, includeIO: boolean, available: boolean) {
  const { kind, name, status, createdAt } = step;
  const detail = object(step.detail);
  const base = { kind: text(kind, 64), name: text(name, 160), status: text(status, 64), createdAt };
  const timing = { durationMs: numberField(detail.durationMs), reason: text(detail.reason, 160) };
  if (kind === 'model') {
    const usage = numeric(detail.usage, usageKeys);
    const tally = numeric(detail.quota, ['units']);
    const request = object(detail.request);
    const description = {
      messages: numeric(request.messages, ['system', 'user', 'assistant', 'tool']),
      availableTools: shortList(request.availableTools),
    };
    return {
      ...base, ...timing, provider: text(detail.provider, 80), model: text(detail.model, 160),
      reasoning: text(detail.reasoning, 80), estimatedUsd: numberField(detail.estimatedUsd),
      calledTools: shortList(detail.calledTools),
      usage: present(usage) ? { status: 'recorded', ...usage } : { status: 'not_recorded' },
      quota: present(tally) ? { status: 'recorded', ...tally, pool: text(object(detail.quota).pool, 40) }
        : { status: 'not_recorded' },
      ...(includeIO ? {
        request: { status: recordState(available, detail.request), ...(available && detail.request ? description : {}) },
        response: { status: recordState(available, detail.response) === 'recorded' ? 'redacted' : recordState(available, detail.response) },
      } : {}),
    };
  }
  if (kind === 'tool') {
    return {
      ...base, ...timing, server: text(detail.server, 160), remoteMcp: detail.remoteMcp === true,
      ...(includeIO ? {
        input: { status: recordState(available, detail.fields ?? detail.queryHash ?? detail.versionId),
          ...(available && Array.isArray(detail.fields) ? { fields: shortList(detail.fields) } : {}) },
        output: { status: detail.output === undefined ? 'not_recorded' : 'redacted' },
      } : {}),
    };
  }
  return {
    ...base, ...timing,
    ...(kind === 'policy' ? { assumptions: shortList(detail.assumptions), confidence: numberField(detail.confidence) } : {}),
    ...(kind === 'capability' ? { selected: shortList(detail.selected), available: shortList(detail.available) } : {}),
  };
}

async function delivery(orgId: string, id: string) {
  return rows<ActionReceipt & {
    kind: string; status: string; messageId: string | null; deliveredAt: Date | null; readAt: Date | null;
  }>(sql`SELECT d.kind,d.position,d.action_type "actionType",${receiptStatus} status,d.message_id "messageId",m.delivered_at "deliveredAt",m.seen_at "readAt"
    FROM chatbot_deliveries d ${receiptJoin} WHERE d.org_id=${orgId} AND d.run_id=${id}
    ORDER BY d.kind,d.position,d.id`);
}

export async function runSummary(v: Viewer, id: string) {
  const run = await authorizedRun(v, id);
  const [receipts, models, drafts, recentTools] = await Promise.all([
    delivery(v.orgId, id),
    projectEvents(run, 'model', 10),
    rows<{ id: string; status: string; revision: number }>(sql`
      SELECT id,status,revision FROM chatbot_drafts WHERE org_id=${v.orgId} AND run_id=${id} LIMIT 1`),
    projectEvents(run, 'tool', 20),
  ]);
  return {
    ...summary(run), finishedAt: run.finishedAt ?? null,
    triggerIds: run.triggerIds.slice(0, 24), answer: { status: run.text || run.replyPlan ? 'available_on_request' : 'not_recorded' },
    delivery: receipts, deliveryOutcome:deliveryOutcome(receipts), deliveryStatus: receipts.length ? 'recorded' : 'not_recorded',
    draft: drafts[0] ?? null, models: models.items, tools: recentTools.items,
    error: run.decision === 'error' ? { code: text(run.reason, 160) ?? 'unrecorded_error' } : null,
  };
}

type TraceEvent = Step & { cursor: string };
const eventDetail = (includeIO: boolean) => sql`jsonb_strip_nulls(jsonb_build_object(
  'durationMs',detail->'durationMs','reason',detail->'reason',
  'provider',detail->'provider','model',detail->'model','reasoning',detail->'reasoning',
  'usage',detail->'usage','quota',detail->'quota','estimatedUsd',detail->'estimatedUsd','calledTools',detail->'calledTools',
  ${includeIO ? sql`
    'request',CASE WHEN jsonb_typeof(detail->'request')='object' THEN jsonb_build_object(
      'messages',detail#>'{request,messages}','availableTools',detail#>'{request,availableTools}') END,
    'response',CASE WHEN detail ? 'response' THEN true END,
    'fields',detail->'fields',
    'queryHash',CASE WHEN detail ? 'queryHash' THEN true END,
    'versionId',CASE WHEN detail ? 'versionId' THEN true END,
    'output',CASE WHEN detail ? 'output' THEN true END,
  ` : Prisma.empty}
  'server',detail->'server','remoteMcp',detail->'remoteMcp',
  'assumptions',detail->'assumptions','confidence',detail->'confidence',
  'selected',detail->'selected','available',detail->'available'))`;

async function projectEvents(run: RunRow, kind: string | undefined, limit: number, after = '0', includeIO = false, available = false) {
  const events = await rows<TraceEvent>(sql`
    SELECT id::text cursor,kind,name,status,created_at "createdAt",${eventDetail(includeIO)} detail
      FROM chatbot_steps WHERE org_id=${run.orgId} AND run_id=${run.id} AND id>${after}::bigint
      ${kind ? sql`AND kind=${kind}` : Prisma.empty}
      ORDER BY id LIMIT ${limit + 1}`);
  const page = events.slice(0, limit);
  return { items: page.map(event => projectStep(event, includeIO, available)),
    nextCursor: events.length > limit ? page.at(-1)!.cursor : null };
}

type TraceRef = SourceRef & { step: string; ordinal: string };
async function projectSources(run: RunRow, scope: KnowledgeScope | null, limit: number, after: string, includeContent: boolean) {
  check(/^\d{1,18}:\d{1,18}$/.test(after), 'Con trỏ nguồn không hợp lệ.');
  const [step, ordinal] = after.split(':');
  const refs = await rows<TraceRef>(sql`
    WITH recorded AS (
      SELECT id,ref.ordinality ord,ref.value->>'documentId' "documentId",ref.value->>'versionId' "versionId",ref.value->>'chunkId' "chunkId"
      FROM chatbot_steps s CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(s.detail->'sources')='array' THEN s.detail->'sources' ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS ref(value,ordinality)
      WHERE s.org_id=${run.orgId} AND s.run_id=${run.id}
    ), distinct_refs AS (
      SELECT DISTINCT ON ("versionId","chunkId") *
        FROM recorded WHERE "versionId" IS NOT NULL AND "chunkId" IS NOT NULL
          AND length("versionId")<=160 AND length("chunkId")<=160
        ORDER BY "versionId","chunkId",id,ord
    )
    SELECT id::text step,ord::text ordinal,"documentId","versionId","chunkId"
      FROM distinct_refs WHERE (id,ord)>(${step}::bigint,${ordinal}::bigint)
      ORDER BY id,ord LIMIT ${limit + 1}`);
  const page = refs.slice(0, limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map(async ref => {
      const hit = scope ? await readHistoricalDocument(scope, ref.versionId, ref.chunkId, includeContent ? undefined : 0) : null;
      if (!hit) return { status: 'redacted' as const };
      return { status: 'recorded' as const, documentId: hit.documentId, versionId: hit.versionId, chunkId: hit.chunkId,
        title: text(hit.title, 160), locator: {
          ...numeric(hit.locator, ['page', 'line', 'row']),
          heading: text(object(hit.locator).heading, 120),
          sheet: text(object(hit.locator).sheet, 120),
        }, ...(includeContent ? { text: text(hit.text) } : {}) };
    })),
    nextCursor: refs.length > limit && last ? last.step + ':' + last.ordinal : null,
  };
}

function limit(value: unknown) {
  const n = Number(value ?? 20);
  check(Number.isInteger(n) && n >= 1 && n <= 50, 'Giới hạn trang không hợp lệ.');
  return n;
}

function projectedPlan(plan: ReplyPlan) {
  const publicMedia = ({ id, assetId, version, kind, name, purpose }: NonNullable<ReplyPlan['media']>[number]) =>
    ({ id, assetId, version, kind, name, purpose });
  return { version: plan.version, reaction: plan.reaction, messages: plan.messages.map((part) => text(part, 10000) ?? ''),
    ...(plan.media && { media: plan.media.map(publicMedia) }),
    ...(plan.version === 3 && { actions: plan.actions.map(action => {
      if ('items' in action) return { ref: action.ref, type: action.type, items: action.items.map(publicMedia) };
      if (action.type === 'reaction') return { ref: action.ref, type: action.type, kind: action.kind, targetMessageId: action.targetMessageId };
      return { ref: action.ref, type: action.type, text: text(action.text, 10000) ?? '',
        relatedMedia: action.relatedMedia, afterDelivery: action.afterDelivery };
    }) }) };
}

async function answer(run: RunRow, available: boolean) {
  const pinned = run.pins.filter(pin => run.triggerIds.includes(pin.id));
  const input = available && pinned.length ? await messages({
    kind: run.kind, orgId: run.orgId, assistantId: run.assistantId, principalId: run.principalId,
    accountId: run.accountId ?? undefined, threadId: run.threadId ?? undefined, pins: pinned,
  }) : null;
  return {
    answer: {
      status: recordState(available, run.replyPlan ?? (run.text || null)),
      replyPlan: available ? projectedPlan(storedReplyPlan(run)) : undefined,
      text: available ? text(run.text || undefined) : undefined,
    },
    input: {
      status: recordState(available, pinned.length > 0 || run.input || null),
      text: available ? text(run.input || undefined) : undefined,
      messages: available
        ? input?.lines.map((line) => ({
            id: line.id,
            status: recordState(line.content !== null, line.content),
            text: text(line.content),
          }))
        : undefined,
    },
  };
}

async function deliveryContent(run: RunRow, available: boolean) {
  const [drafts, deliveries] = await Promise.all([
    rows<{ id: string; text: string; originalText: string; replyPlan: ReplyPlan|null; status: string }>(sql`
      SELECT id,text,edited_plan "replyPlan",original_text "originalText",status FROM chatbot_drafts
      WHERE org_id=${run.orgId} AND run_id=${run.id} LIMIT 1`),
    rows<ActionReceipt & { id: string; text: string; kind: string; status: string; approvedBy: string | null }>(sql`
      SELECT d.id,d.text,d.kind,${actionColumns},${receiptStatus} status,d.approved_by "approvedBy"
      FROM chatbot_deliveries d ${receiptJoin} WHERE d.org_id=${run.orgId} AND d.run_id=${run.id}
      ORDER BY d.kind,d.position,d.id`),
  ]);
  const draft = drafts[0];
  const canReadDraft = available && !!draft &&
    (run.decision !== 'needs_staff' || await staffReplyAvailable(run.orgId, run.id, draft.originalText));
  return {
    draftContent: draft
      ? {
          id: draft.id,
          replyPlan: canReadDraft && draft.replyPlan ? projectedPlan(draft.replyPlan) : undefined,
          status: recordState(canReadDraft, draft.replyPlan ?? draft.text),
          text: canReadDraft ? text(draft.text) : undefined,
        }
      : { status: 'not_recorded' },
    deliveryContent: await Promise.all(
      deliveries.map(async (row) => {
        const readable =
          available &&
          (row.kind !== 'staff_reply' ||
            (await staffReplyAvailable(run.orgId, run.id, row.text, !!row.approvedBy, row.id)));
        return {
          id: row.id,
          kind: row.kind,
          position: row.position,
          actionType: row.actionType,
          media: deliveryMedia(row, readable),
          reactionKind: readable ? row.reactionKind : undefined,
          targetMessageId: readable ? row.targetMessageId : undefined,
          status: row.status,
          contentStatus: recordState(readable, row.actionType === 'reaction' ? row.reactionKind : row.text),
          text: readable ? text(row.text) : undefined,
        };
      }),
    ),
  };
}

export async function runTrace(v: Viewer, id: string, p: Record<string, unknown>, draft = false) {
  const run = await authorizedRun(v, id, draft);
  const after = field(p.stepCursor, 18) || '0';
  check(/^\d+$/.test(after), 'Con trỏ truy vết không hợp lệ.');
  const content = flag(p.includeContent);
  const io = flag(p.includeIO);
  const requestedSources = flag(p.includeSources);
  const scope = content || io || requestedSources ? (await runSourcePolicy(run))?.scope ?? null : null;
  const available = (content || io) && !!scope && await evidenceAvailable(run, true, scope);
  const [steps, sources, includedContent, includedDelivery] = await Promise.all([
    projectEvents(run, undefined, limit(p.stepLimit), after, io, available),
    requestedSources ? projectSources(run, scope, limit(p.sourceLimit), field(p.sourceCursor, 37) || '0:0', content)
      : undefined,
    content ? answer(run, available) : undefined,
    content ? deliveryContent(run, available) : undefined,
  ]);
  return { ...summary(run), steps, sources, ...includedContent, ...includedDelivery };
}

export async function compareRuns(v: Viewer, id: string, otherId: string) {
  const [original, candidate] = await Promise.all([authorizedRun(v, id), authorizedRun(v, otherId)]);
  const [before, after] = await Promise.all([original, candidate].map(async run => {
    const scope = (await runSourcePolicy(run))?.scope ?? null;
    const [sources, tools, evidence] = await Promise.all([
      projectSources(run, scope, 50, '0:0', false), projectEvents(run, 'tool', 50),
      scope ? evidenceAvailable(run, true, scope) : false,
    ]);
    return { sources, tools, evidence };
  }));
  const changes = <T>(a: T[], b: T[]) => ({ added: b.filter(value => !a.includes(value)),
    removed: a.filter(value => !b.includes(value)) });
  const sourceIds = (items: typeof before.sources.items) =>
    [...new Set(items.flatMap(item => item.status === 'recorded' ? [item.versionId + '/' + item.chunkId] : []))];
  const toolIds = (items: typeof before.tools.items) => [...new Set(items.flatMap(item =>
    ['ok', 'applied', 'proposed'].includes(item.status ?? '') && 'server' in item
      ? [item.server ? item.server + '/' + item.name : item.name] : [],
  ))];
  return {
    original: summary(original), candidate: summary(candidate),
    revision: original.revisionId && candidate.revisionId
      ? original.revisionId === candidate.revisionId && original.botRevision === candidate.botRevision ? 'same' : 'different'
      : 'unverified',
    actions: !before.evidence || !after.evidence ? 'unverified' :
      sameActions(storedReplyPlan(original),storedReplyPlan(candidate)) ? 'same' : 'different',
    outcome: original.decision === candidate.decision && original.reason === candidate.reason ? 'same' : 'different',
    answer: !before.evidence || !after.evidence || original.text === null || candidate.text === null ? 'unverified'
      : original.text === candidate.text ? 'same' : 'different',
    sources: { ...changes(sourceIds(before.sources.items), sourceIds(after.sources.items)),
      status: [before, after].some(run => run.sources.nextCursor || run.sources.items.some(item => item.status === 'redacted'))
        ? 'partial' : 'recorded' },
    tools: { ...changes(toolIds(before.tools.items), toolIds(after.tools.items)),
      status: before.tools.nextCursor || after.tools.nextCursor ? 'partial' : 'recorded' },
  };
}

function sameActions(a: ReplyPlan, b: ReplyPlan) {
  const pin = (item: NonNullable<ReplyPlan['media']>[number]) => [item.id, item.assetId, item.version, !!item.resend];
  const steps = (plan: ReplyPlan) => {
    if (plan.version !== 3) {
      const images = plan.media?.filter(item => item.kind === 'image') ?? [];
      return [
        ...plan.messages.map(message => ['text', message, [], false]),
        ...(images.length ? [['images', images.map(pin)]] : []),
        ...(plan.media?.filter(item => item.kind === 'file').map(item => ['file', [pin(item)]]) ?? []),
        ...(plan.reaction ? [['reaction', plan.reaction.kind, plan.reaction.targetMessageId]] : []),
      ];
    }
    const positions = new Map(plan.actions.map((action, index) => [action.ref, index]));
    return plan.actions.map(action => {
      if ('items' in action) return [action.type === 'file' ? 'file' : 'images', action.items.map(pin)];
      if (action.type === 'reaction') return ['reaction', action.kind, action.targetMessageId];
      return ['text', action.text, action.relatedMedia?.map(ref => positions.get(ref)) ?? [], !!action.afterDelivery];
    });
  };
  return JSON.stringify(steps(a)) === JSON.stringify(steps(b));
}
