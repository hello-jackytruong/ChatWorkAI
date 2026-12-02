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
import { zaloOps } from '../../shared/zalo-operations.js';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { resolveAccount, checkAccess, handleError } from './zalo-route-helpers.js';
import { enqueueGroupScan } from './group-scan-queue.js';

const privateFields = { mcpProvenance: true } as const;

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
      const viaMcp = request.headers['x-zalocrm-mcp-client'] === 'stdio' || Boolean(request.headers['x-zalocrm-mcp-credential']);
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
        const where = { zaloAccountId: accountId, orgId: account.orgId, state: { in: ['queued', 'running'] } };
        const existing = await prisma.groupScan.findFirst({ where, orderBy: { createdAt: 'desc' }, omit: privateFields });
        if (existing) return alreadyRunning(existing);

        const ids = all
          ? Object.keys(((await zaloOps.getAllGroups(accountId)) as { gridVerMap?: Record<string, string> } | null)?.gridVerMap ?? {})
          : [...new Set(groupIds!)];
        if (ids.length > MAX_GROUPS_PER_SCAN) {
          return reply.status(400).send({ error: 'Select a smaller set of groups' });
        }
        if (viaMcp && !(await checkAccess(request, reply, accountId, 'read'))) return;
        const { scan, created } = await tenantTransaction(async (tx) => {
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
        if (!created) return alreadyRunning(scan);
        if (!await ensureQueued(scan)) {
          if (viaMcp) return reply.status(202).send({ scan, queuePending: true });
          return reply.status(503).send({ error: 'Could not reach scan queue', code: 'GROUP_SCAN_QUEUE_UNAVAILABLE', scan });
        }
        return reply.status(201).send({ scan });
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
        await resolveAccount(accountId, request.user!.orgId);
        if (!(await checkAccess(request, reply, accountId, 'read'))) return;

        const scan = await prisma.groupScan.findFirst({
          where: { id: scanId, zaloAccountId: accountId, orgId: request.user!.orgId }, omit: privateFields,
        });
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
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'read'))) return;

      const scan = await prisma.groupScan.findFirst({
        where: { id: scanId, zaloAccountId: accountId, orgId: request.user!.orgId },
        select: { groupIds: true },
      });
      if (!scan) return reply.status(404).send({ error: 'Scan not found' });

      const groupIds: string[] = Array.isArray(scan.groupIds)
        ? (scan.groupIds as unknown[]).map(String)
        : [];

      const pageNum = Math.max(1, parseInt(page ?? '1', 10) || 1);
      const limitNum = Math.min(200, Math.max(1, parseInt(limit ?? '50', 10) || 50));

      const orgId = request.user!.orgId;
      return await tenantTransaction(async tx => {
        const hidden = await tx.groupRoster.findMany({
          where: { orgId, zaloAccountId: accountId, groupId: { in: groupIds }, status: { in: ['hidden', 'revoked'] } },
          select: { groupId: true },
        });
        const excluded = new Set(hidden.map(row => row.groupId));
        const where = {
          orgId, zaloAccountId: accountId, groupId: { in: groupIds.filter(id => !excluded.has(id)) },
          leftAt: null, isFriend: isFriend === 'true' ? true : isFriend === 'false' ? false : undefined,
        };
        const members = await tx.groupMember.findMany({
          where, orderBy: { lastSeenAt: 'desc' }, skip: (pageNum - 1) * limitNum, take: limitNum,
        });
        const total = await tx.groupMember.count({ where });
        return { members, total, page: pageNum, limit: limitNum };
      }, { isolationLevel: 'RepeatableRead' });
    } catch (err) {
      return handleError(reply, err, 'getGroupScanMembers');
    }
  });
}
