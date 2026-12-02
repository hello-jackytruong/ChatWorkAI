import Fastify from 'fastify';
import { beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
  const custom = { id: 'custom', orgId: 'org', role: 'member', permissionGroupId: 'support' };
  const owner = { id: 'owner', orgId: 'org', role: 'owner', permissionGroupId: null };
  const leader = { id: 'leader', orgId: 'org', role: 'member', permissionGroupId: 'staff' };
  const ordinary = { id: 'staff', orgId: 'org', role: 'member', permissionGroupId: null };
  const outsider = { id: 'outside', orgId: 'other-org', role: 'owner', permissionGroupId: null };
  const support = { id: 'support', orgId: 'org', archivedAt: null, grants: { user: { access: true, edit: true }, permission_group: { edit: true } } };
  const ceo = { id: 'ceo', orgId: 'org', archivedAt: null, grants: { audit_log: { access: true } } };
  const staff = { id: 'staff-group', orgId: 'org', archivedAt: null, grants: {} };
  const users = [owner, custom, leader, ordinary, outsider];
  const groups = [support, ceo, staff];
  custom['permissionGroup'] = support;
  return {
    custom, owner, leader, ordinary, outsider, support, ceo, staff,
    current: custom,
    updateGroup: vi.fn(async () => ({ id: 'staff-group' })),
    updateUser: vi.fn(async () => ({ id: 'staff' })),
    data: {
      $queryRaw: vi.fn(async (parts: TemplateStringsArray, orgId: string, ids?: { values: string[] }) =>
        parts.join('').includes('FROM users')
          ? users.filter(user => user.orgId === orgId && ids?.values.includes(user.id)).map(user => ({ ...user, isActive: true }))
          : [{ id: orgId }]),
      user: {
        findFirst: vi.fn(async ({ where }) => users.find((u) => u.id === where.id && u.orgId === where.orgId)),
        findMany: vi.fn(async ({ where }) => users.filter((u) => u.orgId === where.orgId)
          .map((u) => ({ ...u, fullName: u.id, email: u.id + '@example.test', internalContactPhone: 'private-handshake-phone' }))),
        count: vi.fn(async () => 4),
        update: vi.fn(async () => ({ id: 'staff' })),
      },
      permissionGroup: {
        findFirst: vi.fn(async ({ where }) => groups.find((g) => g.id === where.id && g.orgId === where.orgId)),
      },
      activityLog: { create: vi.fn() },
    },
    grants: new Set<string>(),
  };
});

vi.mock('../src/shared/database/prisma-client.js', () => ({
  prisma: fixture.data,
  tenantTransaction: (callback: (tx: typeof fixture.data) => unknown) => callback(fixture.data),
}));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({ authMiddleware: async (request: any) => { request.user = fixture.current; } }));
vi.mock('../src/modules/rbac/rbac-middleware.js', () => ({
  requireGrant: (resource: string, action: string) => async (_req: any, reply: any) => {
    if (fixture.current.role !== 'owner' && !fixture.grants.has(resource + ':' + action)) {
      return reply.code(403).send({ code: 'RBAC_FORBIDDEN' });
    }
  },
}));
vi.mock('../src/modules/auth/onboarding-service.js', () => ({ getOnboardingSummariesForOrg: async () => ({}) }));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({
  getOrgPermissionGroups: vi.fn(), getPermissionGroup: vi.fn(), createPermissionGroup: vi.fn(),
  updatePermissionGroup: fixture.updateGroup, archivePermissionGroup: vi.fn(),
}));

const { registerPermissionGroupRoutes } = await import('../src/modules/rbac/permission-group-routes.js');
const { registerUserAssignmentRoutes } = await import('../src/modules/rbac/user-assignment-routes.js');
const mcp = { 'x-zalocrm-mcp-client': 'stdio' };

beforeEach(() => {
  fixture.current = fixture.custom;
  fixture.grants.clear();
  vi.clearAllMocks();
});

function build() {
  const app = Fastify();
  app.register(registerPermissionGroupRoutes);
  app.register(registerUserAssignmentRoutes);
  return app;
}

it('limits employee group assignment and permission group editing to organization admins', async () => {
  fixture.grants.add('permission_group:edit');
  fixture.grants.add('user:edit');
  const app = build();
  const put = (user: string, group: string) => app.inject({
    method: 'PATCH', url: '/api/v1/rbac/users/' + user + '/permission-group',
    headers: mcp, payload: { permissionGroupId: group },
  });
  expect((await put('custom', 'ceo')).statusCode).toBe(403);
  expect((await put('staff', 'ceo')).statusCode).toBe(403);
  expect((await put('staff', 'staff-group')).statusCode).toBe(403);
  const change = (id: string) => app.inject({
    method: 'PATCH', url: '/api/v1/permission-groups/' + id,
    headers: mcp, payload: { grants: { audit_log: { access: true } } },
  });
  expect((await change('support')).statusCode).toBe(403);
  expect((await change('staff-group')).statusCode).toBe(403);
  expect(fixture.updateGroup).not.toHaveBeenCalled();
  fixture.current = fixture.owner;
  expect((await put('outside', 'staff-group')).statusCode).toBe(404);
  expect((await put('staff', 'staff-group')).statusCode).toBe(200);
  expect((await change('staff-group')).statusCode).toBe(200);
  await app.close();
});

it('returns employee identities according to current grant and excludes internal-contact data', async () => {
  const app = build();
  const list = () => app.inject({ method: 'GET', url: '/api/v1/rbac/users', headers: mcp });
  fixture.grants.add('user:access');
  const allowed = await list();
  expect(allowed.json().users.map((row: { id: string }) => row.id)).toContain('leader');
  expect(allowed.body).not.toContain('private-handshake-phone');
  expect(allowed.body).not.toContain('outside@example.test');
  fixture.grants.delete('user:access');
  expect((await list()).statusCode).toBe(403);
  fixture.current = fixture.leader;
  expect((await list()).statusCode).toBe(403);
  fixture.current = fixture.ordinary;
  expect((await list()).statusCode).toBe(403);
  await app.close();
});
