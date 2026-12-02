import { CatalogError, check, field, found, rows, sql } from '../catalog/db.js';
import type { Viewer } from '../catalog/scope.js';
import { getAssistantRevision } from '../catalog/service.js';
import { accountPermission } from '../channel-context.js';
import { assistantPolicy, evaluatePolicy, parseConfig, type BotConfig, type PolicyContext } from '../policy.js';
import { loadBot, scopedSql } from '../store.js';
import { authorizedRun, runDetail } from './history.js';
import { intersectDocumentSelections, liveSourcePolicy } from './context.js';
import { defaultJudge, runAssistant } from './run.js';
import { steps, type RunInput, type RunRow } from './store.js';
import { evaluateRegression, type Expectation } from './regression.js';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';

export async function replayWritable(v: Viewer, origin: RunRow) {
  check(origin.kind !== 'draft_trial', 'Lượt thử bản nháp không dùng cho hồi quy đã xuất bản.', 409);
  if (origin.accountId)
    check(await accountPermission(scopedSql, v.orgId, v.userId, origin.accountId, 'chat'),
      'Cần quyền thao tác trên nick Zalo.', 403);
}

export async function replay(resolveViewer: () => Promise<Viewer>, original: RunRow,
  b: Record<string, unknown>, batchId?: string) {
  const v = await resolveViewer();
  check(original.kind !== 'draft_trial', 'Lượt thử bản nháp không dùng để chạy lại.', 409);
  check(original.decision !== 'running', 'Lượt này đang chạy.', 409);
  const historical = b.revision !== 'current';
  check(!b.revision || ['current', 'original'].includes(String(b.revision)), 'Phiên bản không hợp lệ.');
  const bot = original.botId ? await loadBot(scopedSql, v.orgId, original.botId) : undefined;
  const assistantId = historical ? original.assistantId : bot?.assistantId ?? original.assistantId;
  const location = { ...original, assistantId };
  const authorizedPolicy = await liveSourcePolicy(location);
  check(authorizedPolicy && (!bot ||
    (bot.revision === authorizedPolicy.botRevision && bot.assistantRevisionId === authorizedPolicy.revisionId)),
    'Phạm vi lượt gốc đã thay đổi.', 409);
  const recheck = async () => {
    try {
      const actor = await resolveViewer();
      if (batchId) await replayWritable(actor, original);
      await authorizedRun(actor, original.id);
      const current = await liveSourcePolicy(location);
      return current?.revisionId === authorizedPolicy.revisionId &&
        current.botRevision === authorizedPolicy.botRevision &&
        current.botPrincipalId === authorizedPolicy.botPrincipalId;
    } catch (err) {
      if (err instanceof CatalogError && err.statusCode < 500) return false;
      throw err;
    }
  };
  if (batchId) {
    await replayWritable(v, original);
    check(await recheck(), 'Phạm vi lượt gốc đã thay đổi.', 409);
    if (historical) check(original.revisionId, 'Không còn phiên bản trợ lý để mô phỏng.', 409);
  }
  const events = await steps(v.orgId, original.id),
    gate = events.find((e) => e.kind === 'policy' && e.name === 'eligibility');
  const recordedSelection = historical
    ? events.find(event => event.kind === 'context' && event.name === 'assistant')?.detail.documentSelection
    : null;
  const pinnedSelection = Array.isArray(recordedSelection) && recordedSelection.every(id => typeof id === 'string')
    ? recordedSelection : null;
  const context = gate?.detail.context as (Omit<PolicyContext, 'now'> & { now: string }) | undefined;
  let decision: ReturnType<typeof evaluatePolicy> | undefined;
  let botConfig: BotConfig | undefined;
  let botRevision = original.botRevision ?? undefined;
  if (original.botId && (original.botRevision != null || !historical)) {
    const snapshot = historical
      ? (
          await rows<{
            snapshot: { config: BotConfig };
          }>(sql`SELECT snapshot FROM chatbot_bot_revisions WHERE org_id=${v.orgId}
      AND bot_id=${original.botId} AND revision=${original.botRevision}`)
        )[0]?.snapshot
      : bot;
    check(snapshot, 'Không còn phiên bản bot để mô phỏng.', 409);
    botConfig = historical && original.revisionId
      ? assistantPolicy(parseConfig(snapshot.config), await getAssistantRevision(v.orgId, assistantId, original.revisionId))
      : structuredClone(snapshot.config);
    const cfg = structuredClone(botConfig);
    if (context && gate?.detail.assumeAllowed)
      (context.group ? cfg.groups : cfg.people).push({
        accountId: context.accountId,
        chatId: context.chatId,
      });
    if (context) decision = evaluatePolicy(cfg, { ...context, now: new Date(context.now) });
    if (!historical) botRevision = bot?.revision;
  }
  const result = await runAssistant({
    kind: 'replay',
    batchId,
    orgId: v.orgId,
    principalId: v.userId,
    assistantId,
    revisionId: historical ? (original.revisionId ?? undefined) : authorizedPolicy.revisionId,
    documentIds: intersectDocumentSelections(pinnedSelection, authorizedPolicy.scope.documentIds),
    botId: original.botId ?? undefined,
    botRevision,
    botConfig,
    accountId: original.accountId ?? undefined,
    threadId: original.threadId ?? undefined,
    originalThreadId: original.originalThreadId ?? undefined,
    permission: historical ? original.permission : decision?.permission ?? original.permission,
    triggerIds: original.triggerIds,
    pins: original.pins,
    text: original.input ?? undefined,
    blockedReason:
      decision?.decision === 'silent'
        ? decision.reason
        : !decision && gate?.status === 'silent'
          ? String(gate.detail.reason)
          : undefined,
    ...(decision?.decision === 'judge' || (!decision && events.some((e) => e.name === 'group_judge'))
      ? { judge: { instructions: defaultJudge } }
      : {}),
    ...(context ? { policyContext: { ...context, now: new Date(context.now) } } : {}),
    ...(gate?.detail.channel ? { channel: gate.detail.channel as NonNullable<RunInput['channel']> } : {}),
    historical,
    originId: original.id,
    mode: 'draft',
    recheck,
  });
  return result;
}

