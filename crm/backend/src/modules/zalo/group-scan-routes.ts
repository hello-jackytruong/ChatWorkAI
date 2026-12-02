/**
 * group-scan-routes.ts — E1 Quét group (🟢 Community).
 * Routes: /api/v1/zalo-accounts/:accountId/group-scans
 *   POST   /                       — tạo scan (selected|all) + enqueue
 *   GET    /:scanId                — trạng thái scan
 *   GET    /:scanId/members        — roster (filter isFriend, phân trang)
 *
 * Auth/error: mirror group-routes.ts (authMiddleware + resolveAccount +
 * checkAccess('read') + handleError).
 */
import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import { authorizeMcpDispatch } from '../mcp-auth/workspace-policy.js';
import { zaloOps } from '../../shared/zalo-operations.js';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { resolveAccount, checkAccess, handleError, currentZaloGroupIds } from './zalo-route-helpers.js';
import { enqueueGroupScan } from './group-scan-queue.js';
import { groupsWithVisibleRosters } from './group-roster.js';

const privateFields = { mcpProvenance: true } as const;
const scanProjection = {
  id: true, scope: true, state: true, totalGroups: true, scannedGroups: true, memberCount: true,
  friendCount: true, startedAt: true, completedAt: true,
} as const;
const selectedGroupIds = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];

const MAX_GROUPS_PER_SCAN = 5000;

