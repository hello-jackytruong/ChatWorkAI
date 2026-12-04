/**
 * zalo-sync-routes.ts — Endpoints to sync Zalo friends/contacts to CRM contacts.
 * Requires owner or admin role.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { canManageAccount, requireAccountManagement, requireAccountVisible } from './zalo-scope.js';
import { zaloOps } from '../../shared/zalo-operations.js';
import { zaloPool } from './zalo-pool.js';
import { checkAccess } from './zalo-route-helpers.js';
import { logger } from '../../shared/utils/logger.js';
import { randomUUID } from 'node:crypto';
import { backfillAccountHistory, type BackfillResult } from './zalo-history-backfill.js';
import { resolveOrCreateContact } from '../contacts/resolve-contact.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { getRedis } from '../../shared/redis-client.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { authorizeMcpDispatch, type McpProvenance } from '../mcp-auth/workspace-policy.js';
import { recordMcpJobOutcome } from '../mcp-auth/workspace-job-audit.js';
import { ZaloSyncOperations, type SyncOutcome, type SyncTarget } from './zalo-sync-operations.js';

import { buildPrivacyContext, canSeeConversationContent } from '../privacy/redact.js';
import { envValue } from '../../config/index.js';
import { isHistoryMediaEnabled, persistAccountHistoryMedia, recoverHistoryMediaSources } from './zalo-history-media.js';
import { historyGroupCursor, readHistoryRun, saveHistoryGroupCursor, saveHistoryRun, updateHistoryRun } from './zalo-history-repository.js';
import { PhoneSyncError, receivePhoneBackup } from './zalo-phone-transfer.js';
import { discoverPhoneBackupHost, downloadPhoneBackup, inspectPhoneBackup, PhoneDownloadError } from './zalo-phone-backup.js';
import { PhoneBackupStage } from './zalo-phone-staging.js';
import { importPhoneHistory } from './zalo-phone-import.js';

const syncing = new Set<string>();
const base = '/api/v1/zalo-accounts/:id/sync-operations';
const targetOf = (value: unknown): Exclude<SyncTarget, 'phone-probe'> | undefined => value === 'contacts' || value === 'history' ? value : undefined;
type Scope = { orgId: string; accountId: string; actorId: string };
type ContactCounts = { created: number; updated: number; linked: number; total: number };
const emptyContacts = (): ContactCounts => ({ created: 0, updated: 0, linked: 0, total: 0 });
const emptyHistory = (): BackfillResult => ({ friendsSynced: 0, groupsSynced: 0, messagesBackfilled: 0, dmPagesRequested: 0, errors: 0 });
const limited = (error: unknown) => /\b429\b|too many requests/i.test(String(error));

class SyncUnavailable extends Error {
  constructor(readonly code: string) { super(code); }
}
const liveActor = (orgId: string, actorId: string) =>
  prisma.user.findFirst({ where: { id: actorId, orgId, isActive: true }, select: { role: true } });

async function historyPrivacyAllowed(scope: Scope, viewer: PhoneViewer) {
  const account = await prisma.zaloAccount.findFirst({
    where: { id: scope.accountId, orgId: scope.orgId },
    select: { ownerUserId: true, privacyMode: true },
  });
  return !!account && (account.privacyMode === 'sub' ||
    canSeeConversationContent({ zaloAccount: account }, await buildPrivacyContext(viewer)));
}
async function currentApi({ orgId, accountId, actorId }: Scope) {
  const [actor, account] = await Promise.all([
    liveActor(orgId, actorId),
    prisma.zaloAccount.findFirst({ where: { orgId, id: accountId, archivedAt: null }, select: { ownerUserId: true, status: true } }),
  ]);
  if (!actor || !account || !canManageAccount(account.ownerUserId, actorId, actor.role) ||
    !await userHasGrant(actorId, 'zalo_account', 'edit')) throw new SyncUnavailable('ZALO_SYNC_SCOPE_REVOKED');
  const instance = zaloPool.getInstance(accountId);
  if (account.status !== 'connected' || instance?.status !== 'connected' || !instance.api ||
    (instance.orgId && instance.orgId !== orgId))
    throw new SyncUnavailable('ZALO_SYNC_NOT_CONNECTED');
  return { api: instance.api, epoch: instance.epoch };
}
async function operationStore(reply: FastifyReply) {
  const redis = await getRedis();
  if (!redis || redis.status !== 'ready') {
    reply.code(503).send({ code: 'ZALO_SYNC_UNAVAILABLE', error: 'Sync operation storage is unavailable.' });
    return null;
  }
  return new ZaloSyncOperations(redis);
}

async function executeSync(scope: Scope, target: Exclude<SyncTarget, 'phone-probe'>, lease: () => Promise<void>, provenance?: McpProvenance, progress?: (result: Record<string, number>, phase?: string) => Promise<void>, operationId?: string, baseline?: Record<string, number>, allowHistory?: () => Promise<boolean>): Promise<SyncOutcome> {
  const contacts = emptyContacts();
  const history: BackfillResult = {
    ...emptyHistory(), messagesBackfilled: baseline?.messagesBackfilled ?? 0,
    groupsSynced: baseline?.groupsSynced ?? 0, groupPagesRequested: baseline?.groupPagesRequested ?? 0,
    oldestMessageAt: baseline?.oldestMessageAt, newestMessageAt: baseline?.newestMessageAt,
  };
  const result: ContactCounts | BackfillResult = target === 'contacts' ? contacts : history;
  const progressed = () => !!(contacts.created || contacts.updated || contacts.linked ||
    history.friendsSynced || history.groupsSynced || history.messagesBackfilled);
  try {
    const requireMcp = async () => {
      const denied = provenance ? await authorizeMcpDispatch(provenance) : null;
      if (denied) throw new SyncUnavailable(denied);
    };
    await requireMcp();
    const { api, epoch } = await currentApi(scope);
    const checkpoint = async () => {
      await lease();
      await requireMcp();
      if (allowHistory && !await allowHistory()) throw new SyncUnavailable('PRIVACY_LOCKED');
      const current = await currentApi(scope);
      if (current.api !== api || current.epoch !== epoch) throw new SyncUnavailable('ZALO_SYNC_SESSION_CHANGED');
    };
    if (target === 'contacts') await syncContacts(scope.accountId, scope.orgId, api, contacts, checkpoint, provenance?.source === 'pat');
    else await backfillAccountHistory(api, scope.accountId, {
      result: history, checkpoint, fenceCheck: lease, progress: async () => {
        await progress?.({ ...history });
        if (operationId) await updateHistoryRun(scope, operationId, { status: 'pending', result: { ...history } });
      },
      ...(operationId && {
        groupCursor: groupId => historyGroupCursor(scope, operationId, groupId),
        saveGroupCursor: (groupId, cursor) => saveHistoryGroupCursor(scope, operationId, groupId, cursor),
      }),
    });
    let media: Record<string, number> = {};
    if (target === 'history' && isHistoryMediaEnabled()) {
      await progress?.({ ...history }, 'media');
      const mediaCounts = (counts: Record<string, number>) =>
        Object.fromEntries(Object.entries(counts).map(([state, count]) => ['media_' + state, count]));
      try { await recoverHistoryMediaSources(scope, api, checkpoint, lease); }
      catch (error) {
        await checkpoint();
        history.errors++;
        logger.warn('[zalo-history] Media index lookup failed', safeHistoryError(error));
      }
      media = mediaCounts(await persistAccountHistoryMedia(scope, checkpoint, async counts => {
        await progress?.({ ...history, ...mediaCounts(counts) }, 'media');
      }, lease));
    }
    await checkpoint();
    if (history.errors || history.groupsRestricted || media.media_retryable || media.media_pending || media.media_unavailable) return { status: progressed() ? 'partial' : 'failed', code: 'ZALO_SYNC_INCOMPLETE', result: { ...result, ...media } };
    return { status: 'completed', result: { ...result, ...media } };
  } catch (error) {
    if (target === 'history') logger.warn('[zalo-history] History operation stopped', safeHistoryError(error));
    const code = error instanceof SyncUnavailable ? error.code : limited(error) ? 'ZALO_SYNC_RATE_LIMITED' : 'ZALO_SYNC_FAILED';
    return { status: progressed() ? 'partial' : 'failed', code, result: { ...result } };
  }
}

function safeHistoryError(error: unknown) {
  const info = error as { code?: unknown; meta?: { code?: unknown } } | undefined;
  const code = typeof info?.code === 'string' && /^(?:P\d{4}|ZALO_[A-Z_]{1,70})$/.test(info.code) ? info.code : undefined;
  const databaseCode = typeof info?.meta?.code === 'string' && /^[A-Z0-9]{5}$/.test(info.meta.code) ? info.meta.code : undefined;
  return { code, databaseCode };
}

export async function zaloSyncRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);

  // Sync all friends from a Zalo account to contacts
  app.post('/api/v1/zalo-accounts/:id/sync-contacts', { preHandler: requireGrant('zalo_account', 'edit') },
    async (request, reply) => {
      const user = request.user!;
      const { id } = request.params as { id: string };

      if (!await requireAccountManagement(request, reply, id, true)) return;
      const instance = zaloPool.getInstance(id);
      if (!instance?.api) return reply.status(400).send({ error: 'Zalo account not connected' });

      if (syncing.has(id)) return reply.status(409).send({ error: 'Sync already running', code: 'ZALO_SYNC_RUNNING' });
      syncing.add(id);
      try {
        const progress = emptyContacts();
        await syncContacts(id, user.orgId, instance.api, progress);
        return { success: true, ...progress };
      } catch (err) {
        logger.error('[sync] Zalo contacts error:', err);
        // 2026-06-11: Zalo trả 429 (Too Many Requests) khi đồng bộ quá dày → map sang thông
        // báo rõ ràng thay vì "Sync failed: ZcaApiError 429" khó hiểu. Trả đúng 429 (không 500).
        if (limited(err)) {
          return reply.status(429).send({
            error: 'Zalo đang giới hạn tần suất đồng bộ. Vui lòng thử lại sau vài phút.',
          });
        }
        return reply.status(500).send({ error: 'Đồng bộ danh bạ thất bại', code: 'ZALO_SYNC_FAILED' });
      } finally { syncing.delete(id); }
    }
  );

  // Sync group history from Zalo (manual trigger for fresh accounts / re-sync)
  app.post('/api/v1/zalo-accounts/:id/sync-history', { preHandler: requireGrant('zalo_account', 'edit') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!await requireAccountManagement(request, reply, id, true)) return;
      const scope = { orgId: request.user.orgId, accountId: id, actorId: request.user.id };
      if (!await historyPrivacyAllowed(scope, request)) {
        return reply.code(403).send({ code: 'PRIVACY_LOCKED', error: 'Cần mở khoá nick riêng tư.' });
      }
      const instance = zaloPool.getInstance(id);
      if (!instance?.api) return reply.status(400).send({ error: 'Zalo account not connected' });
      if (syncing.has(id)) return reply.status(409).send({ error: 'Sync already running', code: 'ZALO_SYNC_RUNNING' });
      const operations = await operationStore(reply);
      if (!operations) return;
      syncing.add(id);
      try {
        const result = await operations.maintain(scope, async lease => {
          const { api, epoch } = await currentApi(scope);
          return backfillAccountHistory(api, id, undefined, async () => {
            await lease();
            if (!await historyPrivacyAllowed(scope, request)) throw new SyncUnavailable('PRIVACY_LOCKED');
            const latest = await currentApi(scope);
            if (latest.api !== api || latest.epoch !== epoch) throw new SyncUnavailable('ZALO_SYNC_SESSION_CHANGED');
          }, lease);
        });
        if (!result) return reply.status(409).send({ error: 'Sync already running', code: 'ZALO_SYNC_RUNNING' });
        return { success: true, ...result.value };
      } catch (err) {
        logger.error('[sync] Zalo history sync error:', err);
        return reply.status(500).send({ error: 'Sync history failed', code: 'ZALO_SYNC_FAILED' });
      } finally { syncing.delete(id); }
    }
  );

  app.post<{
    Params: { id: string };
    Body: { target?: unknown; idempotencyKey?: unknown; confirm?: unknown; resumeOperationId?: unknown };
  }>(base, { preHandler: requireGrant('zalo_account', 'edit') }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { id: accountId } = request.params;
    const { id: actorId, orgId, role } = request.user;
    const account = await requireAccountManagement(request, reply, accountId, true);
    if (!account) return;
    if (request.mcpProvenance?.source === 'pat' && !await checkAccess(request, reply, accountId, 'admin')) return;
    const provenance = request.mcpProvenance;
    const target = targetOf(request.body?.target);
    if (provenance?.source === 'pat' && target === 'history') {
      return reply.code(403).send({ code: 'ZALO_SYNC_HISTORY_WEB_ONLY', webPath: '/settings/channels/zalo' });
    }
    const key = request.body?.idempotencyKey;
    if (!target || typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key) || request.body?.confirm !== true)
      return reply.code(400).send({ code: 'ZALO_SYNC_INPUT_INVALID', error: 'Choose a sync target, idempotency key, and confirm.' });

    const scope = { orgId, accountId, actorId };
    const viewer = { user: request.user, headers: { cookie: request.headers.cookie } };
    const allowHistory = target === 'history' ? () => historyPrivacyAllowed(scope, viewer) : undefined;
    if (allowHistory && !await allowHistory()) {
      return reply.code(403).send({ code: 'PRIVACY_LOCKED', error: 'Cần mở khoá nick riêng tư.' });
    }
    const resumeId = request.body?.resumeOperationId;
    if (resumeId !== undefined && (target !== 'history' || typeof resumeId !== 'string' || !/^[a-f0-9-]{36}$/.test(resumeId))) {
      return reply.code(400).send({ code: 'ZALO_SYNC_INPUT_INVALID' });
    }
    const operations = await operationStore(reply);
    if (!operations) return;
    const prior = target === 'history' ? await readHistoryRun(scope, { key }) : null;
    if (prior) {
      const operation = await operations.read(scope, { operationId: prior.operationId }) ?? prior;
      return reply.code(operation.status === 'pending' ? 202 : 200).send({ requestStatus: 'existing', operation });
    }
    const previous = typeof resumeId === 'string' ? await readHistoryRun(scope, { operationId: resumeId, actorOnly: true }) : null;
    if (resumeId !== undefined) {
      const active = await operations.read(scope, { operationId: String(resumeId), target: 'history' });
      if (!previous || previous.status === 'completed' || active?.status === 'pending') {
        return reply.code(409).send({ code: 'ZALO_SYNC_CANNOT_RESUME', error: 'Không thể tiếp tục tác vụ này.' });
      }
    }
    let blocked = syncing.has(accountId) ? 'ZALO_SYNC_RUNNING' : undefined;
    try { await currentApi(scope); }
    catch (error) {
      if (!(error instanceof SyncUnavailable)) throw error;
      if (error.code === 'ZALO_SYNC_SCOPE_REVOKED')
        return reply.code(403).send({ code: error.code, error: 'Sync permission has changed.' });
      blocked ??= error.code;
    }
    if (provenance?.source === 'pat') {
      let scoped = false;
      const denial = await authorizeMcpDispatch(provenance, true, ids => { scoped = ids.includes(accountId); });
      if (denial || !scoped) return reply.code(403).send({
        code: denial ?? 'ZALO_SYNC_SCOPE_REVOKED', error: 'Sync permission has changed.',
      });
    }
    const admission = await operations.start(scope, actorId, target, key, !blocked);
    if (admission?.operation.target === 'phone-probe') {
      return reply.code(409).send({ code: 'ZALO_SYNC_RUNNING', error: 'Tài khoản đang đồng bộ.' });
    }
    if (!admission) return reply.code(409).send({ code: blocked ?? 'ZALO_SYNC_RUNNING', error: 'The nick is not ready for a new sync.' });
    if (admission.requestStatus === 'conflict')
      return reply.code(409).send({ code: 'ZALO_SYNC_KEY_CONFLICT', error: 'This idempotency key belongs to another sync target.' });

    if (target === 'history' && admission.requestStatus === 'existing' && !await readHistoryRun(scope, {
      operationId: admission.operation.operationId,
    })) {
      return reply.code(503).send({ code: 'ZALO_SYNC_RECEIPT_PENDING', error: 'CRM đang ghi biên nhận đồng bộ. Thử lại sau.' });
    }
    if (admission.requestStatus === 'accepted') {
      if (target === 'history') {
        try {
          if (!await saveHistoryRun(scope, key, admission.operation, previous?.operationId)) throw new Error('Receipt conflict');
        } catch {
          await operations.run(scope, admission.operation.operationId, async () => ({
            status: 'failed', code: 'ZALO_SYNC_RECEIPT_UNAVAILABLE',
          })).catch(() => {});
          return reply.code(503).send({ code: 'ZALO_SYNC_RECEIPT_UNAVAILABLE', error: 'Không lưu được tác vụ đồng bộ.' });
        }
      }
      // The SDK session lives in this process. Acknowledge the record before doing network work.
      const locallyBusy = syncing.has(accountId);
      if (!locallyBusy) syncing.add(accountId);
      setImmediate(() => {
        void withTenant(orgId, async () => {
          const outcome = await operations.run(scope, admission.operation.operationId, async (checkpoint, progress) => locallyBusy
            ? { status: 'failed', code: 'ZALO_SYNC_RUNNING' }
            : executeSync(scope, target, checkpoint, provenance, progress,
              target === 'history' ? admission.operation.operationId : undefined, previous?.result, allowHistory));
          if (outcome && target === 'history') await updateHistoryRun(scope, admission.operation.operationId, outcome);
          return outcome;
        }, { userId: actorId, role })
          .then(outcome => recordMcpJobOutcome(provenance, admission.operation.operationId, 'zalo_sync_job',
            !outcome ? 'unknown' : outcome.status === 'completed' ? 'success' :
              outcome.code?.startsWith('MCP_') && outcome.status === 'failed' ? 'denied' : outcome.status, outcome?.code))
          .catch(() => logger.warn('[sync] Could not persist operation outcome', { operationId: admission.operation.operationId }))
          .finally(() => { if (!locallyBusy) syncing.delete(accountId); });
      });
    }
    return reply.code(admission.operation.status === 'pending' && admission.requestStatus !== 'busy' ? 202 : 200).send(admission);
  });

  app.post<{ Params: { id: string; operationId: string } }>(base + '/:operationId/cancel',
    { preHandler: requireGrant('zalo_account', 'edit') }, async (request, reply) => {
      const { id: accountId, operationId } = request.params;
      if (request.mcpProvenance || !/^[a-f0-9-]{36}$/.test(operationId)) return reply.code(404).send();
      if (!await requireAccountManagement(request, reply, accountId, true)) return;
      const scope = { orgId: request.user.orgId, accountId, actorId: request.user.id };
      if (!await historyPrivacyAllowed(scope, request)) return reply.code(403).send({ code: 'PRIVACY_LOCKED' });
      const stored = await readHistoryRun(scope, { operationId, actorOnly: true });
      if (!stored) return reply.code(404).send();
      const operations = await operationStore(reply);
      if (!operations) return;
      const current = await operations.read(scope, { operationId, target: 'history' });
      if (!current || current.target !== 'history') return reply.code(404).send();
      const outcome = await operations.cancel(scope, operationId, current);
      if (!outcome) return reply.code(409).send({ code: 'ZALO_SYNC_CANNOT_CANCEL' });
      await updateHistoryRun(scope, operationId, outcome);
      return { operation: await operations.read(scope, { operationId, target: 'history' }) };
    },
  );

  for (const path of [base, base + '/:operationId']) {
    app.get<{ Params: { id: string; operationId?: string }; Querystring: { target?: unknown } }>(path, {
      preHandler: requireGrant('zalo_account', 'access'),
    }, async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { id: accountId, operationId } = request.params;
      const actor = await liveActor(request.user.orgId, request.user.id);
      if (!actor) return reply.code(401).send({ error: 'The sync operator is inactive.' });
      request.user.role = actor.role;
      if (!await requireAccountVisible(request, reply, accountId)) return;
      if (request.mcpProvenance?.source === 'pat' && !await checkAccess(request, reply, accountId, 'read')) return;
      const target = targetOf(request.query.target);
      if ((request.query.target !== undefined && !target) ||
        (operationId !== undefined && !/^[a-f0-9-]{36}$/.test(operationId)))
        return reply.code(400).send({ error: 'Invalid sync operation lookup.' });
      const scope = { orgId: request.user.orgId, accountId, actorId: request.user.id };
      const redis = await getRedis();
      const live = redis?.status === 'ready'
        ? await new ZaloSyncOperations(redis).read(scope, { operationId, target })
        : null;
      const archived = (!live && !request.mcpProvenance && target !== 'contacts')
        ? await readHistoryRun(scope, { operationId })
        : null;
      if (!live && !archived && redis?.status !== 'ready' && target !== 'history') {
        return reply.code(503).send({ code: 'ZALO_SYNC_UNAVAILABLE' });
      }
      const operation = live ?? archived;
      if ((target === 'history' || operation?.target === 'history') && !await historyPrivacyAllowed(scope, request)) {
        return reply.code(403).send({ code: 'PRIVACY_LOCKED', error: 'Cần mở khoá nick riêng tư.' });
      }
      if (operationId && (!operation || operation.target === 'phone-probe')) return reply.code(404).send({ error: 'Sync operation not found.' });
      return { operation };
    });
  }
  registerPhoneProbeRoutes(app);
}

const phoneProbePath = '/api/v1/zalo-accounts/:id/phone-history-probe';

function phoneProbeHosts() {
  const configured = envValue('ZALO_PHONE_PROBE_HOSTS');
  const discover = envValue('ZALO_PHONE_PROBE_DISCOVER_HOST') === '1';
  const hosts = (configured || (discover ? '' : 'trans-bin.zaloapp.com')).split(',')
    .map(part => part.trim().toLowerCase()).filter(Boolean);
  return new Set(hosts);
}

type PhoneViewer = { user: FastifyRequest['user']; headers: { cookie?: string } };
async function canProbePhone(scope: Scope, viewer: PhoneViewer) {
  const account = await prisma.zaloAccount.findFirst({
    where: { id: scope.accountId, orgId: scope.orgId, archivedAt: null, ownerUserId: scope.actorId },
    select: { ownerUserId: true, privacyMode: true },
  });
  return !!account && account.ownerUserId === scope.actorId &&
    !!await liveActor(scope.orgId, scope.actorId) && await userHasGrant(scope.actorId, 'zalo_account', 'edit') &&
    canSeeConversationContent({ zaloAccount: account }, await buildPrivacyContext(viewer));
}

function registerPhoneProbeRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>(phoneProbePath, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const scope = { orgId: request.user.orgId, actorId: request.user.id, accountId: request.params.id };
    if (request.mcpProvenance || !await canProbePhone(scope, request)) {
      return { enabled: false };
    }
    const store = await operationStore(reply);
    if (!store) return;
    const redis = await getRedis();
    const retained = redis ? await new PhoneBackupStage(redis, envValue('ENCRYPTION_KEY')).has(scope) : false;
    return { enabled: true, retained, operation: await store.read(scope, { target: 'phone-probe', actorId: scope.actorId }) };
  });
  app.post<{ Params: { id: string; operationId: string } }>(phoneProbePath + '/:operationId/cancel',
    { preHandler: requireGrant('zalo_account', 'edit') }, async (request, reply) => {
      const { id: accountId, operationId } = request.params;
      const scope = { orgId: request.user.orgId, actorId: request.user.id, accountId };
      if (request.mcpProvenance || !await canProbePhone(scope, request)) {
        return reply.code(404).send();
      }
      const store = await operationStore(reply);
      if (!store) return;
      const current = await store.read(scope, { operationId, target: 'phone-probe', actorId: scope.actorId });
      if (current?.target !== 'phone-probe') return reply.code(404).send();
      const redis = await getRedis();
      const stageKey = redis && new PhoneBackupStage(redis, envValue('ENCRYPTION_KEY')).scopeKey(scope);
      if (!await store.cancel(scope, operationId, current, stageKey ?? undefined)) return reply.code(409).send();
      return { operation: await store.read(scope, { operationId, target: 'phone-probe', actorId: scope.actorId }) };
    });

  app.post<{ Params: { id: string }; Body: { confirm?: unknown; idempotencyKey?: unknown; syncAll?: unknown; resume?: unknown } }>(
    phoneProbePath, { preHandler: requireGrant('zalo_account', 'edit') }, async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const scope = { orgId: request.user.orgId, actorId: request.user.id, accountId: request.params.id };
      const viewer = { user: request.user, headers: { cookie: request.headers.cookie } };
      const hosts = phoneProbeHosts();
      if (request.mcpProvenance || !await canProbePhone(scope, viewer)) {
        return reply.code(403).send({ code: 'ZALO_PHONE_PROBE_FORBIDDEN', error: 'Không thể kiểm tra sao lưu trên tài khoản này.' });
      }
      const syncAll = request.body?.syncAll === true;
      const resumeOnly = request.body?.resume === true;
      const key = request.body?.idempotencyKey;
      if (request.body?.confirm !== true || typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) {
        return reply.code(400).send({ code: 'ZALO_SYNC_INPUT_INVALID' });
      }
      const instance = await currentApi(scope).catch(() => null);
      if (!instance) return reply.code(409).send({ code: 'ZALO_SYNC_NOT_CONNECTED' });
      const store = await operationStore(reply);
      if (!store) return;
      const redis = await getRedis();
      if (!redis) return reply.code(503).send({ code: 'ZALO_PHONE_STAGING_UNAVAILABLE' });
      const staging = new PhoneBackupStage(redis, envValue('ENCRYPTION_KEY'));
      try { if (hosts.size) staging.assertReady(); }
      catch { return reply.code(503).send({ code: 'ZALO_PHONE_STAGING_UNAVAILABLE' }); }
      const admission = await store.start(scope, scope.actorId, 'phone-probe', key, !syncing.has(scope.accountId));
      if (!admission || admission.requestStatus === 'busy' || admission.requestStatus === 'conflict') {
        return reply.code(409).send({ code: 'ZALO_SYNC_RUNNING' });
      }
      if (admission.requestStatus === 'accepted') setImmediate(() => {
        void withTenant(scope.orgId, () => store.run(scope, admission.operation.operationId, async (lease, progress) => {
          const operationId = admission.operation.operationId;
          const discard = () => store.changePhoneStage(scope, operationId, staging.scopeKey(scope));
          const checkpoint = async () => {
            await lease();
            if (!await canProbePhone(scope, viewer)) throw new PhoneSyncError('ZALO_SYNC_SCOPE_REVOKED');
            const current = await currentApi(scope);
            if (current.api !== instance.api || current.epoch !== instance.epoch)
              throw new PhoneSyncError('ZALO_SYNC_SESSION_CHANGED');
          };
          const controller = new AbortController();
          let checking = false;
          const timer = setInterval(() => {
            if (checking) return;
            checking = true;
            void checkpoint().catch(() => controller.abort()).finally(() => { checking = false; });
          }, 2000);
          timer.unref();
          let bytes: Buffer | undefined;
          let outcome: SyncOutcome;
          try {
            await checkpoint();
            if (hosts.size === 0) {
              const { info } = await receivePhoneBackup(instance.api, checkpoint, stage => progress({}, stage));
              const hostname = discoverPhoneBackupHost(info.url);
              logger.info('[zalo-phone] Backup hostname observed', { hostname });
              outcome = { status: 'partial', code: 'ZALO_PHONE_BACKUP_HOST_OBSERVED' };
            } else {
              const providerAccountId = String(instance.api.getOwnId());
              if (!/^\d{1,20}$/.test(providerAccountId)) throw new PhoneSyncError('ZALO_PHONE_ACCOUNT_UNVERIFIED');
              let backup;
              try { backup = await staging.load(scope); }
              catch (error) {
                if (error instanceof PhoneSyncError && error.code === 'ZALO_PHONE_STAGING_INVALID') await discard();
                throw error;
              }
              if (backup) {
                bytes = backup.bytes;
                if (backup.providerAccountId !== providerAccountId) {
                  await discard();
                  throw new PhoneSyncError('ZALO_PHONE_ACCOUNT_UNVERIFIED');
                }
              } else {
                if (resumeOnly) throw new PhoneSyncError('ZALO_PHONE_STAGING_EXPIRED');
                const { info, privateKey } = await receivePhoneBackup(instance.api, checkpoint, stage => progress({}, stage));
                await progress({}, 'downloading');
                bytes = await downloadPhoneBackup(info, hosts, controller.signal, instance.api.getContext());
                await checkpoint();
                backup = { bytes, encryptedKey: info.encryptedKey, privateKey, providerAccountId };
                await staging.save(scope, backup, (name, envelope, ttl) =>
                  store.changePhoneStage(scope, operationId, name, envelope, ttl));
              }
              await checkpoint();
              await progress({}, 'inspecting');
              const { layouts, nameShapes, conversations, unreadableEntries, ...archive } =
                await inspectPhoneBackup(backup.bytes, backup.encryptedKey, backup.privateKey, controller.signal, true, syncAll);
              if (layouts?.length && envValue('ZALO_PHONE_PROBE_HOSTS')) {
                logger.info('[zalo-phone] Observed SQLite schema', JSON.stringify({ layouts, nameShapes }));
              }
              await checkpoint();
              if (syncAll && conversations?.length) {
                const unreadable = (unreadableEntries ?? 0) + (archive.sqliteSkipped ?? 0);
                await progress(archive, 'importing_phone');
                const imported = await importPhoneHistory(scope, instance.api, providerAccountId, conversations, unreadable,
                  checkpoint, result => progress({ ...archive, ...result }, 'importing_phone'));
                await checkpoint();
                outcome = { ...imported, result: { ...archive, ...imported.result } };
              } else {
                outcome = { status: 'partial', code: 'ZALO_PHONE_SCHEMA_UNVERIFIED', result: archive };
              }
            }
          } catch (error) {
            if (error instanceof PhoneDownloadError) {
              logger.warn('[zalo-phone] Backup download diagnostic', {
                operationId: admission.operation.operationId, code: error.code, ...error.diagnostic,
              });
            }
            outcome = { status: 'failed', code: error instanceof PhoneSyncError || error instanceof SyncUnavailable
              ? error.code : 'ZALO_PHONE_PROBE_FAILED' };
          } finally {
            clearInterval(timer);
            controller.abort();
            bytes?.fill(0);
          }
          logger.info('[zalo-phone] Staging probe outcome', { accountId: scope.accountId, actorId: scope.actorId,
            operationId: admission.operation.operationId, status: outcome.status, code: outcome.code });
          if (!syncAll) return outcome;
          await checkpoint();
          await progress(outcome.result ?? {}, 'history');
          const history = await executeSync(scope, 'history', lease, undefined,
            (result, phase) => progress({ ...outcome.result, ...result }, phase === 'media' ? 'history_media' : 'history'),
            undefined, undefined, () => canProbePhone(scope, viewer));
          if (outcome.status === 'completed' && history.code !== 'ZALO_SYNC_FAILED'
            && isHistoryMediaEnabled() && !history.result?.media_retryable && !history.result?.media_pending
            && await canProbePhone(scope, viewer)) {
            await store.changePhoneStage(scope, admission.operation.operationId, staging.scopeKey(scope));
          }
          const status = history.status === 'completed' && outcome.status === 'completed' ? 'completed'
            : history.status === 'failed' && outcome.status === 'failed' ? 'failed' : 'partial';
          return {
            status, result: { ...outcome.result, ...history.result },
            sources: { phone: outcome, history },
          };

        }), { userId: scope.actorId, role: request.user.role }).catch(() => logger.warn('[zalo-phone] Could not finish staging probe'));
      });
      return reply.code(admission.operation.status === 'pending' ? 202 : 200).send(admission);
    });
}

async function syncContacts(
  accountId: string, orgId: string, api: any, progress: ContactCounts, checkpoint?: () => Promise<void>, nickBound = false,
) {
  await checkpoint?.();
  const result = await zaloOps.getAllFriends(accountId);
  await checkpoint?.();
  const friends = Object.values(result || {}) as any[];
  progress.total = friends.length;
  let lastCheck = Date.now();
  for (const friend of friends) {
    if (checkpoint && Date.now() - lastCheck >= 5000) {
      await checkpoint();
      lastCheck = Date.now();
    }
    const uid = friend.userId || friend.uid || '';
    if (!uid) continue;
    const resolved = await resolveOrCreateContact({
      orgId,
      zaloAccountId: accountId,
      zaloUidInNick: uid,
      zaloGlobalId: friend.globalId || null,
      zaloUsername: friend.username || null,
      phone: friend.phoneNumber || null,
      fallbackFullName: friend.zaloName || friend.zalo_name || friend.displayName || friend.display_name || null,
      fallbackAvatarUrl: friend.avatar || null,
      enrichViaGetUserInfo: false,
    });
    if (resolved.created) progress.created++;
    else progress.updated++;
  }
  if (checkpoint) await checkpoint();
  progress.linked = await linkOrphanedConversations(accountId, orgId, api, checkpoint, count => { progress.linked = count; }, nickBound);
  logger.info(`[sync] Zalo contacts: ${progress.created} created, ${progress.updated} updated, ${progress.linked} conversations linked`);
}

/**
 * Find conversations with no linked contact and resolve them via Zalo API.
 * Creates missing contacts and links them to their conversations.
 */