export type RegressionCase = { id: string; expectation: Expectation; createdAt: Date };

export async function regressionCase(v: Viewer, runId: string, caseId: string) {
  return found((await rows<RegressionCase>(sql`SELECT id,expectation,created_at "createdAt" FROM chatbot_cases
    WHERE org_id=${v.orgId} AND run_id=${runId} AND id=${caseId} AND principal_id=${v.userId}`))[0]);
}

export async function recordCaseResult(v: Viewer, original: RunRow, saved: RegressionCase, runId: string) {
  const run = await runDetail(v, runId);
  const result = evaluateRegression(saved.expectation, run);
  const detail = JSON.stringify({ caseId: saved.id, ...result });
  return tenantTransaction(async tx => {
    const base = sql`org_id=${v.orgId} AND id=${run.id} AND principal_id=${v.userId}
      AND kind='replay' AND origin_id=${original.id} AND decision<>'running'`;
    const target = (await rows(sql`SELECT id FROM chatbot_runs WHERE ${base} FOR UPDATE`, tx))[0];
    check(target, 'Chưa lưu được kết quả ca hồi quy.', 409);
    const [prior] = await rows<{ status: string; checks: typeof result.checks }>(sql`
      SELECT status,detail->'checks' checks FROM chatbot_steps WHERE org_id=${v.orgId} AND run_id=${run.id}
        AND kind='regression' AND name='check_case' AND detail->>'caseId'=${saved.id} LIMIT 1`, tx);
    if (prior) return { replayId: run.id, ...prior };
    await tx.$executeRaw`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
      VALUES(${v.orgId},${run.id},'regression','check_case',${result.status},${detail}::jsonb)`;
    return { replayId: run.id, ...result };
  });
}
