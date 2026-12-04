import { captureDocumentVersions, getLessonInstructions } from '../catalog/knowledge.js';
import { check, found, type Tx } from '../catalog/db.js';
import { manage, verifyScope, type Viewer } from '../catalog/scope.js';
import { savedAssistantDraft } from '../catalog/service.js';
import { accountPermission, contextFor, labelNames } from '../channel-context.js';
import { assistantPolicy, evaluatePolicy, type PolicyContext } from '../policy.js';
import { loadBot, readThread, scopedSql } from '../store.js';
import { draftScope, type DraftTrialSnapshot } from './draft-trial-snapshot.js';
import { authorizedRun } from './history.js';
import { runAssistant } from './run.js';
import { steps, type RunRow } from './store.js';

export async function authorizeDraftTrial(v: Viewer, origin: RunRow, botId: string, tx?: Tx) {
  manage(v);
  check(origin.kind === 'customer' && origin.decision !== 'running' &&
    origin.botId === botId && origin.accountId && origin.threadId, 'Không tìm thấy lượt khách của bot.', 404);
  const db = tx ?? scopedSql;
  const bot = found(await loadBot(db, v.orgId, botId, false, true));
  check(bot.assistantId === origin.assistantId && bot.accountIds.includes(origin.accountId), 'Phạm vi bot đã thay đổi.', 409);
  check(!v.patNickScope || bot.accountIds.every(id => v.patNickScope?.includes(id)), 'Không tìm thấy bot.', 404);
  await verifyScope(v, { accountId: origin.accountId, threadId: origin.threadId, assistantId: bot.assistantId }, tx);
  check(await accountPermission(db, v.orgId, v.userId, origin.accountId, 'admin'), 'Cần quyền quản lý nick.', 403);
  return { bot, accountId: origin.accountId, threadId: origin.threadId };
}

export async function captureDraftTrial(v: Viewer, origin: RunRow, botId: string,
  expectedRevision: unknown, tx: Tx): Promise<DraftTrialSnapshot> {
  const { bot, accountId, threadId } = await authorizeDraftTrial(v, origin, botId, tx);
  const assistant = await savedAssistantDraft(v, bot.assistantId, expectedRevision, tx);
  const config = assistantPolicy(bot.config, assistant.draft);
  const conversation = found(await contextFor(tx, v.orgId, accountId, threadId));
  check(!conversation.deleted && !conversation.archived && conversation.external, 'Hội thoại không khả dụng.', 404);
  const [thread, labels] = await Promise.all([
    readThread(tx, v.orgId, threadId),
    config.skipLabels.length ? labelNames(tx, v.orgId, accountId, conversation.external) : [],
  ]);
  const event = (await steps(v.orgId, origin.id)).find(step => step.kind === 'policy' && step.name === 'eligibility');
  const recorded = event?.detail.context as Partial<PolicyContext> | undefined;
  const now = new Date();
  const scope = {
    orgId: v.orgId, assistantId: bot.assistantId, accountId, threadId,
    originalThreadId: origin.originalThreadId, documentIds: config.documentIds,
  };
  const [documentVersions, methods, policies] = await Promise.all([
    captureDocumentVersions(scope, tx), getLessonInstructions(scope, 'method', tx), getLessonInstructions(scope, 'policy', tx),
  ]);
  return {
    ...assistant, botId, botRevision: bot.revision, assistantId: bot.assistantId, config, documentVersions,
    lessonVersions: [...methods, ...policies].map(({ id, revision }) => ({ id, revision })),
    context: { accountId, chatId: conversation.external, group: conversation.group, mentioned: recorded?.mentioned === true,
      labels, timezone: conversation.timezone, now: now.toISOString(), enabled: true,
      mode: thread?.override ?? (bot.mode === 'human' ? 'draft' : bot.mode),
      hold: !!thread?.holdUntil && thread.holdUntil > now },
  };
}

export async function executeDraftTrial(resolveViewer: () => Promise<Viewer>, origin: RunRow, snapshot: DraftTrialSnapshot, batchId: string) {
  const v = await resolveViewer();
  const { bot, accountId, threadId } = await authorizeDraftTrial(v, origin, snapshot.botId);
  check(bot.assistantId === snapshot.assistantId, 'Phạm vi bot đã thay đổi.', 409);
  if (v.patNickScope) check(bot.revision === snapshot.botRevision, 'Phiên bản bot đã thay đổi.', 409);
  const context = { ...snapshot.context, now: new Date(snapshot.context.now) };
  const decision = evaluatePolicy(snapshot.config, context, snapshot.draft.customerProfiles === true);
  const recheck = async () => {
    try {
      const actor = await resolveViewer();
      const original = await authorizedRun(actor, origin.id);
      const current = await authorizeDraftTrial(actor, original, snapshot.botId);
      return current.bot.assistantId === snapshot.assistantId &&
        (!actor.patNickScope || current.bot.revision === snapshot.botRevision);
    } catch {
      return false;
    }
  };
  return runAssistant({
    kind: 'draft_trial', batchId, orgId: v.orgId, principalId: v.userId, assistantId: snapshot.assistantId,
    draftTrial: snapshot, botId: bot.id, botRevision: snapshot.botRevision, botConfig: snapshot.config,
    documentIds: draftScope(origin, snapshot).documentIds, accountId, threadId,
    originalThreadId: origin.originalThreadId ?? undefined, triggerIds: origin.triggerIds, pins: origin.pins,
    permission: decision.permission, mode: 'draft', recheck, policyContext: context, originId: origin.id,
    blockedReason: decision.decision === 'silent' ? decision.reason : undefined,
    ...(decision.decision === 'judge' ? { judge: {} } : {}),
  });
}
