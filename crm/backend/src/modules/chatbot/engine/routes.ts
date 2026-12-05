import {requireChatbotSchema} from '../schema-readiness.js';
import {labelNames} from '../channel-context.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authMiddleware } from '../../auth/auth-middleware.js';
import { requireGrant } from '../../rbac/rbac-middleware.js';
import { CatalogError, check, field, found, rows, sql } from '../catalog/db.js';
import { viewer, verifyScope, type Viewer } from '../catalog/scope.js';
import { getAssistant } from '../catalog/service.js';
import { evaluatePolicy, object, type PolicyContext } from '../policy.js';
import { loadBot, readThread, scopedSql } from '../store.js';
import { prisma, tenantTransaction } from '../../../shared/database/prisma-client.js';
import { approveOperation } from './approval.js';
import { readQuota } from './quota.js';
import { authorizedRun, listHistoryConversations, listRuns, privateSessionMessage, runDetail, stats } from './history.js';
import { runAssistant } from './run.js';
import { criteria, type Expectation } from './regression.js';
import { compareRuns, runSummary, runTrace } from './history-projection.js';
import { recordCaseResult, regressionCase, replay, replayWritable, type RegressionCase } from './replay.js';
import { authorizeDraftTrial } from './draft-trial.js';
import { openWorkspaceMcp } from '../../mcp-auth/workspace-internal.js';
import { recordedDraftTrial } from './draft-trial-snapshot.js';
import { enqueueDraftTrial, enqueueReplayOperation, readReplayOperation } from './replay-operations.js';
import { previewIndex, sendMediaPreview } from '../catalog/media-preview.js';
import { evidenceAvailable, runSourcePolicy, scopeFor } from './context.js';
import { steps } from './store.js';

