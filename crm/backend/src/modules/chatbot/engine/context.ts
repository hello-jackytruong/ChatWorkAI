import type { ReplyPlan } from '../reply-behavior.js';
import { groundedContextualReply } from './grounding.js';
import { mediaEvidenceMatches, orderedMediaEvidenceMatches, recordedMedia, recordedOrderedMediaIntent, recheckSelectedMedia } from './media-context.js';
import { mediaTurnFacts, orderedGroundingQuestion, requiresAttachment } from './media-selection.js';
import { Prisma } from '@prisma/client';
import { rows, sql } from '../catalog/db.js';
import { contextScope, type KnowledgeScope } from '../catalog/scope.js';
import { prisma, tenantTransaction } from '../../../shared/database/prisma-client.js';
import {
  listDocuments,
  readDocument,
  readHistoricalDocument,
  searchDocuments,
  getLessonInstructions, documentSelection,
} from '../catalog/knowledge.js';
import { checkAssistantEvidence, draftSkillsAvailable } from '../catalog/service.js';
import { loadBot, scopedSql } from '../store.js';
import { draftScope, draftTrialSourcePolicy, recordedDraftTrial } from './draft-trial-snapshot.js';
import { createHash } from 'node:crypto';
import { maxRunInputs, pinMessages, replyTurnData, resolvePinned, type Pin } from './inputs.js';
import { columns, getRun, references, steps, type RunRow, type RunInput, type SourceRef } from './store.js';

export const scopeFor = (
  row: Pick<RunInput, 'orgId' | 'assistantId'> & {
    accountId?: string | null;
    threadId?: string | null;
    originalThreadId?: string | null;
  },
) => ({
  orgId: row.orgId,
  assistantId: row.assistantId,
  accountId: row.accountId ?? undefined,
  threadId: row.threadId ?? undefined,
  originalThreadId: row.originalThreadId ?? undefined,
});
export function intersectDocumentSelections(...selections: (string[] | null | undefined)[]) {
  return selections.reduce<string[] | null>((allowed, selection) => {
    if (selection == null) return allowed;
    if (allowed == null) return selection;
    return allowed.filter(id => selection.includes(id));
  }, null);
}

type SourceLocation = Parameters<typeof scopeFor>[0] & { botId?: string | null };
export async function liveSourcePolicy(run: SourceLocation) {
  const [[assistant], bot] = await Promise.all([
    rows<{ revisionId: string; documentIds: unknown }>(sql`
      SELECT r.id "revisionId",r.payload->'documentIds' "documentIds"
      FROM chatbot_assistants a JOIN chatbot_assistant_revisions r ON r.org_id=a.org_id AND r.id=a.published_revision_id
      WHERE a.org_id=${run.orgId} AND a.id=${run.assistantId} AND NOT a.archived`),
    // The effective runtime bot projects assistant resources over this persisted bot configuration.
    run.botId ? loadBot(scopedSql, run.orgId, run.botId, false, true) : undefined,
  ]);
  if (!assistant || (run.botId && (!bot || bot.assistantId !== run.assistantId ||
    (run.accountId && !bot.accountIds.includes(run.accountId))))) return null;
  const assistantSelection = assistant.documentIds;
  if (assistantSelection != null &&
      (!Array.isArray(assistantSelection) || !assistantSelection.every(id => typeof id === 'string'))) return null;
  return {
    revisionId: assistant.revisionId,
    botRevision: bot?.revision,
    botPrincipalId: bot?.principalId,
    scope: { ...scopeFor(run), documentIds: intersectDocumentSelections(assistantSelection, bot?.config.documentIds) },
  };
}

export const runSourcePolicy = (row: RunRow) =>
  row.kind === 'draft_trial' ? draftTrialSourcePolicy(row) : liveSourcePolicy(row);

export const asRefs = (hits: SourceRef[]) =>
  hits.map(({ documentId, versionId, chunkId }) => ({ documentId, versionId, chunkId }));
