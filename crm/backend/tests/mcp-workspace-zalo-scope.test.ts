import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: ['shared-a'] as string[],
  accounts: vi.fn(), account: vi.fn(), findFriends: vi.fn(), countFriends: vi.fn(), groupFriends: vi.fn(),
  liveFriends: vi.fn(), findGroups: vi.fn(), findGroupInfo: vi.fn(), scan: vi.fn(), enqueue: vi.fn(),
  readScan: vi.fn(), groupRoster: vi.fn(), countRosters: vi.fn(), scanMembers: vi.fn(), countMembers: vi.fn(),
  readRoster: vi.fn(),
  list: vi.fn(), entry: vi.fn(), lookup: vi.fn(), patchEntry: vi.fn(), recheck: vi.fn(), grant: vi.fn(),
}));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: Record<string, unknown>) => {
    request.user = { id: 'owner', orgId: 'org-a', role: 'owner' };
    request.mcpPatNickScope = fixture.scope;
    request.mcpProvenance = { orgId: 'org-a', actorId: 'owner', source: 'pat' };
  },
}));
vi.mock('../src/modules/mcp-auth/workspace-policy.js', () => ({ authorizeMcpDispatch: fixture.recheck }));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: fixture.grant }));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({ zaloPool: { getStatus: () => 'connected' } }));
vi.mock('../src/modules/zalo/group-scan-queue.js', () => ({ enqueueGroupScan: fixture.enqueue }));
vi.mock('../src/modules/zalo/group-roster.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/zalo/group-roster.js')>(),
  getGroupRoster: fixture.readRoster,
}));
vi.mock('../src/shared/zalo-operations.js', () => ({
  zaloOps: { getAllFriends: fixture.liveFriends, getAllGroups: fixture.findGroups, getGroupInfo: fixture.findGroupInfo, findUser: fixture.lookup },
  ZaloOpError: class extends Error {},
}));
vi.mock('../src/shared/database/prisma-client.js', () => {
  const prisma = {
    zaloAccount: { findMany: fixture.accounts, findFirst: fixture.account },
    friend: { findMany: fixture.findFriends, groupBy: fixture.groupFriends, count: fixture.countFriends },
    groupScan: { findFirst: fixture.readScan, create: fixture.scan },
    groupRoster: { findMany: fixture.groupRoster, count: fixture.countRosters },
    groupMember: { findMany: fixture.scanMembers, count: fixture.countMembers },
    customerList: { findFirst: fixture.list },
    customerListEntry: { findFirst: fixture.entry, updateMany: fixture.patchEntry },
    $executeRaw: vi.fn(),
  };
  return { prisma, tenantTransaction: async (fn: (db: typeof prisma) => Promise<unknown>) => fn(prisma) };
});

const { zaloRoutes } = await import('../src/modules/zalo/zalo-routes.js');
const { friendRoutes } = await import('../src/modules/zalo/friend-routes.js');
const { groupScanRoutes } = await import('../src/modules/zalo/group-scan-routes.js');
const { groupRoutes } = await import('../src/modules/zalo/group-routes.js');
const { customerListEntryRoutes } = await import('../src/modules/lists/list-entry-routes.js');
const base = '/api/v1';
const listLookup = base + '/customer-lists/list-a/entries/entry-a/find-zalo';
let app: ReturnType<typeof Fastify>;

beforeEach(async () => {
  vi.clearAllMocks();
  fixture.scope = ['shared-a'];
  fixture.grant.mockResolvedValue(true);
  fixture.account.mockResolvedValue({ id: 'shared-a', orgId: 'org-a', ownerUserId: 'owner', archivedAt: null, privacyMode: 'sub', zaloUid: 'nick-uid' });
  fixture.accounts.mockImplementation(async ({ where }: { where: { id?: { in?: string[] } } }) =>
    ['shared-a', 'other-nick', 'private-nick'].filter(id => !where.id?.in || where.id.in.includes(id)).map(id =>
      ({ id, displayName: id, status: 'disconnected', proxyUrl: 'socks5://user:password@proxy.invalid:3000' })));
  fixture.findFriends.mockResolvedValue([]);
  fixture.groupFriends.mockResolvedValue([]);
  fixture.countFriends.mockResolvedValue(0);
  fixture.findGroups.mockResolvedValue({ gridVerMap: { 'group-a': '1' } });
  fixture.readScan.mockResolvedValue(null);
  fixture.scan.mockResolvedValue({ id: 'scan-a', state: 'queued' });
  fixture.groupRoster.mockResolvedValue([]);
  fixture.countRosters.mockResolvedValue(0);
  fixture.scanMembers.mockResolvedValue([]);
  fixture.countMembers.mockResolvedValue(0);
  fixture.list.mockResolvedValue({ id: 'list-a' });
  fixture.entry.mockResolvedValue({ id: 'entry-a', phoneValid: true, phoneE164: '+84901234567', status: 'validated', updatedAt: new Date(0) });
  fixture.lookup.mockResolvedValue({ uid: '123', displayName: 'Fixture match' });
  fixture.recheck.mockImplementation(async (_provenance, _serialize, onScope) => { onScope?.(fixture.scope); return null; });
  app = Fastify();
  await app.register(zaloRoutes);
  await app.register(friendRoutes);
  await app.register(groupScanRoutes);
  await app.register(groupRoutes);
  await app.register(customerListEntryRoutes);
});
afterEach(() => app.close());

