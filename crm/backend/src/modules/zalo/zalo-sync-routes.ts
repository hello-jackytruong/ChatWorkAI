/**
 * zalo-sync-routes.ts — Endpoints to sync Zalo friends/contacts to CRM contacts.
 * Requires owner or admin role.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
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

const syncing = new Set<string>();
const base = '/api/v1/zalo-accounts/:id/sync-operations';
const targetOf = (value: unknown): SyncTarget | undefined => value === 'contacts' || value === 'history' ? value : undefined;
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

async function executeSync(scope: Scope, target: SyncTarget, lease: () => Promise<void>, provenance?: McpProvenance): Promise<SyncOutcome> {
  const contacts = emptyContacts();
  const history = emptyHistory();
  const result = target === 'contacts' ? contacts : history;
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
      const current = await currentApi(scope);
      if (current.api !== api || current.epoch !== epoch) throw new SyncUnavailable('ZALO_SYNC_SESSION_CHANGED');
    };
    if (target === 'contacts') await syncContacts(scope.accountId, scope.orgId, api, contacts, checkpoint, provenance?.source === 'pat');
    else await backfillAccountHistory(api, scope.accountId, { result: history, checkpoint });
    await checkpoint();
    if (history.errors) return { status: progressed() ? 'partial' : 'failed', code: 'ZALO_SYNC_INCOMPLETE', result: { ...result } };
    return { status: 'completed', result: { ...result } };
  } catch (error) {
    const code = error instanceof SyncUnavailable ? error.code : limited(error) ? 'ZALO_SYNC_RATE_LIMITED' : 'ZALO_SYNC_FAILED';
    return { status: progressed() ? 'partial' : 'failed', code, result: { ...result } };
  }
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
      const instance = zaloPool.getInstance(id);
      if (!instance?.api) return reply.status(400).send({ error: 'Zalo account not connected' });

      if (syncing.has(id)) return reply.status(409).send({ error: 'Sync already running', code: 'ZALO_SYNC_RUNNING' });
      syncing.add(id);
      try {
        const result = await backfillAccountHistory(instance.api, id);
        return { success: true, ...result };
      } catch (err) {
        logger.error('[sync] Zalo history sync error:', err);
        return reply.status(500).send({ error: 'Sync history failed', code: 'ZALO_SYNC_FAILED' });
      } finally { syncing.delete(id); }
    }
  );

  app.post<{
    Params: { id: string };
    Body: { target?: unknown; idempotencyKey?: unknown; confirm?: unknown };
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

    const operations = await operationStore(reply);
    if (!operations) return;
    const scope = { orgId, accountId, actorId };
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
    if (!admission) return reply.code(409).send({ code: blocked, error: 'The nick is not ready for a new sync.' });
    if (admission.requestStatus === 'conflict')
      return reply.code(409).send({ code: 'ZALO_SYNC_KEY_CONFLICT', error: 'This idempotency key belongs to another sync target.' });

    if (admission.requestStatus === 'accepted') {
      // The SDK session lives in this process. Acknowledge the record before doing network work.
      const locallyBusy = syncing.has(accountId);
      if (!locallyBusy) syncing.add(accountId);
      setImmediate(() => {
        void withTenant(orgId, () => operations.run(scope, admission.operation.operationId, async checkpoint => locallyBusy
          ? { status: 'failed', code: 'ZALO_SYNC_RUNNING' }
          : executeSync(scope, target, checkpoint, provenance)), { userId: actorId, role })
          .then(outcome => recordMcpJobOutcome(provenance, admission.operation.operationId, 'zalo_sync_job',
            !outcome ? 'unknown' : outcome.status === 'completed' ? 'success' :
              outcome.code?.startsWith('MCP_') && outcome.status === 'failed' ? 'denied' : outcome.status, outcome?.code))
          .catch(() => logger.warn('[sync] Could not persist operation outcome', { operationId: admission.operation.operationId }))
          .finally(() => { if (!locallyBusy) syncing.delete(accountId); });
      });
    }
    return reply.code(admission.operation.status === 'pending' && admission.requestStatus !== 'busy' ? 202 : 200).send(admission);
  });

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
      const operations = await operationStore(reply);
      if (!operations) return;
      const operation = await operations.read({ orgId: request.user.orgId, accountId }, { operationId, target });
      if (operationId && !operation) return reply.code(404).send({ error: 'Sync operation not found.' });
      return { operation };
    });
  }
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
