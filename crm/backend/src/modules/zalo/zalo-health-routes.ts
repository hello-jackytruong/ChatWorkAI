import type { Prisma } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { getNickDayMetricsBatch } from './nick-metrics-service.js';
import { ALL_CATEGORIES, DEFAULT_SDK_LIMITS } from './sdk-limit-service.js';
import { uptimeWindowBatch } from './status-log-service.js';
import { zaloPool } from './zalo-pool.js';
import { getZaloScope } from './zalo-scope.js';

const prefix = '/api/v1/zalo-accounts';
const idPattern = '^[a-zA-Z0-9_:-]{1,160}$';
const observedStates = ['connected', 'connecting', 'qr_pending', 'disconnected', 'auth_failed', 'expired', 'error'] as const;
const storedStates = ['disconnected', 'auth_failed', 'expired', 'error'] as const;
const states = [...observedStates, 'unknown', 'archived'] as const;
type HealthStatus = typeof states[number];
type Visibility = {
  orgId: string; activeIds: string[];
  active: Prisma.ZaloAccountWhereInput; archived: Prisma.ZaloAccountWhereInput;
};
type ListQuery = { limit?: number; cursor?: string; status?: HealthStatus; includeArchived?: boolean };
type ById = { Params: { id: string } };

const select = {
  id: true, displayName: true, status: true, lastConnectedAt: true, disconnectedAt: true,
  disconnectReason: true, archivedAt: true, dailyStrangerMessageCap: true,
} satisfies Prisma.ZaloAccountSelect;
type Account = Prisma.ZaloAccountGetPayload<{ select: typeof select }>;

const validObserved = new Set<string>(observedStates);
const validStored = new Set<string>(storedStates);

async function visibility(request: FastifyRequest): Promise<Visibility> {
  const { id, orgId, role } = request.user!;
  const scope = await getZaloScope(id, orgId, role);
  const patNickIds = request.mcpPatNickScope;
  const activeIds = patNickIds ? scope.accessibleIds.filter(accountId => patNickIds.includes(accountId)) : scope.accessibleIds;
  return {
    orgId, activeIds,
    active: { archivedAt: null, id: { in: activeIds }, ...(patNickIds && { privacyMode: 'sub' }) },
    archived: {
      archivedAt: { not: null },
      ...(!scope.isOrgAdmin && { ownerUserId: id }),
      ...(patNickIds && { id: { in: [] } }),
    },
  };
}

function snapshot(ids: string[]) {
  const statuses = new Map<string, string>();
  for (const id of ids) {
    const status = zaloPool.getObservedStatus(id);
    if (status && validObserved.has(status)) statuses.set(id, status);
  }
  return statuses;
}

function statusWhere(status: HealthStatus, live: Map<string, string>): Prisma.ZaloAccountWhereInput {
  if (status === 'archived') return { archivedAt: { not: null } };
  const liveIds = [...live.keys()];
  if (status === 'unknown') {
    return { archivedAt: null, OR: [{ id: { notIn: liveIds }, status: { notIn: [...storedStates] } }] };
  }

  const matchingLiveIds = [...live].filter(([, value]) => value === status).map(([id]) => id);
  const matches: Prisma.ZaloAccountWhereInput[] = [{ id: { in: matchingLiveIds } }];
  if (validStored.has(status)) matches.push({ id: { notIn: liveIds }, status });
  return { archivedAt: null, OR: matches };
}

function describe(account: Account, live: Map<string, string>, observedAt: Date) {
  const current = account.archivedAt ? undefined : live.get(account.id);
  const stored = validStored.has(account.status);
  const status = (account.archivedAt ? 'archived' : current ?? (stored ? account.status : 'unknown')) as HealthStatus;
  const reason = account.disconnectReason === 'manual' || account.disconnectReason === 'passive'
    ? account.disconnectReason : null;
  const needsAuthentication = status === 'auth_failed' || status === 'expired' ||
    status === 'qr_pending' || reason === 'manual';
  let requiresLogin: boolean | null = null;
  if (status === 'connected') requiresLogin = false;
  else if (!account.archivedAt && needsAuthentication) requiresLogin = true;
  return {
    id: account.id, displayName: account.displayName, status, storedStatus: account.status,
    statusSource: current ? 'pool' : account.archivedAt || stored ? 'stored' : 'unobserved',
    observedAt: current ? observedAt : null, lastConnectedAt: account.lastConnectedAt,
    disconnectedAt: account.disconnectedAt, disconnectReason: reason, archivedAt: account.archivedAt,
    requiresLogin, syncStatus: 'not_tracked',
  };
}

async function enrich(accounts: Account[], orgId: string, live: Map<string, string>, now: Date) {
  if (!accounts.length) return [];
  const ids = accounts.map(({ id }) => id);
  const [daily, uptime, activity] = await Promise.all([
    getNickDayMetricsBatch(ids, now),
    uptimeWindowBatch(ids, 7),
    prisma.conversation.groupBy({
      by: ['zaloAccountId'], where: { orgId, zaloAccountId: { in: ids } }, _max: { lastMessageAt: true },
    }),
  ]);
  const lastMessage = new Map(activity.map(({ zaloAccountId, _max }) => [zaloAccountId, _max.lastMessageAt]));
  return accounts.map((account) => {
    const day = daily.get(account.id);
    const interval = uptime.get(account.id);
    return {
      ...describe(account, live, now),
      lastActivityAt: lastMessage.get(account.id) ?? account.lastConnectedAt,
      uptime: { days: 7, percent: interval?.effectiveWindowMs ? interval.uptimePct : null,
        observedMilliseconds: interval?.effectiveWindowMs ?? 0 },
      today: { sent: day?.msgSentTotal ?? 0, received: day?.msgReceivedTotal ?? 0,
        sentToStrangers: day?.msgSentToStrangers ?? 0, strangerCap: account.dailyStrangerMessageCap,
        sentByBot: day?.msgSentByBot ?? 0 },
    };
  });
}