export async function groupScanRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);

  const BASE = '/api/v1/zalo-accounts/:accountId/group-scans';

  async function ensureQueued(scan: { id: string; state: string }) {
    if (scan.state !== 'queued') return true;
    try {
      await enqueueGroupScan(scan.id);
      return true;
    } catch {
      return false;
    }
  }

  // ── Create scan ───────────────────────────────────────────────────────────
  app.post<{ Params: { accountId: string }; Body: { groupIds?: string[]; all?: boolean } }>(
    BASE,
    async (request, reply) => {
      const { accountId } = request.params;
      const { groupIds, all } = request.body ?? {};
      if (all !== undefined && typeof all !== 'boolean' || all && groupIds?.length ||
          !all && (!Array.isArray(groupIds) || !groupIds.length ||
            groupIds.some((id) => typeof id !== 'string' || !/^[\w:-]{1,160}$/.test(id)))) {
        return reply.status(400).send({ error: 'Provide all=true or valid selected group IDs' });
      }
      if (Array.isArray(groupIds) && groupIds.length > MAX_GROUPS_PER_SCAN) {
        return reply.status(400).send({ error: `too many groupIds (max ${MAX_GROUPS_PER_SCAN})` });
      }
      const user = request.user!;
      const provenance = request.mcpProvenance;
      const isPat = provenance?.source === 'pat';
      const viaMcp = isPat || request.headers['x-zalocrm-mcp-client'] === 'stdio' || Boolean(request.headers['x-zalocrm-mcp-credential']);
      const alreadyRunning = async (scan: { id: string; state: string }) => {
        const scheduled = await ensureQueued(scan);
        return viaMcp
          ? reply.send({ alreadyRunning: true, scan: { id: scan.id, state: scan.state }, ...(scheduled ? {} : { queuePending: true }) })
          : reply.status(409).send({ error: 'a scan is already running for this account', scan });
      };
      try {
        const account = await resolveAccount(accountId, user.orgId);
        if (account.archivedAt) return reply.status(404).send({ error: 'Account archived' });
        if (!(await checkAccess(request, reply, accountId, 'read'))) return;
        const allowedGroups = isPat ? await currentZaloGroupIds(accountId) : undefined;
        if (allowedGroups && !all && groupIds!.some(id => !allowedGroups.has(id))) {
          return reply.status(404).send({ code: 'ZALO_GROUP_NOT_FOUND', error: 'Group not found on the selected nick' });
        }
        if (viaMcp && !(await checkAccess(request, reply, accountId, 'read'))) return;
        const mayEnqueue = async () => {
          if (!isPat) return true;
          let scoped = false;
          const denial = await authorizeMcpDispatch(provenance, true, ids => { scoped = ids.includes(accountId); });
          if (!denial && scoped) return true;
          reply.code(403).send({ code: denial ?? 'MCP_ACCESS_DENIED', error: 'Scan permission has changed' });
          return false;
        };
        const where = { zaloAccountId: accountId, orgId: account.orgId, state: { in: ['queued', 'running'] } };
        const returnExisting = (scan: { id: string; state: string; groupIds: unknown }) =>
          allowedGroups && selectedGroupIds(scan.groupIds).some(id => !allowedGroups.has(id))
            ? reply.status(409).send({ code: 'ZALO_GROUP_SCAN_BUSY', error: 'A scan is already running for this account' })
            : alreadyRunning(scan);
        const existing = await prisma.groupScan.findFirst({ where, orderBy: { createdAt: 'desc' }, omit: privateFields });
        if (existing) return await mayEnqueue() && returnExisting(existing);

        const ids = all
          ? allowedGroups ? [...allowedGroups]
            : Object.keys(((await zaloOps.getAllGroups(accountId)) as { gridVerMap?: Record<string, string> } | null)?.gridVerMap ?? {})
          : [...new Set(groupIds!)];
        if (ids.length > MAX_GROUPS_PER_SCAN) {
          return reply.status(400).send({ error: 'Select a smaller set of groups' });
        }
        if (viaMcp && !(await checkAccess(request, reply, accountId, 'read'))) return;
        const admission = await tenantTransaction(async (tx) => {
          if (!await mayEnqueue()) return;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'group-scan:' + accountId}))`;
          const current = await tx.groupScan.findFirst({ where, orderBy: { createdAt: 'desc' }, omit: privateFields });
          if (current) return { scan: current, created: false };
          const scan = await tx.groupScan.create({ data: {
            orgId: account.orgId, zaloAccountId: accountId, scope: all ? 'all' : 'selected', groupIds: ids,
            state: 'queued', totalGroups: ids.length, ...(viaMcp && { requestedById: user.id }),
            ...(request.mcpProvenance && { mcpProvenance: { ...request.mcpProvenance } }),
          }, omit: privateFields });
          return { scan, created: true };
        });
        if (!admission) return;
        const { scan, created } = admission;
        if (!created) return returnExisting(scan);
        const result = isPat ? {
          id: scan.id, scope: scan.scope, state: scan.state, totalGroups: scan.totalGroups,
        } : scan;
        if (!await ensureQueued(scan)) {
          if (viaMcp) return reply.status(202).send({ scan: result, queuePending: true });
          return reply.status(503).send({ error: 'Could not reach scan queue', code: 'GROUP_SCAN_QUEUE_UNAVAILABLE', scan });
        }
        return reply.status(201).send({ scan: result });
      } catch (err) {
        return handleError(reply, err, 'createGroupScan');
      }
    },
  );

  // ── Scan status ───────────────────────────────────────────────────────────
  app.get<{ Params: { accountId: string; scanId: string } }>(
    `${BASE}/:scanId`,
    async (request, reply) => {
      const { accountId, scanId } = request.params;
      try {
        const account = await resolveAccount(accountId, request.user!.orgId);
        if (!(await checkAccess(request, reply, accountId, 'read'))) return;

        const where = { id: scanId, zaloAccountId: accountId, orgId: request.user!.orgId };
        if (request.mcpProvenance?.source === 'pat') {
          const scan = await prisma.groupScan.findFirst({ where, select: { ...scanProjection, groupIds: true } });
          if (!scan) return reply.status(404).send({ error: 'Scan not found' });
          const { groupIds, ...status } = scan;
          const ids = selectedGroupIds(groupIds);
          if (ids.length) {
            const current = await currentZaloGroupIds(accountId);
            if (ids.some(id => !current.has(id))) return reply.status(404).send({ error: 'Scan not found' });
            const visible = await groupsWithVisibleRosters(accountId, account.zaloUid, ids);
            if (ids.some(id => !visible.has(id))) return reply.status(404).send({ error: 'Scan not found' });
          }
          const hidden = await prisma.groupRoster.count({
            where: { orgId: where.orgId, zaloAccountId: accountId, groupId: { in: ids }, status: { in: ['hidden', 'revoked'] } },
          });
          if (hidden) return reply.status(404).send({ error: 'Scan not found' });
          return { scan: status };
        }
        const scan = await prisma.groupScan.findFirst({ where, omit: privateFields });
        if (!scan) return reply.status(404).send({ error: 'Scan not found' });
        return { scan };
      } catch (err) {
        return handleError(reply, err, 'getGroupScan');
      }
    },
  );

  // ── Roster (members of scan's groups) ─────────────────────────────────────
  app.get<{
    Params: { accountId: string; scanId: string };
    Querystring: { isFriend?: string; page?: string; limit?: string };
  }>(`${BASE}/:scanId/members`, async (request, reply) => {
    const { accountId, scanId } = request.params;
    const { isFriend, page, limit } = request.query;
    try {
      const account = await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'read'))) return;

      const scan = await prisma.groupScan.findFirst({
        where: { id: scanId, zaloAccountId: accountId, orgId: request.user!.orgId },
        select: { groupIds: true },
      });
      if (!scan) return reply.status(404).send({ error: 'Scan not found' });

      const isPat = request.mcpProvenance?.source === 'pat';
      const groupIds = selectedGroupIds(scan.groupIds);
      const current = isPat && groupIds.length ? await currentZaloGroupIds(accountId) : undefined;
      const visible = current && await groupsWithVisibleRosters(accountId, account.zaloUid, groupIds.filter(id => current.has(id)));
      const visibleGroupIds = visible ? groupIds.filter(id => visible.has(id)) : groupIds;

      const pageNum = Math.max(1, parseInt(page ?? '1', 10) || 1);
      const limitNum = Math.min(200, Math.max(1, parseInt(limit ?? '50', 10) || 50));

      const orgId = request.user!.orgId;
      return await tenantTransaction(async tx => {
        const hidden = await tx.groupRoster.findMany({
          where: { orgId, zaloAccountId: accountId, groupId: { in: visibleGroupIds }, status: { in: ['hidden', 'revoked'] } },
          select: { groupId: true },
        });
        const excluded = new Set(hidden.map(row => row.groupId));
        const where = {
          orgId, zaloAccountId: accountId, groupId: { in: visibleGroupIds.filter(id => !excluded.has(id)) },
          leftAt: null, isFriend: isFriend === 'true' ? true : isFriend === 'false' ? false : undefined,
        };
        const members = await tx.groupMember.findMany({
          where, orderBy: [{ lastSeenAt: 'desc' }, { id: 'asc' }], skip: (pageNum - 1) * limitNum, take: limitNum,
          ...(isPat && { select: { groupId: true, memberUid: true, displayName: true, zaloName: true,
            avatarUrl: true, isFriend: true, isOwner: true, isAdmin: true, lastSeenAt: true } }),
        });
        const total = await tx.groupMember.count({ where });
        return { members, total, page: pageNum, limit: limitNum };
      }, { isolationLevel: 'RepeatableRead' });
    } catch (err) {
      return handleError(reply, err, 'getGroupScanMembers');
    }
  });
}
