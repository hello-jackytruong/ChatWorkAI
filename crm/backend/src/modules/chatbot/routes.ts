import { confirmMcpEffect, mcpRequest } from './mcp-confirmation.js';
import { writeEffectFailure } from '../mcp-auth/workspace-writes.js';
import {requireChatbotSchema} from './schema-readiness.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Prisma } from '@prisma/client';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { access as accountScope, chatbotPatNickScope, viewer, verifyScope } from './catalog/scope.js';
import { accountPermission, actorHasGrants, approvalSession, approverCanDispatch, workerCanAct } from './channel-context.js';
import type { Action } from '../rbac/permission-types.js';
import { zaloPool } from '../zalo/zalo-pool.js';
import { buildPrivacyContext, canSeeConversationContent } from '../privacy/redact.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { BotError, integer, object, parseConfig, parseMode, validateChange, word, type AssistantResources } from './policy.js';
import {
  scopedSql,
  binding,
  humanAction,
  inaccessible,
  invalidate,
  loadBot,
  listBots,
  missing,
  readThread,
  runtimeOn,
  sendsOn,
  stale,
  threadFor,
  transaction,
  type Bot,
  type Db,
} from './store.js';

import { approvedReplyGrounded } from './engine/context.js';
import { runEvidenceAvailable } from './engine/history.js';
import { staffReplyAvailable } from './assistance.js';
import { eligibleReactionTargets } from './delivery-reaction.js';
import { enqueueReplyPlan } from './reply-queue.js';
import { defaultReplyBehavior, parseApprovedReplyPlan, type ReplyMedia, type ReplyPlan } from './reply-behavior.js';
import { matchingReceipts, reconcileDelivery, recoverMediaItem } from './reconciliation.js';
import { isMediaAction, type MediaReceipt } from './delivery-media.js';
import { wakeAccount } from './wakeup.js';
import { previewIndex, sendMediaPreview } from './catalog/media-preview.js';
import { resolvePublishedMedia } from './catalog/media.js';