const route = '/api/v1/chatbot';
const id = (r: FastifyRequest) => field((r.params as { id: string }).id, 160, true);
const body = (r: FastifyRequest) => object(r.body ?? {});
const query = (r: FastifyRequest) => r.query as Record<string, unknown>;
const history = { preHandler: requireGrant('chatbot_history', 'access') };
const assistant = { preHandler: requireGrant('chatbot_agent', 'access') };
const useAi = requireGrant('ai', 'access');
const simulateBot = { preHandler: [requireGrant('chatbot', 'edit'), history.preHandler, useAi] };
const quotaRead = { preHandler: requireGrant('chatbot', 'access') };
const quotaWrite = { preHandler: requireGrant('chatbot', 'edit') };
const historyView = (request: FastifyRequest) => viewer(request, ['chatbot_history', 'access']);
const assistantView = (request: FastifyRequest) => viewer(request, ['chatbot_agent', 'access']);
type Session = { id: string; assistantId: string; title: string; createdAt: Date };
async function session(v: Viewer, key: string) {
  return found(
    (
      await rows<Session>(sql`SELECT id,assistant_id "assistantId",title,created_at "createdAt" FROM chatbot_sessions
    WHERE org_id=${v.orgId} AND principal_id=${v.userId} AND id=${key}`)
    )[0],
  );
}
async function simulate(r: FastifyRequest) {
  const v = await historyView(r),
    b = body(r),
    bot = found(await loadBot(scopedSql, v.orgId, id(r)));
  const scope = await verifyScope(v, { accountId: field(b.accountId, 160, true), threadId: b.threadId });
  check(scope.accountId && bot.accountIds.includes(scope.accountId), 'Nick chưa liên kết với bot này.');
  const accountId = scope.accountId;
  const conv = scope.threadId
    ? found(
        await prisma.conversation.findFirst({
          where: {
            orgId: v.orgId,
            id: scope.threadId,
            zaloAccountId: accountId,
            isVirtual: false,
            deletedAt: null,
          },
          select: { externalThreadId: true, threadType: true },
        }),
      )
    : null;
  const chatId = conv?.externalThreadId ?? 'simulation';
  const group = conv ? conv.threadType === 'group' : b.group === true;
  const policy = structuredClone(bot.config);
  if (b.assumeAllowed === true) (group ? policy.groups : policy.people).push({ accountId, chatId });
  const org = await prisma.organization.findUniqueOrThrow({
    where: { id: v.orgId },
    select: { timezone: true },
  });
  const now = b.now === undefined ? new Date() : new Date(field(b.now, 40, true));
  check(!isNaN(+now), 'Thời gian không hợp lệ.');
  const labels =
    policy.skipLabels.length && conv
      ? await labelNames(scopedSql, v.orgId, accountId, chatId)
      : [];
  const thread = conv ? await readThread(scopedSql, v.orgId, scope.threadId!) : null;
  const ctx: PolicyContext = {
    accountId,
    chatId,
    group,
    mentioned: b.mentioned === true,
    labels,
    now,
    timezone: org.timezone,
    enabled: true,
    mode: thread?.override ?? (bot.mode === 'human' ? 'draft' : bot.mode),
    hold: !!thread?.holdUntil && thread.holdUntil > now,
  };
  const decision = evaluatePolicy(policy, ctx, bot.customerProfiles);
  const recheck = async () => {
    const live = await viewer(r, ['chatbot', 'edit'], ['chatbot_history', 'access'], ['ai', 'access']);
    await verifyScope(live, scope);
    const current = await loadBot(scopedSql, v.orgId, bot.id);
    if (current?.revision !== bot.revision || current.assistantRevisionId !== bot.assistantRevisionId || !current.accountIds.includes(accountId)) return false;
    if (
      scope.threadId &&
      !(await prisma.conversation.count({
        where: {
          id: scope.threadId,
          orgId: v.orgId,
          zaloAccountId: accountId,
          deletedAt: null,
          isVirtual: false,
        },
      }))
    )
      return false;
    return true;
  };
  const result = await runAssistant({
    kind: 'simulation',
    orgId: v.orgId,
    principalId: v.userId,
    assistantId: bot.assistantId,
    revisionId: bot.assistantRevisionId ?? undefined,
    botId: bot.id,
    botRevision: bot.revision,
    botConfig: bot.config,
    accountId,
    threadId: scope.threadId ?? undefined,
    text: field(b.text, 8000, true),
    permission: decision.permission,
    mode: 'draft',
    recheck,
    policyContext: ctx,
    assumeAllowed: b.assumeAllowed === true,
    assumptions: [
      ...(!bot.enabled ? ['bot_enabled'] : []),
      ...(bot.mode === 'human' && !thread?.override ? ['draft_mode'] : []),
      ...(!conv ? ['synthetic_conversation'] : []),
      ...(b.now ? ['simulated_clock'] : []),
      ...(b.mentioned ? ['simulated_mention'] : []),
    ],
    ...(decision.decision === 'judge' ? { judge: {} } : {}),
    blockedReason: decision.decision === 'silent' ? decision.reason : undefined,
  });
  return runDetail(await historyView(r), result.id);
}
export async function registerEngineRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler',requireChatbotSchema);
  app.setErrorHandler((err: Error & { statusCode?: number }, _r, reply) => {
    if (err instanceof CatalogError) return reply.code(err.statusCode).send({ error: err.message });
    if (err.statusCode && err.statusCode < 500)
      return reply.code(err.statusCode).send({ error: err.message });
    return reply.code(500).send({ error: 'Không thể hoàn thành yêu cầu.' });
  });
  app.addHook('onSend', async (_r, reply, value) => {
    reply.header('Cache-Control', 'private, no-store');
    return value;
  });
  app.get(route + '/runs', history, async (r) => {
    const filters = query(r);
    if (r.headers['x-zalocrm-mcp-client'] === 'stdio' || r.headers['x-zalocrm-mcp-credential'] !== undefined)
      return listRuns(await historyView(r), { ...filters, transcript: undefined });
    return listRuns(await historyView(r), filters);
  });
  app.get(route + '/history/conversations', async (r) => listHistoryConversations(await historyView(r), query(r)));
  app.get(route + '/stats', async (r) => stats(await historyView(r), query(r)));
  for (const path of ['/runs/:id', '/runs/:id/steps'])
    app.get(route + path, history, async (r) => runDetail(await historyView(r), id(r)));
  app.get(route + '/runs/:id/summary', history, async (r) => runSummary(await historyView(r), id(r)));
  app.get(route + '/runs/:id/media/:index', history, async (r, reply) => {
    const v = await historyView(r);
    const run = await authorizedRun(v, id(r));
    const item = found(run.replyPlan?.media?.[previewIndex((r.params as { index: string }).index)]);
    await verifyScope(v, { accountId: run.accountId, threadId: run.threadId });
    const policy = found(await runSourcePolicy(run));
    check(await evidenceAvailable(run, true, policy.scope), 'Nguồn của tư liệu không còn khả dụng.', 404);
    const eligibility = run.threadId ? undefined :
      (await steps(v.orgId, run.id)).find(step => step.kind === 'policy' && step.name === 'eligibility');
    const context = eligibility?.detail.context as Partial<PolicyContext> | undefined;
    return sendMediaPreview(reply, v, { ...scopeFor(run), group: context?.group }, item);
  });
  app.get(route + '/runs/:id/trace', history, async (r) => runTrace(await historyView(r), id(r), query(r)));
  app.get(route + '/runs/:id/compare', history, async (r) =>
    compareRuns(await historyView(r), id(r), field(query(r).otherRunId, 160, true)));
  app.get(route + '/replay-operations/:id', history, async (r) => readReplayOperation(await historyView(r), id(r)));
  app.post(route + '/runs/:id/replay-operations', { preHandler: [history.preHandler, useAi] }, async (r, reply) => {
    const outcome = await enqueueReplayOperation(r, await viewer(r, ['chatbot_history', 'access'], ['ai', 'access']), id(r), null, body(r));
    return reply.code(outcome.status === 'accepted' ? 202 : 200).send(outcome);
  });
  app.post(route + '/runs/:id/cases/:caseId/replay-operations', { preHandler: [history.preHandler, useAi] }, async (r, reply) => {
    const caseId = field((r.params as { caseId: string }).caseId, 160, true);
    const outcome = await enqueueReplayOperation(r, await viewer(r, ['chatbot_history', 'access'], ['ai', 'access']), id(r), caseId, body(r));
    return reply.code(outcome.status === 'accepted' ? 202 : 200).send(outcome);
  });
  app.post(route + '/bots/:id/draft-replay-operations', simulateBot, async (r, reply) => {
    const outcome = await enqueueDraftTrial(r, await viewer(r, ['chatbot_history', 'access'], ['chatbot', 'edit'], ['ai', 'access']), id(r), body(r));
    return reply.code(outcome.status === 'accepted' ? 202 : 200).send(outcome);
  });
  app.get(route + '/draft-replay-operations/:id', simulateBot, async r =>
    readReplayOperation(await historyView(r), id(r), true));
  app.get(route + '/draft-replay-runs/:id/trace', simulateBot, async r => {
    const v = await viewer(r, ['chatbot_history', 'access'], ['chatbot', 'edit']);
    const run = await authorizedRun(v, id(r), true);
    const trial = found(await recordedDraftTrial(run));
    await authorizeDraftTrial(v, await authorizedRun(v, found(run.originId)), trial.botId);
    return { ...await runTrace(v, run.id, query(r), true), draftRevision: trial.draftRevision };
  });
  app.get(route + '/draft-replay-runs/:id/media/:index', simulateBot, async (r, reply) => {
    const v = await viewer(r, ['chatbot_history', 'access'], ['chatbot', 'edit']);
    const run = await authorizedRun(v, id(r), true);
    const trial = found(await recordedDraftTrial(run));
    await authorizeDraftTrial(v, await authorizedRun(v, found(run.originId)), trial.botId);
    const item = found(run.replyPlan?.media?.[previewIndex((r.params as { index: string }).index)]);
    const policy = found(await runSourcePolicy(run));
    check(await evidenceAvailable(run, true, policy.scope), 'Nguồn của tư liệu không còn khả dụng.', 404);
    return sendMediaPreview(reply, v, { ...scopeFor(run), group: trial.context.group }, item);
  });
  app.post(route + '/bots/:id/try', simulateBot, simulate);
  app.post(route + '/runs/:id/replay', { preHandler: [history.preHandler, useAi] }, async (r) => {
    const v = await historyView(r);
    const result = await replay(() => viewer(r, ['chatbot_history', 'access'], ['ai', 'access']), await authorizedRun(v, id(r)), body(r));
    return runDetail(await historyView(r), result.id);
  });
  app.get(route + '/runs/:id/proposals', async r => {
    const v = await historyView(r);
    if (v.patNickScope) {
      const run = await authorizedRun(v, id(r));
      return { items: await rows(sql`SELECT id,tool,status,approved_by "approvedBy" FROM chatbot_operations
        WHERE org_id=${v.orgId} AND run_id=${run.id} ORDER BY created_at,id`) };
    }
    const run = await runDetail(v, id(r));
    return { items: run.operations };
  });
  app.post(route + '/runs/:id/operations/:operationId/approve', {
    preHandler: [history.preHandler, requireGrant('chatbot_approval', 'access')],
  }, async (r) =>
    approveOperation(
      app,
      r,
      id(r),
      field((r.params as { operationId: string }).operationId, 160, true),
      body(r),
    ),
  );
  app.post(route + '/runs/:id/cases', history, async (r) => {
    const v = await historyView(r),
      original = await authorizedRun(v, id(r)),
      input = body(r);
    await replayWritable(v, original);
    const expectation: Expectation = {};
    for (const key of criteria)
      if (input[key] != null && input[key] !== '') expectation[key] = field(input[key], 1000, true);
    check(Object.keys(expectation).length, 'Hãy nhập ít nhất một tiêu chí.');
    check(
      !expectation.expectedVerdict ||
        ['reply', 'silent', 'needs_staff'].includes(expectation.expectedVerdict),
      'Quyết định không hợp lệ.',
    );
    if (expectation.expectedMessageCount)
      check(/^(?:[0-9]|10)$/.test(expectation.expectedMessageCount), 'Số tin mong đợi phải từ 0 đến 10.');
    if (expectation.expectedReaction)
      check(['none','heart','like'].includes(expectation.expectedReaction), 'Cảm xúc mong đợi không hợp lệ.');
    if (expectation.expectedReactionTarget)
      check(/^(?:[1-9]|[1-3][0-9]|40)$/.test(expectation.expectedReactionTarget), 'Thứ tự tin đích phải từ 1 đến 40.');
    if (expectation.expectedMediaCount)
      check(/^[0-6]$/.test(expectation.expectedMediaCount), 'Số tư liệu mong đợi phải từ 0 đến 6.');
    const key = randomUUID();
    await rows(sql`INSERT INTO chatbot_cases(id,org_id,run_id,principal_id,expectation)
      VALUES(${key},${v.orgId},${original.id},${v.userId},${JSON.stringify(expectation)}::jsonb) RETURNING id`);
    return { id: key, runId: original.id, expectation };
  });
  app.get(route + '/runs/:id/cases', history, async (r) => {
    const v = await historyView(r);
    const original = await authorizedRun(v, id(r));
    return { items: await rows<RegressionCase>(sql`SELECT c.id,c.expectation,c.created_at "createdAt",last_evaluation.result
      FROM chatbot_cases c
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object('replayId',r.id,'status',s.status,'checks',s.detail->'checks') AS result
        FROM chatbot_runs r JOIN chatbot_steps s ON s.org_id=r.org_id AND s.run_id=r.id
        WHERE r.org_id=c.org_id AND r.principal_id=c.principal_id AND r.origin_id=c.run_id AND r.kind='replay'
          AND s.kind='regression' AND s.name='check_case' AND s.detail->>'caseId'=c.id
        ORDER BY s.created_at DESC,s.id DESC LIMIT 1
      ) last_evaluation ON TRUE
      WHERE c.org_id=${v.orgId} AND c.run_id=${original.id} AND c.principal_id=${v.userId}
      ORDER BY c.created_at DESC,c.id DESC LIMIT 50`) };
  });
  app.post(route + '/runs/:id/cases/:caseId/run', { preHandler: [history.preHandler, useAi] }, async (r) => {
    const v = await historyView(r);
    const original = await authorizedRun(v, id(r));
    const caseId = field((r.params as { caseId: string }).caseId, 160, true);
    const saved = await regressionCase(v, original.id, caseId);
    const run = await replay(() => viewer(r, ['chatbot_history', 'access'], ['ai', 'access']), original, { revision: 'current' });
    return recordCaseResult(await viewer(r), original, saved, run.id);
  });
  app.get(route + '/assistants/:id/sessions', assistant, async (r) => {
    const v = await assistantView(r);
    return {
      items:
        await rows<Session>(sql`SELECT id,assistant_id "assistantId",title,created_at "createdAt" FROM chatbot_sessions
      WHERE org_id=${v.orgId} AND principal_id=${v.userId} AND assistant_id=${id(r)} ORDER BY created_at DESC,id DESC LIMIT 100`),
    };
  });
  app.post(route + '/assistants/:id/sessions', assistant, async (r) => {
    const v = await assistantView(r),
      agent = await getAssistant(v.orgId, id(r));
    check(!agent.archived && agent.publishedRevisionId, 'Chưa xuất bản trợ lý.');
    const key = randomUUID(),
      title = field(body(r).title, 160) || 'Cuộc trò chuyện mới';
    await rows(
      sql`INSERT INTO chatbot_sessions(id,org_id,principal_id,assistant_id,title) VALUES(${key},${v.orgId},${v.userId},${id(r)},${title}) RETURNING id`,
    );
    return session(v, key);
  });
  app.get(route + '/sessions/:id/messages', assistant, async (r) => {
    const v = await assistantView(r),
      s = await session(v, id(r));
    const recent = await rows<{
      id: string;
    }>(sql`SELECT id FROM chatbot_runs WHERE org_id=${v.orgId} AND principal_id=${v.userId} AND session_id=${s.id}
      ORDER BY created_at DESC,id DESC LIMIT 60`);
    const project = v.patNickScope ? privateSessionMessage : runDetail;
    return { items: await Promise.all(recent.reverse().map((row) => project(v, row.id))) };
  });
  app.post(route + '/sessions/:id/messages', { preHandler: [assistant.preHandler, useAi] }, async (r) => {
    const v = await assistantView(r),
      s = await session(v, id(r));
    const recheck = async () => {
      await session(await viewer(r, ['chatbot_agent', 'access'], ['ai', 'access']), s.id);
      return true;
    };
    const { tv, sid } = r.user;
    const actor = { id: v.userId, orgId: v.orgId, tv, sid };
    const result = await runAssistant({
      orgId: v.orgId,
      kind: 'owner',
      profileSessionEnabled: !r.mcpProvenance,
      principalId: v.userId,
      sessionId: s.id,
      assistantId: s.assistantId,
      permission: 'read_docs',
      text: field(body(r).text, 8000, true),
      recheck,
      ...(tv !== undefined && sid && { workspaceMcp: {
        tv, sid, open: (runId, toolIds, allowWrites) => openWorkspaceMcp(app, actor, runId, toolIds, allowWrites),
      } }),
    });
    return runDetail(await assistantView(r), result.id);
  });
  app.get(route + '/quota', quotaRead, async (r) => readQuota(r.user!.orgId));
  app.put(route + '/quota', quotaWrite, async (r) => {
    const n = body(r).botDaily,
      org = r.user!.orgId;
    check(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 100000, 'Hạn mức không hợp lệ.');
    await tenantTransaction(
      (tx) => tx.$executeRaw`INSERT INTO chatbot_quota_limits(org_id,bot_daily) VALUES(${org},${n})
      ON CONFLICT(org_id) DO UPDATE SET bot_daily=excluded.bot_daily`,
    );
    return readQuota(org);
  });
}
