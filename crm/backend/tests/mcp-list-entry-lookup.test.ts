import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  actor: { id: 'seller', orgId: 'org-a', role: 'member' },
  findUser: vi.fn(),
  grant: vi.fn(),
  lookupEntry: vi.fn(),
  matchingEntries: vi.fn(),
  friendsForPhone: vi.fn(),
  aggregateEntries: vi.fn(),
  groupEntries: vi.fn(),
  updateEntry: vi.fn(),
  patchEntries: vi.fn(),
  list: vi.fn(),
  updateList: vi.fn(),
  nick: vi.fn(),
  nickAccess: vi.fn(),
  lockList: vi.fn(),
  countEntries: vi.fn(),
}));

vi.mock('../src/shared/database/prisma-client.js', () => {
  const prisma = {
    user: { findFirst: vi.fn().mockResolvedValue(null) },
    customerList: { findFirst: fake.list, update: fake.updateList },
    customerListEntry: {
      findFirst: fake.lookupEntry, findMany: fake.matchingEntries,
      update: fake.updateEntry, updateMany: fake.patchEntries, count: fake.countEntries,
      aggregate: fake.aggregateEntries, groupBy: fake.groupEntries,
    },
    zaloAccount: { findFirst: fake.nick },
    zaloAccountAccess: { findFirst: fake.nickAccess },
    friend: { findMany: fake.friendsForPhone },
    $queryRaw: fake.lockList,
  };
  return { prisma, tenantTransaction: async (fn: (tx: typeof prisma) => unknown) => fn(prisma) };
});
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: { user: unknown }) => { request.user = fake.actor; },
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: fake.grant }));
vi.mock('../src/shared/zalo-operations.js', () => ({ zaloOps: { findUser: fake.findUser } }));

const { customerListEntryRoutes } = await import('../src/modules/lists/list-entry-routes.js');

const account = { id: 'own-nick', orgId: 'org-a', ownerUserId: 'seller', archivedAt: null, privacyMode: 'sub' };
const lists = [
  { id: 'own-list', orgId: 'org-a', createdById: 'seller', archivedAt: null },
  { id: 'peer-list', orgId: 'org-a', createdById: 'peer', archivedAt: null },
  { id: 'archived-list', orgId: 'org-a', createdById: 'seller', archivedAt: new Date() },
];
const phone = '+84901234567';
const selected = { id: 'selected', customerListId: 'own-list', phoneE164: phone, phoneValid: true,
  status: 'validated', hasZalo: null, resolvedByNickId: null, multiNickCount: 0, updatedAt: new Date(0) };
const entries = [
  selected,
  { ...selected, id: 'skipped', status: 'skipped' },
  { ...selected, id: 'invalid', status: 'invalid', phoneValid: false },
  { ...selected, id: 'peer-entry', customerListId: 'peer-list' },
  { ...selected, id: 'archived-entry', customerListId: 'archived-list' },
];
const stdio = { 'x-zalocrm-mcp-client': 'stdio' };
const oauth = { 'x-zalocrm-mcp-credential': 'fixture-delegated' };

let app: ReturnType<typeof Fastify>;

function lookup(entryId = 'selected', listId = 'own-list', zaloAccountId = 'own-nick',
  headers: Record<string, string> = stdio) {
  return app.inject({
    method: 'POST', url: '/api/v1/customer-lists/' + listId + '/entries/' + entryId + '/find-zalo',
    headers, payload: { zaloAccountId },
  });
}

beforeEach(async () => {
  vi.resetAllMocks();
  fake.grant.mockImplementation(async (_actor, _resource, action) => action !== 'view_all');
  fake.list.mockImplementation(async ({ where }) => lists.find(list =>
    list.id === where.id && list.orgId === where.orgId &&
    (!where.createdById || where.createdById.in.includes(list.createdById))) ?? null);
  fake.lookupEntry.mockImplementation(async ({ where }) => entries.find(entry => {
    const list = lists.find(row => row.id === entry.customerListId)!;
    return entry.id === where.id && entry.customerListId === where.customerListId &&
      list.orgId === where.customerList.orgId &&
      (!('archivedAt' in where.customerList) || where.customerList.archivedAt === list.archivedAt);
  }) ?? null);
  fake.matchingEntries.mockResolvedValue([selected, entries[3]]);
  fake.nick.mockImplementation(async ({ where }) => {
    const nicks = [account, { ...account, id: 'peer-nick', ownerUserId: 'peer' },
      { ...account, id: 'foreign-nick', orgId: 'org-b' },
      { ...account, id: 'archived-nick', archivedAt: new Date() },
      { ...account, id: 'private-nick', privacyMode: 'main' }];
    return nicks.find(nick => nick.id === where.id && nick.orgId === where.orgId &&
      (!('archivedAt' in where) || where.archivedAt === nick.archivedAt)) ?? null;
  });
  fake.nickAccess.mockResolvedValue(null);
  fake.findUser.mockResolvedValue({ uid: '12345', display_name: 'Fixture name', globalId: 'fixture-global' });
  fake.lockList.mockResolvedValue([{ id: 'own-list' }]);
  fake.patchEntries.mockResolvedValue({ count: 1 });
  fake.countEntries.mockResolvedValue(0);
  fake.friendsForPhone.mockResolvedValue([]);
  fake.aggregateEntries.mockResolvedValue({ _count: { _all: 1 } });
  fake.groupEntries.mockResolvedValue([]);
  app = Fastify();
  await app.register(customerListEntryRoutes);
});

