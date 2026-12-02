import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  actor: { id: 'seller', orgId: 'org-a', role: 'member', email: 'seller@fixture.invalid' },
  account: { findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
  access: { findFirst: vi.fn(), findMany: vi.fn() },
  customerList: { findFirst: vi.fn(), deleteMany: vi.fn(), updateMany: vi.fn() },
  sdkLimit: { findMany: vi.fn(), delete: vi.fn(), create: vi.fn(), update: vi.fn() },
  getInstance: vi.fn(), reconnect: vi.fn(), disconnect: vi.fn(), status: vi.fn(), send: vi.fn(),
  getGroupBoard: vi.fn(), sharePoll: vi.fn(),
  groupScan: { findFirst: vi.fn(), create: vi.fn() }, enqueue: vi.fn(), $executeRaw: vi.fn(),
}));
vi.mock('../src/shared/database/prisma-client.js', () => {
  const prisma = { zaloAccount: fake.account, zaloAccountAccess: fake.access, sdkLimit: fake.sdkLimit, groupScan: fake.groupScan,
    user: { findFirst: vi.fn().mockResolvedValue(null) }, customerList: fake.customerList, $executeRaw: fake.$executeRaw };
  return { prisma, tenantTransaction: async (action: (tx: typeof prisma) => unknown) => action(prisma) };
});
vi.mock('../src/modules/auth/auth-middleware.js', () => ({ authMiddleware: async (req: { user: unknown }) => { req.user = fake.actor; } }));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({
  userHasGrant: async (_actor: string, _resource: string, action: string) => action !== 'view_all',
}));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({
  zaloPool: { getInstance: fake.getInstance, getStatus: fake.status, reconnect: fake.reconnect, disconnect: fake.disconnect },
}));
vi.mock('../src/shared/zalo-operations.js', () => ({
  ZaloOpError: class extends Error {
    constructor(message: string, readonly code: string, readonly statusCode: number) { super(message); }
  },
  zaloOps: { getGroupBoard: fake.getGroupBoard, sharePoll: fake.sharePoll },
}));
vi.mock('../src/modules/zalo/group-scan-queue.js', () => ({ enqueueGroupScan: fake.enqueue }));
vi.mock('../src/modules/lists/list-enrichment-service.js', () => ({ kickoffEnrichment: vi.fn() }));

const { zaloSyncRoutes } = await import('../src/modules/zalo/zalo-sync-routes.js');
const { zaloDashboardRoutes } = await import('../src/modules/zalo/zalo-dashboard-routes.js');
const { groupModerationRoutes } = await import('../src/modules/zalo/group-moderation-routes.js');
const { groupScanRoutes } = await import('../src/modules/zalo/group-scan-routes.js');
const { customerListRoutes } = await import('../src/modules/lists/list-routes.js');

const prefix = '/api/v1/zalo-accounts';
const stdio = { 'x-zalocrm-mcp-client': 'stdio' };
const own = { id: 'own', ownerUserId: 'seller', orgId: 'org-a', status: 'disconnected', archivedAt: null,
  privacyMode: 'sub', disconnectReason: 'manual', sessionData: { imei: 'fixture-imei' } };
const other = { ...own, id: 'other', ownerUserId: 'peer' };
let app: ReturnType<typeof Fastify>;

beforeEach(async () => {
  vi.clearAllMocks();
  fake.status.mockReturnValue('disconnected');
  fake.account.updateMany.mockResolvedValue({ count: 1 });
  fake.sdkLimit.findMany.mockResolvedValue([]);
  fake.getInstance.mockReturnValue({ api: { sendMessage: fake.send } });
  fake.reconnect.mockResolvedValue(undefined);
  fake.getGroupBoard.mockResolvedValue({ items: [] });
  fake.sharePoll.mockResolvedValue({ ok: true });
  fake.groupScan.findFirst.mockResolvedValue({ id: 'scan-1', state: 'running' });
  fake.account.findMany.mockResolvedValue([own, other]);
  fake.account.findFirst.mockImplementation(async ({ where }) => {
    if (where.orgId !== fake.actor.orgId) return null;
    if (where.id === 'own') return own;
    if (where.id === 'other') return other;
    return null;
  });
  fake.access.findFirst.mockResolvedValue({ permission: 'chat' });
  fake.customerList.findFirst.mockImplementation(async ({ where }) => where.createdById ? null : { id: 'list' });
  fake.customerList.deleteMany.mockResolvedValue({ count: 1 });
  fake.customerList.updateMany.mockResolvedValue({ count: 1 });
  app = Fastify();
  for (const routes of [zaloSyncRoutes, zaloDashboardRoutes, groupModerationRoutes, groupScanRoutes, customerListRoutes]) {
    await app.register(routes);
  }
});

afterEach(async () => app?.close());