it('intersects the account list before query and projects account connection fields', async () => {
  const response = await app.inject(base + '/zalo-accounts?includeArchived=true');
  expect(response.json()).toEqual([{ id: 'shared-a', displayName: 'shared-a', status: 'disconnected', liveStatus: 'connected' }]);
  expect(fixture.accounts).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    where: { orgId: 'org-a', id: { in: ['shared-a'] }, archivedAt: null, privacyMode: 'sub' },
  }));
});

it('filters cross-nick friends before paging, counting, and grouping', async () => {
  const response = await app.inject(base + '/friends-db/all-nicks?page=2&limit=5');
  expect(response.json()).toMatchObject({ page: 2, accessibleNicks: 1 });
  const where = { orgId: 'org-a', zaloAccountId: { in: ['shared-a'] } };
  expect(fixture.findFriends).toHaveBeenCalledWith(expect.objectContaining({ where, skip: 5, take: 5 }));
  expect(fixture.countFriends).toHaveBeenCalledWith({ where });
  expect(fixture.groupFriends).toHaveBeenCalledWith(expect.objectContaining({ where }));
});

it('rejects an out-of-scope friend-list variant before querying friends', async () => {
  expect((await app.inject(base + '/zalo-accounts/other-nick/friends-db')).statusCode).toBe(403);
  expect(fixture.findFriends).not.toHaveBeenCalled();
});

it('rejects selected scan batches containing a group outside the nick before creating or enqueueing', async () => {
  const response = await app.inject({ method: 'POST', url: base + '/zalo-accounts/shared-a/group-scans',
    payload: { groupIds: ['group-a', 'other-group'] } });
  expect(response.statusCode).toBe(404);
  expect(fixture.scan).not.toHaveBeenCalled();
  expect(fixture.enqueue).not.toHaveBeenCalled();
});

it('does not fetch details for a group outside the selected nick', async () => {
  expect((await app.inject(base + '/zalo-accounts/shared-a/groups/other-group')).statusCode).toBe(404);
  expect(fixture.findGroupInfo).not.toHaveBeenCalled();
});

it('rejects an out-of-scope nick from a customer-list lookup body before the SDK call', async () => {
  const response = await app.inject({ method: 'POST', url: listLookup, payload: { zaloAccountId: 'other-nick' } });
  expect(response.statusCode).toBe(403);
  expect(fixture.lookup).not.toHaveBeenCalled();
  expect(fixture.patchEntry).not.toHaveBeenCalled();
});

it('discards a customer-list lookup result when the current nick scope was withdrawn during the SDK call', async () => {
  fixture.lookup.mockImplementationOnce(async () => {
    fixture.scope = [];
    return { uid: '123' };
  });
  const response = await app.inject({ method: 'POST', url: listLookup, payload: { zaloAccountId: 'shared-a' } });
  expect(response.statusCode).toBe(403);
  expect(fixture.lookup).toHaveBeenCalledExactlyOnceWith('shared-a', '84901234567');
  expect(fixture.patchEntry).not.toHaveBeenCalled();
});

it('checks scope after the group list returns and before writing or enqueueing a scan', async () => {
  fixture.findGroups.mockImplementationOnce(async () => {
    fixture.scope = [];
    return { gridVerMap: { 'group-a': '1' } };
  });
  const response = await app.inject({ method: 'POST', url: base + '/zalo-accounts/shared-a/group-scans',
    payload: { groupIds: ['group-a'] } });
  expect(response.statusCode).toBe(403);
  expect(fixture.scan).not.toHaveBeenCalled();
  expect(fixture.enqueue).not.toHaveBeenCalled();
});

it('filters revoked and nonmember groups before paginating or counting scan members', async () => {
  fixture.readScan.mockResolvedValueOnce({ groupIds: ['group-a', 'hidden-group', 'lost-group'] });
  fixture.findGroups.mockResolvedValueOnce({ gridVerMap: { 'group-a': '1', 'hidden-group': '1' } });
  fixture.groupRoster.mockResolvedValueOnce([{ groupId: 'hidden-group' }]);
  fixture.findGroupInfo.mockResolvedValueOnce({ gridInfoMap: {
    'group-a': { setting: { lockViewMember: 0 } }, 'hidden-group': { setting: { lockViewMember: 0 } },
  } });
  const response = await app.inject(base + '/zalo-accounts/shared-a/group-scans/scan-a/members?page=2&limit=10');
  expect(response.statusCode).toBe(200);
  const where = { orgId: 'org-a', zaloAccountId: 'shared-a', groupId: { in: ['group-a'] }, leftAt: null };
  expect(fixture.scanMembers).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where, skip: 10, take: 10 }));
  expect(fixture.countMembers).toHaveBeenCalledExactlyOnceWith({ where });
});