afterEach(async () => app.close());

describe('MCP lookup for a selected customer-list entry', () => {
  it.each([stdio, oauth])('records a match only on the selected entry through %o', async (headers) => {
    const result = await lookup('selected', 'own-list', 'own-nick', headers);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ found: true, uid: '12345', zaloName: 'Fixture name' });
    expect(fake.findUser.mock.calls).toEqual([['own-nick', '84901234567']]);
    expect(fake.matchingEntries).not.toHaveBeenCalled();
    expect(fake.updateEntry).not.toHaveBeenCalled();
    expect(fake.patchEntries.mock.calls).toEqual([[{
      where: expect.objectContaining({ id: 'selected', customerListId: 'own-list', phoneE164: phone, phoneValid: true,
        status: 'validated', updatedAt: selected.updatedAt, customerList: { orgId: 'org-a', archivedAt: null, createdById: { in: ['seller'] } } }),
      data: expect.objectContaining({ hasZalo: true, zaloUid: '12345', zaloGlobalId: 'fixture-global',
        zaloName: 'Fixture name', resolvedByNickId: 'own-nick', status: 'enriched' }),
    }]]);
    expect(fake.updateList).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { id: 'own-list' } }));
  });

  it.each([
    ['peer-entry', 'peer-list', 404],
    ['selected', 'peer-list', 404],
    ['archived-entry', 'archived-list', 404],
    ['skipped', 'own-list', 409],
    ['invalid', 'own-list', 400],
  ])('rejects %s in %s before accessing the nick', async (entryId, listId, statusCode) => {
    const result = await lookup(entryId, listId);
    expect(result.statusCode).toBe(statusCode);
    expect(fake.findUser).not.toHaveBeenCalled();
    expect(fake.patchEntries).not.toHaveBeenCalled();
    expect(fake.updateEntry).not.toHaveBeenCalled();
  });

  it.each(['peer-nick', 'foreign-nick', 'archived-nick', 'private-nick'])('denies %s before calling Zalo', async (nickId) => {
    const result = await lookup('selected', 'own-list', nickId);
    expect(result.statusCode).toBe(403);
    expect(fake.findUser).not.toHaveBeenCalled();
    expect(fake.patchEntries).not.toHaveBeenCalled();
  });

  it('allows a read grant on a second same-tenant nick', async () => {
    fake.nickAccess.mockResolvedValueOnce({ permission: 'read' });
    const result = await lookup('selected', 'own-list', 'peer-nick');
    expect(result.statusCode).toBe(200);
    expect(fake.findUser.mock.calls).toEqual([['peer-nick', '84901234567']]);
  });

  it('stores a no-match verdict for the selected entry and preserves its existing identity fields', async () => {
    fake.findUser.mockResolvedValueOnce(null);
    const result = await lookup();
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ found: false, reason: 'no_zalo' });
    expect(fake.patchEntries).toHaveBeenCalledExactlyOnceWith({
      where: expect.objectContaining({ id: 'selected', customerListId: 'own-list' }),
      data: { hasZalo: false, status: 'enriched', enrichedAt: expect.any(Date) },
    });
    expect(fake.matchingEntries).not.toHaveBeenCalled();
  });

  it('does not save a verdict when the Zalo request fails', async () => {
    fake.findUser.mockRejectedValueOnce(Object.assign(new Error('Fixture rate limit'), { code: 'RATE_LIMITED' }));
    const result = await lookup();
    expect(result.statusCode).toBe(503);
    expect(fake.patchEntries).not.toHaveBeenCalled();
    expect(fake.updateList).not.toHaveBeenCalled();
  });

  it('reports an entry changed during the remote lookup and leaves its counters alone', async () => {
    fake.patchEntries.mockResolvedValueOnce({ count: 0 });
    const result = await lookup();
    expect(result.statusCode).toBe(409);
    expect(fake.updateList).not.toHaveBeenCalled();
  });

  it('keeps the browser phone resolution event for an authorized lookup', async () => {
    const result = await lookup('selected', 'own-list', 'own-nick', {});
    expect(result.statusCode).toBe(200);
    expect(fake.matchingEntries).toHaveBeenCalledOnce();
    expect(fake.updateEntry.mock.calls.map(([{ where }]) => where.id)).toEqual(['selected', 'peer-entry']);
  });
});