describe('Zalo and Marketing MCP operations', () => {
  it('blocks foreign and unowned nick sync before touching even a locally connected SDK', async () => {
    for (const [accountId, expected] of [['other', 403], ['foreign', 404]] as const) {
      for (const action of ['sync-contacts', 'sync-history']) {
        const result = await app.inject({ method: 'POST', url: `${prefix}/${accountId}/${action}`, headers: stdio });
        expect(result.statusCode).toBe(expected);
      }
    }
    expect(fake.getInstance).not.toHaveBeenCalled();
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('reports each bulk reconnect outcome without reconnecting unowned or manually disconnected nicks', async () => {
    const result = await app.inject({ method: 'POST', url: prefix + '/bulk-action', headers: stdio,
      payload: { ids: ['own', 'other', 'foreign', 'own'], action: 'reconnect' } });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ total: 3, ok: 0, failed: 3, results: [
      { id: 'own', status: 'needs_qr' }, { id: 'other', status: 'denied' }, { id: 'foreign', status: 'not_found' },
    ] });
    expect(fake.reconnect).not.toHaveBeenCalled();
  });

  it('reports partial results and only disconnects the updated authorized nick', async () => {
    const result = await app.inject({ method: 'POST', url: prefix + '/bulk-action', headers: stdio,
      payload: { ids: ['own', 'other', 'foreign'], action: 'disable' } });
    expect(result.json()).toMatchObject({ ok: 1, failed: 2, results: [
      { id: 'own', status: 'disconnected' }, { id: 'other', status: 'denied' }, { id: 'foreign', status: 'not_found' },
    ] });
    expect(fake.disconnect.mock.calls).toEqual([['own']]);
    expect(fake.account.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'own', orgId: 'org-a', archivedAt: null, ownerUserId: 'seller' },
    }));
  });

  it('updates SDK overrides within one locked transaction and inherits omitted categories', async () => {
    fake.sdkLimit.findMany.mockResolvedValueOnce([{ id: 'override', category: 'query' }]);
    const result = await app.inject({ method: 'PUT', url: prefix + '/own/sdk-limits', headers: stdio,
      payload: { limits: { message: { daily: 5, burst: 1 }, query: null } } });
    expect(result.statusCode).toBe(200);
    expect(fake.$executeRaw).toHaveBeenCalledOnce();
    expect(fake.sdkLimit.create).toHaveBeenCalledWith({ data: {
      orgId: 'org-a', zaloAccountId: 'own', category: 'message', dailyLimit: 5, burstLimit: 1, burstWindowMs: 30_000,
    } });
    expect(fake.sdkLimit.delete).toHaveBeenCalledWith({ where: { id: 'override' } });
  });

  it('rejects SDK override changes on a nick the Settings editor does not manage', async () => {
    const req = await app.inject({ method: 'PUT', url: prefix + '/other/sdk-limits', headers: stdio,
      payload: { limits: { message: { daily: 5, burst: 1 } } } });
    expect(req.statusCode).toBe(403);
    expect(fake.sdkLimit.create).not.toHaveBeenCalled();
  });

  it('rejects the entire SDK override request when a later category is malformed', async () => {
    const req = await app.inject({ method: 'PUT', url: prefix + '/own/sdk-limits', headers: stdio,
      payload: { limits: { message: { daily: 5, burst: 1 }, group_read: { daily: 9, burst: 1, burstWindowMs: 1 } } } });
    expect(req.statusCode).toBe(400);
    expect(fake.sdkLimit.create).not.toHaveBeenCalled();
  });

  it('checks group board membership before a Zalo poll share', async () => {
    const result = await app.inject({ method: 'POST', url: prefix + '/own/groups/room/polls/9/share', headers: stdio });
    expect(result.statusCode).toBe(404);
    expect(fake.sharePoll).not.toHaveBeenCalled();
  });

  it('dispatches a verified poll only under the selected account through the fixture SDK', async () => {
    fake.getGroupBoard.mockResolvedValueOnce({ items: [{ boardType: 3, data: { poll_id: 9 } }] });
    const result = await app.inject({ method: 'POST', url: prefix + '/own/groups/room/polls/9/share', headers: stdio });
    expect(result.statusCode).toBe(200);
    expect(fake.getGroupBoard).toHaveBeenCalledWith('own', 'room', 1, 20);
    expect(fake.sharePoll.mock.calls).toEqual([['own', '9']]);
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('returns the current scan ID to MCP clients without re-enqueuing it', async () => {
    const result = await app.inject({ method: 'POST', url: prefix + '/own/group-scans', headers: stdio, payload: { groupIds: ['g'] } });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ alreadyRunning: true, scan: { id: 'scan-1', state: 'running' } });
    expect(fake.enqueue).not.toHaveBeenCalled();
  });

  it('rejects mutations on a customer list outside the actor scope', async () => {
    const result = await app.inject({ method: 'POST', url: '/api/v1/customer-lists/list/archive', headers: stdio });
    expect(result.statusCode).toBe(404);
    expect(fake.customerList.updateMany).not.toHaveBeenCalled();
  });
});
