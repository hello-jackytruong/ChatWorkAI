import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  actor: { id: 'seller', orgId: 'org-a', role: 'member' },
  grants: vi.fn(), lists: vi.fn(), list: vi.fn(), patchList: vi.fn(), entries: vi.fn(), contacts: vi.fn(), contactAccess: vi.fn(),
}));

vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: Record<string, unknown>) => {
    request.user = fixture.actor;
    request.mcpProvenance = { orgId: 'org-a', actorId: 'seller', source: 'pat' };
  },
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: fixture.grants }));
vi.mock('../src/shared/database/prisma-client.js', () => ({
  prisma: {
    user: { findFirst: vi.fn().mockResolvedValue(null) },
    customerList: { findFirst: fixture.list, findMany: fixture.lists, updateMany: fixture.patchList },
    customerListEntry: { findMany: fixture.entries },
    contact: { findMany: fixture.contacts },
    contactAccess: { findMany: fixture.contactAccess },
  },
}));

const { customerListRoutes } = await import('../src/modules/lists/list-routes.js');
const base = '/api/v1/customer-lists';
let app: ReturnType<typeof Fastify>;

beforeEach(async () => {
  vi.clearAllMocks();
  fixture.grants.mockImplementation(async (_user, _resource, action) => action !== 'view_all');
  fixture.contactAccess.mockResolvedValue([{ contactId: 'visible-contact', userId: 'seller', role: 'primary' }]);
  fixture.list.mockResolvedValue({ id: 'list-a' });
  fixture.patchList.mockResolvedValue({ count: 1 });
  fixture.entries.mockResolvedValue([]);
  fixture.contacts.mockResolvedValue([]);
  app = Fastify();
  await app.register(customerListRoutes);
});
afterEach(() => app.close());

it('previews mapped rows with blank and duplicate handling inside list and contact scopes', async () => {
  const result = await app.inject({ method: 'POST', url: base + '/dry-run', payload: {
    rows: [{ phone: '0901234567', name: 'Fixture lead' }, { phone: '+84901234567' }, { phone: 'bad row' }],
  } });
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual({ total: 3, valid: 2, invalid: 1, dupInList: 1, dupCrossList: 0, dupWithCrm: 0 });
  expect(fixture.entries).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: {
    phoneE164: { in: ['+84901234567', '+84901234567'] },
    customerList: { orgId: 'org-a', archivedAt: null, createdById: { in: ['seller'] } },
  } }));
  expect(fixture.contacts).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: {
    orgId: 'org-a', id: { in: ['visible-contact'] }, phoneNormalized: { in: ['84901234567', '84901234567'] },
  } }));
});

it.each([
  { rows: [{ phone: '0901234567', name: { nested: true } }] },
  { rawText: '0901234567', rows: [{ phone: '0901234567' }] },
])('rejects invalid PAT preview input before querying duplicates', async payload => {
  expect((await app.inject({ method: 'POST', url: base + '/dry-run', payload })).statusCode).toBe(400);
  expect(fixture.entries).not.toHaveBeenCalled();
  expect(fixture.contacts).not.toHaveBeenCalled();
});

it('blocks lead integration changes through a token granted only list metadata edits', async () => {
  const result = await app.inject({ method: 'PATCH', url: base + '/list-a', payload: { name: 'Renamed', integrationKey: 'OTHER-ROUTE' } });
  expect(result.statusCode).toBe(400);
  expect(fixture.patchList).not.toHaveBeenCalled();
});