const prefix = '/api/v1/chatbot';
const paramId = (r: FastifyRequest) => word((r.params as { id: string }).id);
const botGrant = (action: Action = 'access') => ({ preHandler: requireGrant('chatbot', action) });
const inbox = { preHandler: [requireGrant('chatbot', 'access'), requireGrant('conversation', 'access')] };
const inboxChange = { preHandler: [...inbox.preHandler, requireGrant('conversation', 'edit')] };
const approve = { preHandler: [...inboxChange.preHandler, requireGrant('chatbot_approval', 'access')] };
async function dutyScope(request: FastifyRequest) {
  const v = await viewer(request, ['chatbot', 'access']);
  const accounts = await scopedSql.$queryRaw<{ account_id: string }[]>`
    SELECT d.account_id FROM (SELECT id AS account_id, org_id FROM zalo_accounts) d
    WHERE ${accountScope(v)}
  `;
  return accounts.map(account => account.account_id);
}
async function access(
  req: FastifyRequest,
  ids: string[],
  action: 'admin' | 'chat' | 'read',
  db: Db = scopedSql,
) {
  const patScope = chatbotPatNickScope(req);
  if (patScope && (!ids.length || ids.some(id => !patScope.includes(id)))) missing();
  if (!ids.length) return;
  const u = req.user!;
  const owned = await db.$queryRaw<{ id: string; ownerUserId: string | null; privacyMode: string }[]>`
    SELECT id,owner_user_id "ownerUserId",privacy_mode "privacyMode" FROM zalo_accounts WHERE org_id=${u.orgId}
    AND archived_at IS NULL AND id IN (${Prisma.join(ids)})`;
  if (owned.length !== ids.length) missing();
  if (mcpRequest(req)) {
    const privacy = await buildPrivacyContext(req);
    if (owned.some(({ ownerUserId, privacyMode }) =>
      !canSeeConversationContent({ zaloAccount: { ownerUserId: ownerUserId ?? '', privacyMode } }, privacy))) missing();
  }
  for (const id of ids) if (!(await accountPermission(db, u.orgId, u.id, id, action))) inaccessible();
}
function mediaIndex(value: unknown) {
  const index = integer(value, 3);
  if (index === null) throw new BotError('Chọn mục tư liệu cần xác minh.');
  return index;
}
async function conversation(req: FastifyRequest, id: string, action: 'chat' | 'read') {
  const row = await prisma.conversation.findFirst({
    where: { id, orgId: req.user!.orgId, deletedAt: null, isVirtual: false },
    select: {
      id: true,
      externalThreadId: true,
      zaloAccountId: true,
      threadType: true,
      zaloAccount: { select: { ownerUserId: true, privacyMode: true } },
    },
  });
  if (!row?.externalThreadId) missing();
  await access(req, [row.zaloAccountId], action);
  if (!canSeeConversationContent(row, await buildPrivacyContext(req))) inaccessible();
  return { ...row, externalThreadId: row.externalThreadId! };
}
async function snapshot(tx: Db, bot: Bot) {
  await tx.$executeRaw`INSERT INTO chatbot_bot_revisions(org_id,bot_id,revision,snapshot) VALUES(${bot.orgId},${bot.id},${bot.revision},${JSON.stringify(bot)}::jsonb)`;
}
function ids(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 40)
    throw new BotError('Chọn từ 1 đến 40 tài khoản.');
  return [...new Set(raw.map((v) => word(v)))].sort();
}
export async function registerBotRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler',requireChatbotSchema);
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(prefix + '/accounts', botGrant(), async (req) => {
    const u = req.user!,
      accessibleIds = await dutyScope(req);
    if (!accessibleIds.length)
      return { accounts: [], runtimeEnabled: runtimeOn(), liveSendEnabled: sendsOn() };
    const accounts =
      await scopedSql.$queryRaw`SELECT a.id,a.display_name AS name,a.status,b.bot_id AS "boundBotId" FROM zalo_accounts a
       LEFT JOIN LATERAL (SELECT x.bot_id FROM chatbot_bindings x
         WHERE x.org_id=a.org_id AND x.account_id=a.id ORDER BY x.bot_id LIMIT 1) b ON true
       WHERE a.org_id=${u.orgId} AND a.archived_at IS NULL AND a.id IN (${Prisma.join(accessibleIds)}) ORDER BY a.display_name,a.id`;
    return { accounts, runtimeEnabled: runtimeOn(), liveSendEnabled: sendsOn() };
  });
  app.get(prefix + '/bots', botGrant(), async (req) => {
    const bots = await listBots(scopedSql, req.user!.orgId, await dutyScope(req), chatbotPatNickScope(req) !== undefined);
    return { bots };
  });
  app.get(prefix + '/bots/:id', botGrant(), async (req) => {
    const bot = await loadBot(scopedSql, req.user!.orgId, paramId(req));
    if (!bot) missing();
    await access(req, bot.accountIds, 'admin');
    return { bot: chatbotPatNickScope(req) ? { ...bot, config: {
      ...bot.config, documentIds: undefined, toolIds: undefined,
    } } : bot };
  });
  app.get(prefix + '/bot-options', botGrant(), async (req) => {
    const q = object(req.query), u = req.user!;
    const accounts = typeof q.accounts === 'string' && q.accounts ? ids(q.accounts.split(',')) : [];
    await access(req, accounts, 'admin');
    const v = await viewer(req, ['chatbot', 'access']);
    const labels = accounts.length ? await scopedSql.$queryRaw`
      SELECT DISTINCT d.text AS name
      FROM (SELECT org_id,zalo_account_id AS account_id,text,synced_at FROM zalo_labels) d
      WHERE ${accountScope(v)} AND d.account_id IN (${Prisma.join(accounts)})
      AND d.text<>'' AND d.synced_at>now()-interval '24 hours' ORDER BY name` : [];
    return { labels };
  });
  async function save(req: FastifyRequest, creating: boolean) {
    const u = req.user!,
      body = object(req.body),
      id = creating ? randomUUID() : paramId(req);
    const v = await viewer(req, ['chatbot', creating ? 'create' : 'edit']);
    return transaction(u.orgId, async (tx) => {
      const old = creating ? undefined : await loadBot(tx, u.orgId, id, true, true);
      if (!creating && !old) missing();
      if (old && old.revision !== body.expectedRevision) stale();
      const patScope = chatbotPatNickScope(req);
      const accountIds = ids(body.accountIds ?? old?.accountIds);
      const affected = [...new Set([...accountIds, ...(old?.accountIds ?? [])])];
      await access(req, affected, 'admin', tx);
      if (patScope && old?.enabled) throw new BotError('Tạm dừng bot hoặc đổi cấu hình trong CRM.', 403);
      for (const accountId of affected) await verifyScope(v, { accountId }, tx);
      const name = word(body.name ?? old?.name),
        assistant = word(body.assistantId ?? old?.assistantId);
      const mode = parseMode(body.mode ?? old?.mode);
      if (!await actorHasGrants(tx, u.orgId, u.id, [['chatbot', creating ? 'create' : 'edit']])) inaccessible();
      if (mode === 'auto' && !await actorHasGrants(tx, u.orgId, u.id, [['chatbot_auto', 'access']])) inaccessible();
      const changes = body.config === undefined ? {} : object(body.config);
      if (['permission', 'documentIds', 'toolIds', 'mcpToolIds', 'toolAllowlist'].some(key => key in changes))
        throw new BotError('Thiết lập quyền, tài liệu và công cụ trong Trợ lý của tổ chức.');
      const sameAssistant = old?.assistantId === assistant;
      const settings: Record<string, unknown> = {
        ...(old?.config ?? {}),
        ...(sameAssistant ? {} : { permission: 'suggest', documentIds: [], toolIds: [] }),
        ...changes,
      };
      if (Object.hasOwn(changes, 'replyBehavior')) {
        const update = object(changes.replyBehavior);
        const prior = old?.config.replyBehavior ?? defaultReplyBehavior();
        settings.replyBehavior = {
          ...prior,
          ...update,
          aliases: Object.hasOwn(update, 'aliases')
            ? { ...prior.aliases, ...object(update.aliases) }
            : prior.aliases,
        };
      } else if (creating) settings.replyBehavior = { ...defaultReplyBehavior(), allowClosingSilence: false };
      if (!sameAssistant || changes.exceptions !== undefined) {
        const prior = sameAssistant ? old?.config.exceptions ?? [] : [];
        if (Array.isArray(settings.exceptions)) settings.exceptions = settings.exceptions.map(value => {
          const { permission, ...exception } = object(value);
          const legacy = prior.find(e => e.accountId === exception.accountId && e.chatId === exception.chatId)?.permission;
          if (changes.exceptions !== undefined && permission !== undefined && permission !== legacy)
            throw new BotError('Thiết lập quyền trong Trợ lý của tổ chức.');
          return legacy ? { ...exception, permission: legacy } : exception;
        });
      }
      if (changes.automateGroups === undefined && (settings.audience !== 'all' || settings.replyWhen !== 'auto'))
        settings.automateGroups = false;
      const config = parseConfig(settings);
      const replyBehaviorChanged =
        !!old &&
        ((Object.hasOwn(changes, 'replyBehavior') && !isDeepStrictEqual(old.config.replyBehavior, config.replyBehavior)) ||
          (Object.hasOwn(changes, 'mediaAutoPurposes') && !isDeepStrictEqual(old.config.mediaAutoPurposes, config.mediaAutoPurposes)) ||
          (Object.hasOwn(changes, 'mediaSuggestions') && old.config.mediaSuggestions !== config.mediaSuggestions) ||
          (Object.hasOwn(changes, 'actionPlanning') && old.config.actionPlanning !== config.actionPlanning));
      if (old?.enabled && mode !== 'auto' && replyBehaviorChanged) {
        const [automatic] = await tx.$queryRaw<{ active: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM chatbot_threads WHERE org_id=${u.orgId}
            AND account_id IN (${Prisma.join(accountIds)}) AND mode_override='auto') AS active`;
        if (automatic.active && !(await actorHasGrants(tx, u.orgId, u.id, [['chatbot_auto', 'access']])))
          inaccessible();
      }
      if (patScope && (mode === 'auto' || config.acceptFriends || Object.hasOwn(changes, 'mediaAutoPurposes') ||
          Object.hasOwn(changes, 'mediaSuggestions') || Object.hasOwn(changes, 'actionPlanning')))
        throw new BotError('Cấu hình gửi tự động và kết bạn được quản lý trong CRM.', 403);
      const avatar =
        body.avatar === undefined ? (old?.avatar ?? null) : body.avatar ? word(body.avatar, 2048) : null;
      if (
        (config.acceptFriends && !old?.config.acceptFriends) ||
        (mode === 'auto' && old?.mode !== 'auto') ||
        (old && (accountIds.some(id => !old.accountIds.includes(id)) ||
          (old.enabled && (replyBehaviorChanged || old.assistantId !== assistant ||
            config.audience !== old.config.audience || config.replyWhen !== old.config.replyWhen ||
            ['groups', 'people', 'blocked', 'exceptions', 'skipLabels', 'startTime', 'endTime', 'escalatePrivate', 'staffContact']
              .some(key => Object.hasOwn(changes, key))))))
      ) confirmMcpEffect(req, body.confirmRisk);
      validateChange(
        old?.config ?? parseConfig({}),
        config,
        body.confirmRisk === true,
        body.confirmException === true,
      );
      if (
        [
          ...config.people,
          ...config.groups,
          ...config.blocked,
          ...config.exceptions,
          ...(config.staffContact ? [config.staffContact] : []),
        ].some((r) => !accountIds.includes(r.accountId))
      )
        throw new BotError('Đối tượng phải thuộc tài khoản đã chọn.');
      if (old?.enabled && mode === 'auto' && !sendsOn())
        throw new BotError('Tự gửi chưa được bật cho môi trường này.', 409);
      if (old?.enabled && mode !== 'human') {
        for (const accountId of accountIds)
          if (!await workerCanAct(tx, u.orgId, old.principalId, accountId, mode)) inaccessible();
      }
      const assistants = await tx.$queryRaw<
        { payload: AssistantResources }[]
      >`SELECT r.payload FROM chatbot_assistants a JOIN chatbot_assistant_revisions r
        ON r.org_id=a.org_id AND r.id=a.published_revision_id
        WHERE a.org_id=${u.orgId} AND a.id=${assistant} AND NOT a.archived FOR UPDATE OF a`;
      if (!assistants.length) throw new BotError('Chọn một trợ lý đã xuất bản.');
      const resources = assistants[0].payload;
      const { permission, documentIds, toolIds, ...channelConfig } = config;
      const savedConfig = {
        ...channelConfig,
        ...(resources.permission == null ? { permission } : {
          exceptions: config.exceptions.map(({ permission: _, ...exception }) => exception),
        }),
        ...(resources.documentIds == null ? { documentIds } : {}),
        ...(resources.mcpToolIds == null ? { toolIds } : {}),
      };
      // Lock accounts in a consistent order so edits and concurrent creations serialize.
      await tx.$queryRaw`SELECT id FROM zalo_accounts WHERE org_id=${u.orgId} AND id IN (${Prisma.join(accountIds)}) ORDER BY id FOR UPDATE`;
      if (patScope) {
        const [conflict] = await tx.$queryRaw<{ id: string }[]>`
          SELECT bot_id AS id FROM chatbot_bindings WHERE org_id=${u.orgId}
            AND account_id IN (${Prisma.join(accountIds)}) AND bot_id<>${id} LIMIT 1`;
        if (conflict) throw new BotError('Cấu hình nhiều bot trên một nick trong CRM.', 403);
      }
      for (const acct of accountIds)
        await tx.$executeRaw`INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id)
        SELECT id,org_id,'zalo_personal',coalesce(zalo_uid,id),id FROM zalo_accounts WHERE id=${acct} AND org_id=${u.orgId} AND archived_at IS NULL ON CONFLICT(id) DO NOTHING`;
      if (creating)
        await tx.$executeRaw`INSERT INTO chatbot_bots(id,org_id,assistant_id,name,avatar,mode,config,principal_id)
        VALUES(${id},${u.orgId},${assistant},${name},${avatar},${mode},${JSON.stringify(savedConfig)}::jsonb,${u.id})`;
      else
        await tx.$executeRaw`UPDATE chatbot_bots SET revision=revision+1,updated_at=now(),assistant_id=${assistant},name=${name},
        avatar=${avatar},mode=${mode},config=${JSON.stringify(savedConfig)}::jsonb WHERE id=${id} AND org_id=${u.orgId}`;
      await tx.$executeRaw`DELETE FROM chatbot_bindings WHERE bot_id=${id} AND org_id=${u.orgId}`;
      for (const acct of accountIds)
        await tx.$executeRaw`INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES(${u.orgId},${acct},${id})`;
      const bot = (await loadBot(tx, u.orgId, id, false, true))!;
      await snapshot(tx, bot);
      return { bot };
    });
  }
  app.post(prefix + '/bots', botGrant('create'), (req) => save(req, true));
  app.patch(prefix + '/bots/:id', botGrant('edit'), (req) => save(req, false));
  for (const op of ['enable', 'disable', 'archive'] as const) {
    const handler = async (req: FastifyRequest, reply: FastifyReply) => {
      const u = req.user!,
        id = paramId(req),
        body = object(req.body ?? {});
      if (op === 'enable') confirmMcpEffect(req, body.confirmRisk);
      if (op === 'archive') confirmMcpEffect(req, body.confirmArchive);
      const mutate = async (tx: Db) => {
        const bot = await loadBot(tx, u.orgId, id, true, true);
        if (!bot) missing();
        await access(req, bot.accountIds, 'admin', tx);
        if (bot.revision !== body.expectedRevision) stale();
        if (!await actorHasGrants(tx, u.orgId, u.id, [['chatbot', op === 'archive' ? 'delete' : 'edit']])) inaccessible();
        if (op === 'enable') {
          // Share the assistant row lock with publication before reading its live revision.
          await tx.$queryRaw`SELECT id FROM chatbot_assistants WHERE org_id=${u.orgId} AND id=${bot.assistantId} FOR UPDATE`;
          if (bot.mode === 'auto' && !await actorHasGrants(tx, u.orgId, u.id, [['chatbot_auto', 'access']])) inaccessible();
          for (const accountId of bot.accountIds)
            if (bot.mode !== 'human' && !await workerCanAct(tx, u.orgId, bot.principalId, accountId, bot.mode)) inaccessible();
          const current = await loadBot(tx, u.orgId, id);
          if (!current?.assistantRevisionId) throw new BotError('Chọn một trợ lý đã xuất bản.', 409);
          if (!runtimeOn() || (bot.mode === 'auto' && !sendsOn()))
            throw new BotError('Máy chủ chưa bật chế độ trực đã chọn.', 409);
          if (bot.accountIds.some((a) => !zaloPool.getApi(a)))
            throw new BotError('Chờ xác minh kết nối Zalo của các nick đã chọn.', 409);
          if (
            (
              await tx.$queryRaw<
                { id: string }[]
              >`SELECT id FROM zalo_accounts WHERE org_id=${u.orgId} AND id IN (${Prisma.join(bot.accountIds)}) AND privacy_mode='main' LIMIT 1`
            ).length
          )
            throw new BotError('Nick riêng tư yêu cầu phiên mở khóa của chủ nick.', 403);
        }
        if (op !== 'archive' && bot.enabled === (op === 'enable')) return { bot };
        await tx.$executeRaw`UPDATE chatbot_bots SET enabled=${op === 'enable'},archived=${op === 'archive'},revision=revision+1,
          enabled_at=CASE WHEN ${op === 'enable'} THEN now() ELSE NULL END,updated_at=now() WHERE id=${id} AND org_id=${u.orgId}`;
        if (op === 'archive')
          await tx.$executeRaw`DELETE FROM chatbot_bindings WHERE bot_id=${id} AND org_id=${u.orgId}`;
        const next = {
          ...bot,
          enabled: op === 'enable',
          archived: op === 'archive',
          revision: bot.revision + 1,
        };
        await snapshot(tx, next);
        return { bot: next };
      };
      if (req.mcpProvenance?.source === 'pat') {
        if (!req.mcpWriteBeforeEffect) return reply.code(403).send({ code: 'MCP_WRITE_OPERATION_BLOCKED' });
        try {
          let result: Awaited<ReturnType<typeof mutate>> | undefined;
          await req.mcpWriteBeforeEffect(undefined, async tx => { result = await mutate(tx); });
          return result;
        } catch (err) {
          return writeEffectFailure(reply, err);
        }
      }
      return transaction(u.orgId, mutate);
    };
    if (op === 'archive') app.delete(prefix + '/bots/:id', botGrant('delete'), handler);
    else app.post(prefix + '/bots/:id/' + op, botGrant('edit'), handler);
  }
  app.get(prefix + '/bots/:id/pending', botGrant(), async (req) => {
    const org = req.user!.orgId,
      bot = await loadBot(scopedSql, org, paramId(req));
    if (!bot) missing();
    await access(req, bot.accountIds, 'admin');
    const v = await viewer(req, ['chatbot', 'access']);
    const chats =
      await scopedSql.$queryRaw`SELECT d.account_id AS "accountId",d.chat_id AS "chatId",d.is_group AS "group",d.name,d.call_count AS count
      FROM chatbot_pending_chats d JOIN chatbot_bindings b ON b.org_id=d.org_id AND b.bot_id=d.bot_id AND b.account_id=d.account_id
      WHERE d.bot_id=${bot.id} AND ${accountScope(v)} ORDER BY d.updated_at DESC LIMIT 200`;
    return { chats };
  });
  app.post(prefix + '/bots/:id/feedback', { preHandler: [requireGrant('chatbot', 'edit'), requireGrant('chatbot_history', 'access')] }, async (req) => {
    const org = req.user!.orgId,
      bot = await loadBot(scopedSql, org, paramId(req));
    if (!bot) missing();
    await access(req, bot.accountIds, 'admin');
    const body = object(req.body),
      conv = await conversation(req, word(body.conversationId), 'chat'),
      run = word(body.runId);
    const rows =
      (await scopedSql.$queryRaw`SELECT id FROM chatbot_runs WHERE org_id=${org} AND id=${run} AND bot_id=${bot.id} AND thread_id=${conv.id} AND kind='customer'`) as unknown[];
    if (!rows.length) missing();
    if (body.verdict === 'revoke')
      await scopedSql.$executeRaw`DELETE FROM chatbot_judge_cases WHERE org_id=${org} AND bot_id=${bot.id} AND run_id=${run}`;
    else {
      if (body.verdict !== 'missed' && body.verdict !== 'intruded') throw new BotError('Nhãn không hợp lệ.');
      await scopedSql.$executeRaw`INSERT INTO chatbot_judge_cases(org_id,bot_id,conversation_id,run_id,verdict,reviewed_by)
        VALUES(${org},${bot.id},${conv.id},${run},${body.verdict},${req.user!.id})
        ON CONFLICT(bot_id,run_id) DO UPDATE SET verdict=excluded.verdict,reviewed_by=excluded.reviewed_by`;
    }
    return { ok: true };
  });
  registerThreadRoutes(app);
}

function registerThreadRoutes(app: FastifyInstance) {
  const route = prefix + '/threads/:id';
  const control = async (req: FastifyRequest, op: 'read' | 'change' | 'compose') => {
    const user = req.user!,
      org = user.orgId,
      conv = await conversation(req, paramId(req), op === 'read' ? 'read' : 'chat');
    return transaction(org, async (tx) => {
      const bot = await binding(tx, org, conv.zaloAccountId, { chatId: conv.externalThreadId, group: conv.threadType === 'group' });
      async function readableMedia(assistantId: string, item: ReplyMedia) {
        const source = await resolvePublishedMedia({ orgId: org, accountId: conv.zaloAccountId,
          threadId: conv.id, assistantId, group: conv.threadType === 'group' },
          { assetId: item.assetId, revisionId: item.version }, { db: tx });
        return source?.originalHash === item.hash;
      }
      const [pending] = await tx.$queryRaw<
        { id: string; status: string; actionType: string; reactionKind: string | null; targetMessageId: string | null;
          attemptId: string | null; updatedAt: Date; targetText: string | null;
          expectedMedia: number | null; mediaReceipt: MediaReceipt | null; mediaItems: ReplyMedia[] | null; assistantId: string }[]
      >`SELECT d.id,d.action_type "actionType",d.reaction_kind "reactionKind",d.target_message_id "targetMessageId",
        d.attempt_id "attemptId",coalesce(d.attempt_started_at,d.updated_at) "updatedAt",
        jsonb_array_length(d.media_payload) "expectedMedia",d.media_receipt "mediaReceipt",
        d.media_payload "mediaItems",(SELECT r.assistant_id FROM chatbot_runs r WHERE r.org_id=d.org_id AND r.id=d.run_id) "assistantId",
        (SELECT left(m.content,240) FROM messages m WHERE m.id=d.target_message_id AND m.conversation_id=d.thread_id AND NOT m.is_deleted) "targetText",
        CASE WHEN status='dispatching' AND updated_at<now()-interval '3 minutes'
          AND (action_type IN ('text','reaction') OR call_started_at IS NOT NULL)
          THEN 'unknown' ELSE status END status FROM chatbot_deliveries d
        WHERE org_id=${org} AND thread_id=${conv.id} AND status IN ('unknown','dispatching') ORDER BY created_at LIMIT 1`;
      const receipts =
        pending?.status === 'unknown' ? await matchingReceipts(tx, org, conv.id, pending.id, pending.actionType) : [];
      const recoverable = bot?.enabled ? await tx.$queryRaw<
        { deliveryId: string; attemptId: string; index: number; item: ReplyMedia }[]
      >`SELECT d.id "deliveryId",d.attempt_id "attemptId",missing.value::int AS index,
        d.media_payload->(missing.value::int) AS item
        FROM chatbot_deliveries d JOIN chatbot_threads t ON t.id=d.chat_thread_id AND t.org_id=d.org_id
        CROSS JOIN LATERAL jsonb_array_elements_text(d.media_receipt->'missingIndexes') missing(value)
        WHERE d.org_id=${org} AND d.thread_id=${conv.id} AND d.account_id=${conv.zaloAccountId} AND d.bot_id=${bot.id}
          AND d.recovery_of IS NULL AND t.epoch=d.epoch AND t.redirect_id IS NULL
          AND d.status IN ('partial','failed') AND d.media_receipt->>'source'='operator'
          AND NOT EXISTS (SELECT 1 FROM chatbot_deliveries r WHERE r.org_id=d.org_id
            AND r.recovery_of=d.id AND r.recovery_index=missing.value::int)
        ORDER BY d.reconciled_at DESC,missing.value::int LIMIT 10` : [];
      const recoveryItems = [];
      for (const { item, ...row } of recoverable) {
        if (item && bot && await readableMedia(bot.assistantId, item)) recoveryItems.push({ ...row, name: item.name });
      }
      let pendingView = null;
      if (pending) {
        const { mediaItems, assistantId, ...visible } = pending;
        const mediaNames = [];
        for (const item of mediaItems ?? []) {
          mediaNames.push(await readableMedia(assistantId, item) ? item.name : 'Tư liệu không còn khả dụng');
        }
        pendingView = { ...visible, mediaNames: mediaItems ? mediaNames : null };
      }
      if (!bot)
        return {
          receipts,
          deliveryId: pending?.id ?? null,
          deliveryStatus: pending?.status ?? null,
          pendingAction: pendingView,
          mode: 'human',
          override: null,
          epoch: 0,
          holdUntil: null,
          botId: null,
          enabled: false,
        };
      if (op !== 'read') await threadFor(tx, org, conv.zaloAccountId, conv.id, conv.externalThreadId);
      let thread = await readThread(tx, org, conv.id, op !== 'read');
      if (thread && op === 'change') {
        const body = object(req.body);
        confirmMcpEffect(req, body.confirmRisk);
        if (body.expectedEpoch !== thread.epoch || !Object.hasOwn(body, 'mode')) stale();
        const mode = body.mode === null ? null : parseMode(body.mode);
        if (mode === 'auto' || (mode === null && bot.mode === 'auto')) {
          if (!await actorHasGrants(tx, org, user.id, [['chatbot_auto', 'access']])) inaccessible();
          if (!sendsOn()) throw new BotError('Máy chủ chưa cho phép tự gửi.', 409);
          if (!await workerCanAct(tx, org, bot.principalId, conv.zaloAccountId, 'auto')) inaccessible();
        }
        await humanAction(tx, thread, 'takeover', 0, user.id);
        await tx.$executeRaw`UPDATE chatbot_threads SET mode_override=${mode},hold_until=NULL,hold_owner=NULL,hold_kind=NULL
           WHERE org_id=${org} AND id=${thread.id}`;
      }
      if (thread && op === 'compose' && bot.enabled && (thread.override ?? bot.mode) !== 'human')
        await humanAction(tx, thread, 'compose', 1, user.id);
      if (op !== 'read') thread = await readThread(tx, org, conv.id);
      return {
        receipts,
        deliveryId: pending?.id ?? null,
        deliveryStatus: pending?.status ?? null,
        pendingAction: pendingView,
        recoveryItems,
        mode: bot.enabled ? (thread?.override ?? bot.mode) : 'human',
        override: thread?.override ?? null,
        epoch: thread?.epoch ?? 0,
        holdUntil: thread?.holdUntil ?? null,
        botId: bot.id,
        enabled: bot.enabled,
      };
    });
  };
  app.post(prefix + '/deliveries/:id/reconcile', approve, async (req) => {
    const u = req.user!,
      id = paramId(req),
      body = object(req.body);
    const [ref] = await scopedSql.$queryRaw<
      { conversation: string; actionType: string }[]
    >`SELECT thread_id AS conversation,action_type "actionType" FROM chatbot_deliveries WHERE org_id=${u.orgId} AND id=${id}`;
    if (!ref) missing();
    const conv = await conversation(req, ref.conversation, 'chat');
    await access(req, [conv.zaloAccountId], 'admin');
    confirmMcpEffect(req, body.confirmReconcile);
    const outcome = body.outcome;
    if (outcome !== 'confirmed' && outcome !== 'not_sent' && outcome !== 'partial')
      throw new BotError('Chọn kết quả đối soát.');
    const message = outcome === 'confirmed' && ref.actionType === 'text' ? word(body.messageId) : null,
      note = word(body.note, 1000);
    const list = body.messageIds ?? [];
    const missingIndexes = body.missingIndexes;
    const missingEvidence = body.missingEvidence ?? [];
    const media = isMediaAction(ref.actionType) ? {
      attemptId: word(body.attemptId),
      messageIds: Array.isArray(list) && list.length <= 4 ? list.map(value => word(value)) : [],
      missingIndexes: Array.isArray(missingIndexes) && missingIndexes.length <= 4 ? missingIndexes.map(mediaIndex) : undefined,
      missingEvidence: Array.isArray(missingEvidence) && missingEvidence.length <= 4 ? missingEvidence.map(value => {
        const proof = object(value);
        return { index: mediaIndex(proof.index), note: word(proof.note, 1000) };
      }) : undefined,
    } : undefined;
    if (media && (!Array.isArray(list) || list.length > 4 || !Array.isArray(missingEvidence) || missingEvidence.length > 4 ||
      (missingIndexes !== undefined && (!Array.isArray(missingIndexes) || missingIndexes.length > 4))))
      throw new BotError('Danh sách mục đối soát không hợp lệ.');
    return transaction(u.orgId, async tx => {
      await access(req, [conv.zaloAccountId], 'admin', tx);
      return reconcileDelivery(tx, u.orgId, conv.id, id, u.id, outcome, message, note, media);
    });
  });
  app.post(prefix + '/deliveries/:id/media-recovery', approve, async (req) => {
    const u = req.user!, id = paramId(req), body = object(req.body);
    if (mcpRequest(req)) inaccessible();
    const [ref] = await scopedSql.$queryRaw<{ conversation: string }[]>`SELECT thread_id AS conversation
      FROM chatbot_deliveries WHERE org_id=${u.orgId} AND id=${id} AND action_type IN ('image_album','file')`;
    if (!ref) missing();
    const conv = await conversation(req, ref.conversation, 'chat');
    await access(req, [conv.zaloAccountId], 'admin');
    const job = await transaction(u.orgId, async tx => {
      await access(req, [conv.zaloAccountId], 'admin', tx);
      return recoverMediaItem(tx, u.orgId, conv.id, id, word(body.attemptId), mediaIndex(body.index), {
        id: u.id, ...approvalSession(u),
      });
    });
    await wakeAccount({ org: u.orgId, account: conv.zaloAccountId, wait: 0 });
    return job;
  });
  app.get(route + '/control', inbox, (req) => control(req, 'read'));
  app.patch(route + '/control', inboxChange, (req) => control(req, 'change'));
  app.post(route + '/compose-intent', inboxChange, (req) => control(req, 'compose'));
  app.get(route + '/drafts', inbox, async (req) => {
    const org = req.user!.orgId,
      conv = await conversation(req, paramId(req), 'read');
    const candidates = await scopedSql.$queryRaw<
      (DraftEvidence & {
        id: string;
        text: string;
        status: string;
        revision: number;
        epoch: number;
        createdAt: Date;
        originalPlan: ReplyPlan | null; replyPlan: ReplyPlan | null; messageIds: string[]; chatThreadId: string;
      })[]
    >`
      SELECT d.id,d.run_id AS "runId",d.original_text AS "originalText",r.decision,d.text,d.status,d.revision,d.epoch,d.created_at AS "createdAt",
        d.original_plan "originalPlan",d.edited_plan "replyPlan",d.message_ids "messageIds",d.thread_id "chatThreadId"
      FROM chatbot_drafts d JOIN chatbot_runs r ON r.id=d.run_id AND r.org_id=d.org_id AND r.kind='customer'
        AND r.account_id=d.account_id AND r.thread_id=d.conversation_id AND r.bot_id=d.bot_id
      WHERE d.org_id=${org} AND d.account_id=${conv.zaloAccountId} AND d.conversation_id=${conv.id} ORDER BY d.created_at DESC LIMIT 40`;
    const drafts = [];
    const bot = candidates.length ? await binding(scopedSql, org, conv.zaloAccountId, { chatId: conv.externalThreadId, group: conv.threadType === 'group' }) : undefined;
    for (const draft of candidates) {
      if (await draftEvidenceAvailable(org, draft)) {
        const { originalText, decision, messageIds, chatThreadId, ...visible } = draft;
        const plan = visible.replyPlan;
        const previewMedia = plan?.media?.map((item, index) => ({
          ...item, previewPath: '/chatbot/drafts/' + encodeURIComponent(draft.id) + '/media/' + index,
        }));
        const previewPlan = plan?.version === 3 ? { ...plan, media: previewMedia, actions: plan.actions.map(action =>
          'items' in action ? { ...action, items: action.items.map(item => previewMedia?.find(media =>
            media.id === item.id && media.assetId === item.assetId) ?? item) } : action) }
          : plan?.version === 2 ? { ...plan, media: previewMedia } : plan;
        drafts.push({
          ...visible,
          replyPlan: previewPlan,
          replyBehavior: bot?.config.replyBehavior ?? null,
          targets: draft.originalPlan
            ? await replyTargets(scopedSql, org, conv.zaloAccountId, conv.id, chatThreadId, messageIds)
            : [],
        });
      }
    }
    return { drafts };
  });
  app.get(prefix + '/drafts/:id/media/:index', inbox, async (req, reply) => {
    const v = await viewer(req, ['chatbot', 'access']);
    const id = paramId(req);
    const index = previewIndex((req.params as { index: string }).index);
    const [draft] = await scopedSql.$queryRaw<
      (DraftEvidence & { conversationId: string; assistantId: string; replyPlan: ReplyPlan | null })[]
    >`SELECT d.conversation_id "conversationId",d.run_id "runId",d.original_text "originalText",
        d.edited_plan "replyPlan",r.assistant_id "assistantId",r.decision
      FROM chatbot_drafts d JOIN chatbot_runs r ON r.org_id=d.org_id AND r.id=d.run_id
        AND r.thread_id=d.conversation_id AND r.account_id=d.account_id AND r.kind='customer'
      WHERE d.org_id=${v.orgId} AND d.id=${id} AND d.status='draft'`;
    const item = draft?.replyPlan?.media?.[index];
    if (!item) missing();
    const conv = await conversation(req, draft.conversationId, 'read');
    if (!await draftEvidenceAvailable(v.orgId, draft)) missing();
    return sendMediaPreview(reply, v, {
      orgId: v.orgId, assistantId: draft.assistantId, accountId: conv.zaloAccountId, threadId: conv.id,
    }, item);
  });
  for (const verb of ['approve', 'dismiss'] as const)
    app.post(prefix + '/drafts/:id/' + verb, verb === 'approve' ? approve : inboxChange, async (req) => {
      const u = req.user!,
        org = u.orgId,
        id = paramId(req),
        body = object(req.body);
      if (verb === 'approve') confirmMcpEffect(req, body.confirmSend);
      const [ref] = await scopedSql.$queryRaw<(DraftEvidence & { id: string })[]>`SELECT d.conversation_id AS id,
      d.run_id AS "runId",d.original_text AS "originalText",r.decision FROM chatbot_drafts d
      JOIN chatbot_runs r ON r.org_id=d.org_id AND r.id=d.run_id AND r.kind='customer'
        AND r.thread_id=d.conversation_id AND r.account_id=d.account_id AND r.bot_id=d.bot_id
      WHERE d.org_id=${org} AND d.id=${id}`;
      if (!ref) missing();
      const conv = await conversation(req, ref.id, 'chat');
      if (verb === 'approve' && !(await draftEvidenceAvailable(org, ref)))
        throw new BotError('Nguồn của bản nháp không còn khả dụng.', 409);
      return transaction(org, async (tx) => {
        const thread = await readThread(tx, org, conv.id, true);
        const [draft] = await tx.$queryRaw<
          {
            id: string;
            text: string;
            status: string;
            revision: number;
            epoch: number;
            bot_id: string;
            bot_revision: number;
            run_id: string;
            message_ids: string[];
            original_plan: ReplyPlan | null;
            edited_plan: ReplyPlan | null;
          }[]
        >`SELECT * FROM chatbot_drafts WHERE id=${id} AND org_id=${org} FOR UPDATE`;
        if (
          !thread ||
          !draft ||
          draft.status !== 'draft' ||
          draft.epoch !== thread.epoch ||
          draft.epoch !== body.expectedEpoch ||
          draft.revision !== body.expectedRevision
        )
          stale();
        const bot = await loadBot(tx, org, draft.bot_id);
        if (
          !bot?.enabled ||
          !bot.assistantRevisionId ||
          bot.revision !== draft.bot_revision ||
          bot.id !== thread.botId ||
          (thread.override ?? bot.mode) === 'human'
        )
          stale();
        let plan = draft.edited_plan;
        let text = draft.text;
        if (verb === 'approve') {
          if (body.replyPlan !== undefined) {
            if (body.text !== undefined) throw new BotError('Chọn một định dạng duyệt nháp.');
            const targets = await replyTargets(tx, org, conv.zaloAccountId, conv.id, thread.id, draft.message_ids);
            plan = parseApprovedReplyPlan(
              body.replyPlan,
              ref.decision === 'needs_staff' ? undefined : bot.config.replyBehavior,
              new Set(targets.map((t) => t.id)),
              draft.original_plan,
            );
            text = plan.messages.join('\n');
          } else {
            if (draft.original_plan && (draft.original_plan.version !== 1 || draft.original_plan.reaction || draft.original_plan.messages.length !== 1))
              throw new BotError('Mở bản nháp trong Inbox để xem và duyệt từng thao tác.', 409);
            text = word(body.text ?? draft.text, 10000);
            plan = parseApprovedReplyPlan(
              { version: 1, messages: [text], reaction: null },
              bot.config.replyBehavior,
              new Set(),
            );
          }
        }
        if (
          verb === 'approve' &&
          plan &&
          (draft.original_plan || body.replyPlan !== undefined) &&
          ref.decision === 'reply' &&
          !(await approvedReplyGrounded(org, draft.run_id, plan, conv.threadType === 'group'))
        )
          throw new BotError('Nội dung duyệt có dữ kiện chưa được nguồn của lượt xác nhận.', 409);
        if (verb === 'approve' && !sendsOn())
          throw new BotError('Đường gửi chưa được bật. Bản nháp vẫn được giữ.', 409);
        const session = verb === 'approve' ? approvalSession(u) : null;
        if (
          session &&
          !(await approverCanDispatch(tx, org, u.id, conv.zaloAccountId, {
            approval_session_id: session.sessionId,
            approval_token_version: session.tokenVersion,
          }))
        )
          inaccessible();
        const status = verb === 'approve' ? 'approved' : 'dismissed';
        await tx.$executeRaw`UPDATE chatbot_drafts SET status=${status},revision=revision+1,text=${text},
          edited_plan=${plan ? JSON.stringify(plan) : null}::jsonb,approved_by=${u.id} WHERE org_id=${org} AND id=${id}`;
        const jobs =
          session && plan
            ? await enqueueReplyPlan(
                tx,
                {
                  org,
                  conversationId: conv.id,
                  threadId: thread.id,
                  botId: bot.id,
                  runId: draft.run_id,
                  accountId: conv.zaloAccountId,
                  epoch: thread.epoch,
                  botRevision: bot.revision,
                  triggerIds: draft.message_ids,
                  approvedBy: u.id,
                  sessionId: session.sessionId,
                  tokenVersion: session.tokenVersion,
                  mcpProvenance: req.mcpProvenance,
                  kind: ref.decision === 'needs_staff' ? 'staff_reply' : 'reply',
                },
                plan,
              )
            : [];
        return {
          status,
          runId: draft.run_id,
          ...(jobs.length && { operationIds: jobs.map((j) => j.id) }),
          ...(req.mcpProvenance && jobs[0] && { operationId: jobs[0].id }),
        };
      });
    });
}

async function replyTargets(
  db: Db,
  org: string,
  accountId: string,
  conversationId: string,
  threadId: string,
  triggerIds: string[],
) {
  const eligible = await eligibleReactionTargets(db, { org, accountId, conversationId, threadId, triggerIds });
  return eligible.map(({ messageId, text }) => ({ id: messageId, text }));
}

type DraftEvidence = { runId: string; originalText: string; decision: string };
function draftEvidenceAvailable(org: string, draft: DraftEvidence) {
  return draft.decision === 'needs_staff'
    ? staffReplyAvailable(org, draft.runId, draft.originalText)
    : runEvidenceAvailable(org, draft.runId);
}