const select = { id: true, content: true, isDeleted: true, senderType: true, senderUid: true, zaloMsgId: true, zaloCliMsgId: true, quote: true, sentAt: true, createdAt: true };
export async function messages(i: RunInput) {
  if (!i.threadId) return { pins: [] as Pin[], lines: [] as ReturnType<typeof resolvePinned> };
  const where = {
    conversationId: i.threadId,
    conversation: { orgId: i.orgId, zaloAccountId: i.accountId, deletedAt: null },
  };
  if (i.pins) {
    if (!i.pins.length) return { pins: [], lines: [] };
    const ids = i.pins.map((p) => p.id);
    const aliases = await rows<{
      id: string;
      target: string;
      hash: string | null;
    }>(sql`SELECT original_id id,message_id target,source_hash hash
      FROM chatbot_message_aliases WHERE org_id=${i.orgId} AND account_id=${i.accountId ?? null} AND original_id IN (${Prisma.join(ids)})`);
    const records = await prisma.message.findMany({
      where: { ...where, id: { in: [...ids, ...aliases.map((a) => a.target)] } },
      select,
    });
    const map = new Map(records.map((r) => [r.id, r]));
    const restored = [...records];
    for (const alias of aliases) {
      const kept = map.get(alias.target);
      if (kept && i.pins.some((p) => p.id === alias.id && p.hash && p.hash === alias.hash))
        restored.push({ ...kept, id: alias.id });
    }
    return { pins: i.pins, lines: resolvePinned(i.pins, restored) };
  }
  const triggerIds = i.triggerIds ?? [];
  const triggers = await prisma.message.findMany({ where: { ...where, id: { in: triggerIds } }, select });
  if (
    triggers.length !== new Set(triggerIds).size ||
    triggers.some((t) => t.isDeleted) ||
    triggerIds.length > maxRunInputs
  )
    throw new Error('input_unavailable');
  const cutoff = triggers.length
    ? new Date((i.botConfig?.replyBehavior ? Math.min : Math.max)(...triggers.map((r) => r.sentAt.getTime())))
    : new Date();
  const history = await prisma.message.findMany({
    where: { ...where, isDeleted: false, sentAt: { lte: cutoff }, id: { notIn: triggerIds } },
    select,
    orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
    take: Math.max(i.botConfig?.replyBehavior ? 4 : 0, 24 - triggers.length),
  });
  const ordered = [...history.reverse(), ...triggerIds.map((id) => triggers.find((t) => t.id === id)!)];
  const metadata = i.policyContext?.group && ordered.length
    ? await rows<{ id:string; sender:string | null; owner:string | null }>(sql`SELECT message_id id,
        metadata->>'senderId' sender, metadata->>'quoteOwner' owner FROM chatbot_ingress
        WHERE org_id=${i.orgId} AND message_id IN (${Prisma.join(ordered.map(row => row.id))})`)
    : [];
  const speakers = new Map(metadata.map(row => [row.id, row]));
  const pins = pinMessages(ordered.map(row => ({ ...row,
    senderUid: row.senderUid || speakers.get(row.id)?.sender, quoteOwner: speakers.get(row.id)?.owner,
  })));
  return { pins, lines: resolvePinned(pins, ordered) };
}
export async function sourcesFor(row: RunRow, historical: boolean, scope: KnowledgeScope = scopeFor(row), events?: Awaited<ReturnType<typeof steps>>) {
  const refs = references(events ?? await steps(row.orgId, row.id));
  return Promise.all(
    refs.map((ref) =>
      (historical ? readHistoricalDocument : readDocument)(scope, ref.versionId, ref.chunkId),
    ),
  );
}
/** Recheck edited AI text against the originating turn's evidence, without running a new retrieval. */
export async function approvedReplyGrounded(orgId: string, runId: string, plan: ReplyPlan, group: boolean): Promise<boolean> {
  const row = await getRun(orgId, runId);
  if (!row || row.kind !== 'customer' || row.decision !== 'reply' || !row.threadId || !row.accountId) return false;
  const policy = await liveSourcePolicy(row);
  if (!policy || policy.revisionId !== row.revisionId || !(await evidenceAvailable(row, false, policy.scope))) return false;
  const location = { conversationId: row.threadId, conversation: { orgId, zaloAccountId: row.accountId, deletedAt: null } };
  const pinned = row.pins.length ? (await messages({
    orgId, kind: row.kind, principalId: row.principalId, assistantId: row.assistantId,
    accountId: row.accountId, threadId: row.threadId, pins: row.pins,
  })).lines : undefined;
  const lines = pinned ?? await prisma.message.findMany({
    where: { ...location, id: { in: row.triggerIds }, senderType: 'contact', isDeleted: false },
    select: { id: true, content: true },
  });
  const byId = new Map(lines.map(line => [line.id, line.content]));
  const inputs = row.triggerIds.map(id => byId.get(id));
  if (!inputs.length || inputs.some(text => text == null)) return false;
  const question = inputs.join('\n');
  const answer = plan.messages.join('\n');
  const hits = await sourcesFor(row, false, policy.scope);
  const turn = pinned ? replyTurnData(pinned, row.triggerIds, group) : undefined;
  const events = await steps(orgId, runId);
  const originalMedia = recordedMedia(events);
  if (originalMedia) {
    if (!turn || !pinned || !mediaEvidenceMatches(originalMedia, pinned) || !hits.every(hit => hit !== null)) return false;
    const selected = plan.media ?? [];
    if (selected.length < (row.replyPlan?.media?.length ?? 0) && requiresAttachment(answer)) return false;
    if (plan.version === 3) {
      const approvedIntent = recordedOrderedMediaIntent(events);
      if (!approvedIntent || !await orderedMediaEvidenceMatches({ orgId, accountId: row.accountId, threadId: row.threadId },
        approvedIntent.contextEvidence)) return false;
      const grounding = await recheckSelectedMedia({ ...scopeFor(row), group },
        { ...originalMedia, grounding: approvedIntent.grounding }, selected);
      return !!grounding && groundedContextualReply(orderedGroundingQuestion(turn, grounding), answer, hits,
        row.reason, undefined, grounding);
    }
    const grounding = await recheckSelectedMedia({ ...scopeFor(row), group }, originalMedia, selected);
    const facts = mediaTurnFacts(turn);
    return !!grounding && groundedContextualReply(facts.question || question, answer, hits, row.reason, facts.offer, grounding);
  }
  if (plan.media?.length) return false;
  const offer = row.reason === 'accepted_offer' ? turn?.precedingOffer : undefined;
  return hits.every(hit => hit !== null) && groundedContextualReply(question, answer, hits, row.reason, offer);
}