async function sdkLimits(orgId: string, accountId?: string) {
  const rows = await prisma.sdkLimit.findMany({
    where: { orgId, ...(accountId
      ? { OR: [{ zaloAccountId: accountId }, { zaloAccountId: null }] } : { zaloAccountId: null }) },
    select: { zaloAccountId: true, category: true, dailyLimit: true, burstLimit: true, burstWindowMs: true },
  });
  const defaults = new Map(rows.filter((row) => row.zaloAccountId === null).map((row) => [row.category, row]));
  const overrides = new Map(rows.filter((row) => row.zaloAccountId !== null).map((row) => [row.category, row]));
  const limits = Object.fromEntries(ALL_CATEGORIES.map((category) => {
    const row = overrides.get(category) ?? defaults.get(category);
    return [category, row ? {
      daily: row.dailyLimit, burst: row.burstLimit, burstWindowMs: row.burstWindowMs,
      source: row.zaloAccountId ? 'nick_override' : 'organization',
    } : { ...DEFAULT_SDK_LIMITS[category], source: 'default' }];
  }));
  return { accountId: accountId ?? null, limits };
}

export async function zaloHealthRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);
  const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: idPattern } } };
  const missingNick = { error: 'Account not found', code: 'ZALO_ACCOUNT_NOT_FOUND' };

  app.get<{ Querystring: ListQuery }>(prefix + '/health', { schema: { querystring: {
    type: 'object', properties: {
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      cursor: { type: 'string', pattern: idPattern },
      status: { type: 'string', enum: states }, includeArchived: { type: 'boolean' },
    },
  } } }, async (request) => {
    const { orgId, activeIds, active, archived } = await visibility(request);
    const { cursor, limit = 20, status, includeArchived } = request.query;
    const now = new Date();
    const live = status && status !== 'archived' ? snapshot(activeIds) : undefined;
    const where = status === 'archived' ? archived : status && live ? { AND: [active, statusWhere(status, live)] }
      : includeArchived ? { OR: [active, archived] } : active;
    const rows = await prisma.zaloAccount.findMany({
      where: { orgId, AND: [where, ...(cursor ? [{ id: { gt: cursor } }] : [])] },
      select, orderBy: { id: 'asc' }, take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const observation = live ?? snapshot(page.filter((account) => !account.archivedAt).map(({ id }) => id));
    return { accounts: await enrich(page, orgId, observation, now),
      nextCursor: rows.length > limit ? page.at(-1)?.id : null };
  });

  app.get<ById>(prefix + '/health/:id', { schema: { params: idParams } }, async (request, reply) => {
    const { orgId, active, archived } = await visibility(request);
    const id = request.params.id;
    const row = await prisma.zaloAccount.findFirst({ where: { orgId, id, OR: [active, archived] }, select });
    if (!row) return reply.code(404).send(missingNick);
    const [result] = await enrich([row], orgId, snapshot(row.archivedAt ? [] : [id]), new Date());
    return result;
  });

  app.get(prefix + '/health-summary', async (request) => {
    const { orgId, active } = await visibility(request);
    const accounts = await prisma.zaloAccount.findMany({ where: { orgId, ...active }, select });
    const now = new Date();
    const activeIds = accounts.map(({ id }) => id);
    const live = snapshot(activeIds);
    const [daily, uptime] = await Promise.all([getNickDayMetricsBatch(activeIds, now), uptimeWindowBatch(activeIds, 7)]);
    const byStatus = Object.fromEntries(states.map((state) => [state, 0])) as Record<HealthStatus, number>;
    const today = { sent: 0, received: 0, sentByBot: 0, sentToStrangers: 0 };
    let uptimeSum = 0;
    let measuredNicks = 0;
    for (const account of accounts) {
      byStatus[describe(account, live, now).status]++;
      const day = daily.get(account.id);
      today.sent += day?.msgSentTotal ?? 0;
      today.received += day?.msgReceivedTotal ?? 0;
      today.sentByBot += day?.msgSentByBot ?? 0;
      today.sentToStrangers += day?.msgSentToStrangers ?? 0;
      const measured = uptime.get(account.id);
      if (measured?.effectiveWindowMs) {
        uptimeSum += measured.uptimePct;
        measuredNicks++;
      }
    }
    return { total: accounts.length, byStatus, today, uptime: { days: 7, measuredNicks,
      averagePercent: measuredNicks ? Math.round(uptimeSum / measuredNicks * 10) / 10 : null } };
  });

  app.get<ById>(prefix + '/health/:id/sdk-limits', { schema: { params: idParams } }, async (request, reply) => {
    const { orgId, active } = await visibility(request);
    const id = request.params.id;
    if (!await prisma.zaloAccount.findFirst({ where: { orgId, AND: [active, { id }] }, select: { id: true } })) {
      return reply.code(404).send(missingNick);
    }
    return sdkLimits(orgId, id);
  });
  app.get(prefix + '/health-sdk-limits', { preHandler: requireGrant('settings', 'edit') },
    (request) => sdkLimits(request.user!.orgId));
}