async function linkOrphanedConversations(
  accountId: string,
  orgId: string,
  api: any,
  checkpoint?: () => Promise<void>,
  onProgress?: (linked: number) => void,
  nickBound = false,
): Promise<number> {
  const orphaned = await prisma.conversation.findMany({
    where: { orgId, zaloAccountId: accountId, contactId: null, threadType: 'user' },
    select: { id: true, externalThreadId: true },
  });

  if (orphaned.length === 0) return 0;

  let linked = 0;
  for (const conv of orphaned) {
    const uid = conv.externalThreadId;
    if (!uid) continue;

    // Check if contact already exists for this UID
    let contact = await prisma.contact.findFirst({
      where: { orgId, ...(nickBound
        ? { friends: { some: { orgId, zaloAccountId: accountId, zaloUidInNick: uid } } }
        : { zaloUid: uid }) },
      select: { id: true },
    });

    if (!contact) {
      // Resolve name from Zalo API
      let zaloName = '';
      let avatar = '';
      let phone = '';
      if (checkpoint) await checkpoint();
      try {
        const result = await api.getUserInfo(uid);
        const profiles = result?.changed_profiles || {};
        const profile = profiles[uid] || profiles[`${uid}_0`];
        if (profile) {
          zaloName = profile.zaloName || profile.zalo_name || profile.displayName || profile.display_name || '';
          avatar = profile.avatar || '';
          phone = profile.phoneNumber || '';
        }
      } catch (err) {
        logger.warn(`[sync] getUserInfo failed for ${uid}:`, err);
      }

      await checkpoint?.();
      contact = nickBound ? await resolveOrCreateContact({
        orgId, zaloAccountId: accountId, zaloUidInNick: uid, fallbackFullName: zaloName || null,
        fallbackAvatarUrl: avatar || null, phone: phone || null, enrichViaGetUserInfo: false,
      }) : await prisma.contact.create({
        data: {
          id: randomUUID(),
          orgId,
          zaloUid: uid,
          fullName: zaloName || 'Unknown',
          avatarUrl: avatar || null,
          phone: phone || null,
        },
        select: { id: true },
      });
    }

    if (nickBound) await checkpoint?.();
    await prisma.conversation.update({
      where: { id: conv.id },
      data: { contactId: contact.id },
    });
    linked++;
    onProgress?.(linked);
  }

  logger.info(`[sync] Linked ${linked} orphaned conversations for account ${accountId}`);
  return linked;
}
