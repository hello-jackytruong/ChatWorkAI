import {requireChatbotSchema} from '../schema-readiness.js';
import {labelNames} from '../channel-context.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authMiddleware, requireActiveUser } from '../../auth/auth-middleware.js';
import { requireGrant } from '../../rbac/rbac-middleware.js';
import { check, field, found, rows, sql } from '../catalog/db.js';
import { viewer, verifyScope, type Viewer } from '../catalog/scope.js';
import { getAssistant, getAssistantRevision } from '../catalog/service.js';
import { assistantPolicy, evaluatePolicy, object, parseConfig, type PolicyContext, type BotConfig } from '../policy.js';
import { loadBot, readThread, scopedSql } from '../store.js';
import { prisma, tenantTransaction } from '../../../shared/database/prisma-client.js';
import { approveOperation } from './approval.js';
import { readQuota } from './quota.js';
import { authorizedRun, listHistoryConversations, listRuns, runDetail, stats } from './history.js';
import { runAssistant, defaultJudge } from './run.js';
import { steps, type RunInput, type RunRow } from './store.js';
import { criteria, evaluateRegression, type Expectation } from './regression.js';

const route = '/api/v1/chatbot';
const id = (r: FastifyRequest) => field((r.params as { id: string }).id, 160, true);
const body = (r: FastifyRequest) => object(r.body ?? {});
const query = (r: FastifyRequest) => r.query as Record<string, unknown>;
const admin = { preHandler: requireGrant('settings', 'edit') };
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
  const v = await viewer(r),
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
  const decision = evaluatePolicy(policy, ctx);
  const recheck = async () => {
    await verifyScope(await viewer(r), scope);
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
    ...(decision.decision === 'judge' ? { judge: { instructions: defaultJudge } } : {}),
    blockedReason: decision.decision === 'silent' ? decision.reason : undefined,
  });
  return runDetail(await viewer(r), result.id);
}
async function replay(r: FastifyRequest, v: Viewer, original: RunRow, b: Record<string, unknown>) {
  check(original.decision !== 'running', 'Lượt này đang chạy.', 409);
  const historical = b.revision !== 'current';
  check(!b.revision || ['current', 'original'].includes(String(b.revision)), 'Phiên bản không hợp lệ.');
  const recheck = async () => {
    await authorizedRun(await viewer(r), original.id);
    return true;
  };
  const events = await steps(v.orgId, original.id),
    gate = events.find((e) => e.kind === 'policy' && e.name === 'eligibility');
  const context = gate?.detail.context as (Omit<PolicyContext, 'now'> & { now: string }) | undefined;
  let decision: ReturnType<typeof evaluatePolicy> | undefined;
  let botConfig: BotConfig | undefined;
  let botRevision = original.botRevision ?? undefined,
    assistantId = original.assistantId;
  if (original.botId && (original.botRevision != null || !historical)) {
    const bot = await loadBot(scopedSql, v.orgId, original.botId);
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
    if (historical && bot?.assistantId === assistantId && bot.config.documentIds != null) {
      const allowed = bot.config.documentIds;
      botConfig.documentIds = (botConfig.documentIds ?? allowed).filter(id => allowed.includes(id));
    }
    const cfg = structuredClone(botConfig);
    if (context && gate?.detail.assumeAllowed)
      (context.group ? cfg.groups : cfg.people).push({
        accountId: context.accountId,
        chatId: context.chatId,
      });
    if (context) decision = evaluatePolicy(cfg, { ...context, now: new Date(context.now) });
    if (!historical && bot) {
      check(!original.accountId || bot.accountIds.includes(original.accountId), 'Nick Zalo không còn gắn với bot này.', 409);
      botRevision = bot.revision;
      assistantId = bot.assistantId;
    }
  }
  const result = await runAssistant({
    kind: 'replay',
    orgId: v.orgId,
    principalId: v.userId,
    assistantId,
    revisionId: historical ? (original.revisionId ?? undefined) : undefined,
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
  return runDetail(await viewer(r), result.id);
}

type RegressionCase = { id: string; expectation: Expectation; createdAt: Date };

export async function registerEngineRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler', requireActiveUser);
  app.addHook('preHandler',requireChatbotSchema);
  app.setErrorHandler((err: Error & { statusCode?: number }, _r, reply) => {
    if (err.statusCode && err.statusCode < 500)
      return reply.code(err.statusCode).send({ error: err.message });
    return reply.code(500).send({ error: 'Không thể hoàn thành yêu cầu.' });
  });
  app.addHook('onSend', async (_r, reply, value) => {
    reply.header('Cache-Control', 'private, no-store');
    return value;
  });
  app.get(route + '/runs', async (r) => listRuns(await viewer(r), query(r)));
  app.get(route + '/history/conversations', async (r) => listHistoryConversations(await viewer(r), query(r)));
  app.get(route + '/stats', async (r) => stats(await viewer(r), query(r)));
  for (const path of ['/runs/:id', '/runs/:id/steps'])
    app.get(route + path, async (r) => runDetail(await viewer(r), id(r)));
  app.post(route + '/bots/:id/try', admin, simulate);
  app.post(route + '/runs/:id/replay', async (r) => {
    const v = await viewer(r);
    return replay(r, v, await authorizedRun(v, id(r)), body(r));
  });
  app.post(route + '/runs/:id/operations/:operationId/approve', async (r) =>
    approveOperation(
      app,
      r,
      id(r),
      field((r.params as { operationId: string }).operationId, 160, true),
      body(r),
    ),
  );
  app.post(route + '/runs/:id/cases', async (r) => {
    const v = await viewer(r),
      original = await authorizedRun(v, id(r)),
      input = body(r);
    const expectation: Expectation = {};
    for (const key of criteria)
      if (input[key]) expectation[key] = field(input[key], 1000, true);
    check(Object.keys(expectation).length, 'Hãy nhập ít nhất một tiêu chí.');
    check(
      !expectation.expectedVerdict ||
        ['reply', 'silent', 'needs_staff'].includes(expectation.expectedVerdict),
      'Quyết định không hợp lệ.',
    );
    const key = randomUUID();
    await rows(sql`INSERT INTO chatbot_cases(id,org_id,run_id,principal_id,expectation)
      VALUES(${key},${v.orgId},${original.id},${v.userId},${JSON.stringify(expectation)}::jsonb) RETURNING id`);
    return { id: key, runId: original.id, expectation };
  });
  app.get(route + '/runs/:id/cases', async (r) => {
    const v = await viewer(r);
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
  app.post(route + '/runs/:id/cases/:caseId/run', async (r) => {
    const v = await viewer(r);
    const original = await authorizedRun(v, id(r));
    const caseId = field((r.params as { caseId: string }).caseId, 160, true);
    const saved = found((await rows<RegressionCase>(sql`SELECT id,expectation,created_at "createdAt" FROM chatbot_cases
      WHERE org_id=${v.orgId} AND run_id=${original.id} AND id=${caseId} AND principal_id=${v.userId}`))[0]);
    const run = await replay(r, v, original, { revision: 'current' });
    const result = evaluateRegression(saved.expectation, run);
    const detail = JSON.stringify({ caseId, ...result });
    const recorded = await scopedSql.$executeRaw`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
      SELECT org_id,id,'regression','check_case',${result.status},${detail}::jsonb FROM chatbot_runs
      WHERE org_id=${v.orgId} AND id=${run.id} AND principal_id=${v.userId}
        AND kind='replay' AND origin_id=${original.id} AND decision<>'running'`;
    check(recorded === 1, 'Chưa lưu được kết quả ca hồi quy.', 409);
    return { replayId: run.id, ...result };
  });
  app.get(route + '/assistants/:id/sessions', async (r) => {
    const v = await viewer(r);
    return {
      items:
        await rows<Session>(sql`SELECT id,assistant_id "assistantId",title,created_at "createdAt" FROM chatbot_sessions
      WHERE org_id=${v.orgId} AND principal_id=${v.userId} AND assistant_id=${id(r)} ORDER BY created_at DESC,id DESC LIMIT 100`),
    };
  });
  app.post(route + '/assistants/:id/sessions', async (r) => {
    const v = await viewer(r),
      agent = await getAssistant(v.orgId, id(r));
    check(!agent.archived && agent.publishedRevisionId, 'Chưa xuất bản trợ lý.');
    const key = randomUUID(),
      title = field(body(r).title, 160) || 'Cuộc trò chuyện mới';
    await rows(
      sql`INSERT INTO chatbot_sessions(id,org_id,principal_id,assistant_id,title) VALUES(${key},${v.orgId},${v.userId},${id(r)},${title}) RETURNING id`,
    );
    return session(v, key);
  });
  app.get(route + '/sessions/:id/messages', async (r) => {
    const v = await viewer(r),
      s = await session(v, id(r));
    const recent = await rows<{
      id: string;
    }>(sql`SELECT id FROM chatbot_runs WHERE org_id=${v.orgId} AND principal_id=${v.userId} AND session_id=${s.id}
      ORDER BY created_at DESC,id DESC LIMIT 60`);
    return { items: await Promise.all(recent.reverse().map((row) => runDetail(v, row.id))) };
  });
  app.post(route + '/sessions/:id/messages', async (r) => {
    const v = await viewer(r),
      s = await session(v, id(r));
    const recheck = async () => {
      await session(await viewer(r), s.id);
      return true;
    };
    const result = await runAssistant({
      orgId: v.orgId,
      kind: 'owner',
      principalId: v.userId,
      sessionId: s.id,
      assistantId: s.assistantId,
      permission: 'read_docs',
      text: field(body(r).text, 8000, true),
      recheck,
    });
    return runDetail(await viewer(r), result.id);
  });
  app.get(route + '/quota', admin, async (r) => readQuota(r.user!.orgId));
  app.put(route + '/quota', admin, async (r) => {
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