it('filters group names inside current nick membership before pagination', async () => {
  fixture.findGroups.mockResolvedValueOnce({
    gridVerMap: { 'group-a': '1', 'group-b': '2', 'group-c': '3' },
    gridInfoMap: {
      'group-a': { name: 'Sales A' }, 'group-b': { name: 'Sales B' }, 'group-c': { name: 'Product C' },
      'other-group': { name: 'Sales D' },
    },
  });
  const response = await app.inject(base + '/zalo-accounts/shared-a/groups?search=sales&page=2&limit=1');
  expect(response.json()).toEqual({ groups: [{ id: 'group-b', name: 'Sales B', totalMember: 0 }], total: 2, page: 2, limit: 1 });
});

it('excludes newly restricted and unverified live rosters from the scan member count and page', async () => {
  fixture.readScan.mockResolvedValueOnce({ groupIds: ['group-a', 'newly-restricted', 'missing-metadata', 'group-admin'] });
  fixture.findGroups.mockResolvedValueOnce({
    gridVerMap: { 'group-a': '1', 'newly-restricted': '1', 'missing-metadata': '1', 'group-admin': '1' },
  });
  // The CRM snapshots are still complete. Only current Zalo metadata records revocation.
  fixture.groupRoster.mockResolvedValueOnce([]);
  fixture.findGroupInfo.mockResolvedValueOnce({ gridInfoMap: {
    'group-a': { setting: { lockViewMember: 0 } },
    'newly-restricted': { setting: { lockViewMember: 1 }, creatorId: 'other-uid', adminIds: [] },
    'missing-metadata': { groupId: 'missing-metadata' },
    'group-admin': { setting: { lockViewMember: 1 }, adminIds: ['nick-uid'] },
  } });

  const response = await app.inject(base + '/zalo-accounts/shared-a/group-scans/scan-a/members');
  expect(response.statusCode).toBe(200);
  const where = { orgId: 'org-a', zaloAccountId: 'shared-a', groupId: { in: ['group-a', 'group-admin'] }, leftAt: null };
  expect(fixture.scanMembers).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where }));
  expect(fixture.countMembers).toHaveBeenCalledExactlyOnceWith({ where });
});

it('withholds scan status counters when the still-member nick can no longer view a group roster', async () => {
  fixture.readScan.mockResolvedValueOnce({ id: 'scan-a', state: 'complete', groupIds: ['group-a'], memberCount: 50 });
  fixture.findGroupInfo.mockResolvedValueOnce({ gridInfoMap: {
    'group-a': { setting: { lockViewMember: 1 }, creatorId: 'other-uid', adminIds: [] },
  } });
  const response = await app.inject(base + '/zalo-accounts/shared-a/group-scans/scan-a');
  expect(response.statusCode).toBe(404);
  expect(response.json()).not.toHaveProperty('scan');
});

it('uses bounded live group-info batches before reading scan data', async () => {
  const ids = Array.from({ length: 51 }, (_, index) => 'group-' + index);
  fixture.readScan.mockResolvedValueOnce({ groupIds: ids });
  fixture.findGroups.mockResolvedValueOnce({ gridVerMap: Object.fromEntries(ids.map(id => [id, '1'])) });
  fixture.findGroupInfo.mockImplementationOnce(async (_nick, ids: string[]) => ({
    gridInfoMap: Object.fromEntries(ids.map(id => [id, { setting: { lockViewMember: 0 } }])),
  })).mockResolvedValueOnce({ gridInfoMap: {} });
  const response = await app.inject(base + '/zalo-accounts/shared-a/group-scans/scan-a/members');
  expect(response.statusCode).toBe(200);
  expect(fixture.findGroupInfo.mock.calls).toEqual([['shared-a', ids.slice(0, 50)], ['shared-a', ids.slice(50)]]);
});

it('does not read a cached complete roster after direct PAT member visibility is withdrawn', async () => {
  fixture.findGroupInfo.mockResolvedValueOnce({ gridInfoMap: {
    'group-a': { setting: { lockViewMember: 1 }, creatorId: 'other-uid', adminIds: [] },
  } });
  fixture.readRoster.mockResolvedValueOnce({ status: 'complete', members: [{ uid: 'cached-member' }] });
  const response = await app.inject(base + '/zalo-accounts/shared-a/groups/group-a/members');
  expect(response.statusCode).toBe(404);
  expect(fixture.readRoster).not.toHaveBeenCalled();
});