export async function evidenceAvailable(row: RunRow, historical: boolean, scope: KnowledgeScope = scopeFor(row)) {
  if (!row.revisionId && row.kind !== 'draft_trial') return !row.text;
  try {
    if (row.kind === 'draft_trial') {
      const snapshot = await recordedDraftTrial(row);
      if (!snapshot || !(await draftSkillsAvailable(row.orgId, row.assistantId, snapshot.draft))) return false;
      scope = draftScope(row, snapshot);
    } else if (!row.revisionId || !(await checkAssistantEvidence(row.orgId, row.assistantId, row.revisionId))) return false;
    const events = await steps(row.orgId, row.id);
    const ordered = recordedOrderedMediaIntent(events);
    if (!historical && ordered && !(await orderedMediaEvidenceMatches(scopeFor(row), ordered.contextEvidence))) return false;
    if (row.replyPlan?.media?.length) {
      const snapshot = recordedMedia(events);
      const policyContext = events.find(event => event.name === 'eligibility')?.detail.context as
        { group?: boolean } | undefined;
      if (!snapshot || !await recheckSelectedMedia({ ...scopeFor(row), group: policyContext?.group },
        snapshot, row.replyPlan.media)) return false;
    }
    const sources = await sourcesFor(row, historical, scope, events);
    if (!sources.every(Boolean)) return false;
    const ids = [...new Set(events.flatMap((e) => (e.detail.versions as string[]) ?? []))];
    if (ids.length) {
      const allowed = await rows<{
        id: string;
      }>(sql`SELECT v.id FROM chatbot_document_versions v JOIN chatbot_documents d ON v.org_id=d.org_id AND v.document_id=d.id
        WHERE ${contextScope(scope)} ${documentSelection(scope)} AND v.id IN (${Prisma.join(ids)})
        ${scope.versionIds ? sql`AND v.id=ANY(${scope.versionIds}::text[])` : Prisma.empty} AND v.state='published' AND v.effective_from<=now() AND (v.effective_until IS NULL OR v.effective_until>now())`);
      if (allowed.length !== ids.length) return false;
      if (
        !historical &&
        (await listDocuments(scope)).filter((d) => ids.includes(d.versionId)).length !== ids.length
      )
        return false;
    }
    const expected = events.flatMap(
      (s) => (s.detail.lessons as { id: string; revision: number; kind: 'method' | 'policy' }[]) ?? [],
    );
    if (expected.length) {
      const allowed = (
        await Promise.all((['method', 'policy'] as const).map((k) => getLessonInstructions(scope, k)))
      ).flat();
      if (expected.some((l) => !allowed.some((a) => a.id === l.id && a.revision === l.revision)))
        return false;
    }
    if (row.threadId && row.pins.length) {
      const { lines } = await messages({
        kind: row.kind,
        orgId: row.orgId,
        principalId: row.principalId,
        assistantId: row.assistantId,
        accountId: row.accountId ?? undefined,
        threadId: row.threadId,
        pins: row.pins,
      });
      return lines.every((line) => line.content !== null);
    }
    return true;
  } catch {
    return false;
  }
}
export function queryHash(q: string) {
  return createHash('sha256').update(q.trim().toLowerCase()).digest('hex');
}
export async function knowledge(i: RunInput) {
  const configured = i.documentIds ?? i.botConfig?.documentIds;
  const scope = i.draftTrial ? draftScope({ ...scopeFor(i), accountId: i.accountId ?? null,
    threadId: i.threadId ?? null, originalThreadId: i.originalThreadId ?? null }, i.draftTrial)
    : { ...scopeFor(i), documentIds: configured };
  if (i.kind !== 'replay' || !i.historical || !i.originId)
    return {
      search: (q: string, _host = false) => searchDocuments(scope, q),
      list: () => listDocuments(scope),
      read: (v: string, c: string) => readDocument(scope, v, c),
    };
  const events = await steps(i.orgId, i.originId);
  async function readSet(refs: SourceRef[] | undefined) {
    if (!refs) throw new Error('replay_snapshot_unavailable');
    const hits = await Promise.all(
      refs.map((ref) => readHistoricalDocument(scope, ref.versionId, ref.chunkId)),
    );
    if (hits.some((h) => !h)) throw new Error('replay_snapshot_unavailable');
    return hits.filter((h) => h !== null);
  }
  return {
    search: (q: string, host = false) => {
      const event = events.find(
        (e) => e.name === (host ? 'host_search' : 'search_documents') && e.detail.queryHash === queryHash(q),
      );
      return readSet(event?.detail.sources as SourceRef[] | undefined);
    },
    list: async () => {
      const event = events.find((e) => e.kind === 'tool' && e.name === 'list_documents');
      const versions = event?.detail.versions as string[] | undefined;
      if (!versions) throw new Error('replay_snapshot_unavailable');
      if (!versions.length) return [];
      const result = await rows<{
        documentId: string;
        versionId: string;
        title: string;
      }>(sql`SELECT d.id "documentId",v.id "versionId",d.title
        FROM chatbot_documents d JOIN chatbot_document_versions v ON d.org_id=v.org_id AND d.id=v.document_id
        WHERE ${contextScope(scope)} ${documentSelection(scope)} AND v.id IN (${Prisma.join(versions)}) AND v.state='published' AND v.effective_from<=now()
        AND (v.effective_until IS NULL OR v.effective_until>now())`);
      if (result.length !== versions.length) throw new Error('replay_snapshot_unavailable');
      return versions.map((id) => result.find((r) => r.versionId === id)!);
    },
    read: async (v: string, c: string) => {
      const event = events.find(
        (e) =>
          e.kind === 'tool' &&
          e.name === 'read_document' &&
          e.detail.versionId === v &&
          e.detail.chunkId === c,
      );
      return (await readSet(event?.detail.sources as SourceRef[] | undefined))[0] ?? null;
    },
  };
}
export async function sessionContext(i: RunInput, id: string) {
  const empty = {
    ids: [] as string[],
    history: [] as { user: string | null; assistant: string | null }[],
    sources: [] as SourceRef[],
    lessons: [] as { id: string; revision: number }[],
    versions: [] as string[],
  };
  let previous: RunRow[];
  if (i.kind === 'replay' && i.originId) {
    const original = await getRun(i.orgId, i.originId);
    if (original.principalId !== i.principalId || !original.sessionId) return empty;
    const pinned = (await steps(i.orgId, original.id)).find((e) => e.name === 'assistant')?.detail
      .sessionRunIds as string[] | undefined;
    previous = await Promise.all((pinned ?? []).map((k) => getRun(i.orgId, k)));
    if (
      previous.some(
        (r) =>
          !r || r.orgId !== i.orgId || r.sessionId !== original.sessionId || r.principalId !== i.principalId,
      )
    )
      throw new Error('input_unavailable');
  } else if (i.sessionId) {
    previous = (
      await tenantTransaction(
        (tx) => tx.$queryRaw<RunRow[]>`SELECT ${columns} FROM chatbot_runs r WHERE org_id=${i.orgId}
      AND session_id=${i.sessionId} AND principal_id=${i.principalId} AND id<>${id} AND decision='reply'
      ORDER BY created_at DESC,id DESC LIMIT ${i.profileSessionEnabled ? 16 : 5}`,
      )
    ).reverse();
  } else return empty;
  for (const r of previous) {
    if (!(await evidenceAvailable(r, true))) {
      if (i.kind === 'replay') throw new Error('input_unavailable');
      continue;
    }
    const events = await steps(r.orgId, r.id);
    const sources = references(events);
    const versions = [...new Set(events.flatMap((e) => (e.detail.versions as string[]) ?? []))];
    const selection = i.documentIds;
    const usedVersions = [...new Set([...versions, ...sources.map(source => source.versionId)])];
    if (selection != null && usedVersions.length) {
      const scope = { ...scopeFor(i), documentIds: selection };
      const allowed = await rows(sql`SELECT v.id FROM chatbot_document_versions v
        JOIN chatbot_documents d ON d.org_id=v.org_id AND d.id=v.document_id
        WHERE ${contextScope(scope)} ${documentSelection(scope)} AND v.id IN (${Prisma.join(usedVersions)})`);
      if (allowed.length !== usedVersions.length) {
        if (i.historical) throw new Error('replay_snapshot_unavailable');
        continue;
      }
    }
    empty.sources.push(...sources);
    empty.lessons.push(
      ...events.flatMap((e) => (e.detail.lessons as { id: string; revision: number }[]) ?? []),
    );
    empty.versions.push(...versions);
    empty.ids.push(r.id);
    const previousText = r.text;
    const clipped = i.profileSessionEnabled && previousText && previousText.length > 1500
      ? previousText.slice(0, 1150) + '\n…\n' + previousText.slice(-350)
      : previousText?.slice(0, 1500) ?? null;
    empty.history.push({ user: r.input?.slice(0, 1500) ?? null, assistant: clipped });
  }
  empty.lessons = [...new Map(empty.lessons.map((l) => [l.id, l])).values()];
  empty.sources = [...new Map(empty.sources.map((s) => [s.chunkId, s])).values()];
  empty.versions = [...new Set(empty.versions)];
  return empty;
}
