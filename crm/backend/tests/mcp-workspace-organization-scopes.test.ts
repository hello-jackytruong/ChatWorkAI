import Fastify from 'fastify';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

const { db, grant } = vi.hoisted(() => ({
  db: {
    user: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
    department: { findMany: vi.fn() },
    departmentMember: { findMany: vi.fn() },
    appointment: { findFirst: vi.fn(), delete: vi.fn() },
    integration: { create: vi.fn() },
  },
  grant: vi.fn(),
}));
vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: db }));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: grant }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: import('fastify').FastifyRequest) => {
    request.user = { id: 'manager', orgId: 'org', role: 'member' } as typeof request.user;
    request.mcpProvenance = { source: 'pat' } as NonNullable<typeof request.mcpProvenance>;
    request.mcpPatNickScope = ['nick'];
  },
}));

const { registerUserAssignmentRoutes } = await import('../src/modules/rbac/user-assignment-routes.js');
const { appointmentRoutes } = await import('../src/modules/contacts/appointment-routes.js');
const { integrationRoutes } = await import('../src/modules/integrations/integration-routes.js');
const app = Fastify();
await app.register(registerUserAssignmentRoutes);
await app.register(appointmentRoutes);
await app.register(integrationRoutes);
afterAll(() => app.close());
beforeEach(() => {
  vi.resetAllMocks();
  grant.mockResolvedValue(true);
});

it('intersects the employee picker with the manager subtree before search, count and pagination', async () => {
  db.user.findFirst.mockResolvedValue({ departmentMember: { deptRole: 'leader', department: { orgId: 'org', path: '/dept/', archivedAt: null } } });
  db.department.findMany.mockResolvedValue([{ id: 'dept' }, { id: 'child-dept' }]);
  db.departmentMember.findMany.mockResolvedValue([{ userId: 'manager' }, { userId: 'child' }]);
  db.user.findMany.mockResolvedValue([{ id: 'child', fullName: 'Child', email: 'personal@example.test', phone: 'private' }]);
  db.user.count.mockResolvedValue(1);
  const response = await app.inject({
    url: '/api/v1/rbac/users?q=Child&limit=1', headers: { 'x-zalocrm-mcp-credential': 'fixture' },
  });
  expect(response.statusCode).toBe(200);
  expect(db.user.count.mock.lastCall?.[0].where).toEqual({
    orgId: 'org', id: { in: ['manager', 'child'] }, OR: [{ fullName: { contains: 'Child', mode: 'insensitive' } }],
  });
  expect(db.user.findMany.mock.lastCall?.[0]).toMatchObject({ take: 1, where: db.user.count.mock.lastCall?.[0].where });
  expect(response.json()).toMatchObject({ total: 1, users: [{ id: 'child', email: null, phone: null }] });
});

it('retains contact write scope and excludes imported or private appointments before deletion', async () => {
  db.appointment.findFirst.mockResolvedValue(null);
  const response = await app.inject({ method: 'DELETE', url: '/api/v1/appointments/outside' });
  expect(response.statusCode).toBe(404);
  expect(db.appointment.findFirst.mock.lastCall?.[0].where).toMatchObject({
    id: 'outside', orgId: 'org', source: 'manual', zaloMessageId: null,
    contact: { AND: [
      { orgId: 'org', contactAccess: { some: { userId: 'manager' } } },
      { orgId: 'org', friends: { none: { orgId: 'org', zaloAccount: { orgId: 'org', privacyMode: 'main' } } } },
    ] },
  });
  expect(db.appointment.delete).not.toHaveBeenCalled();
});

it('rejects a PAT connector configuration before creating a placeholder', async () => {
  const response = await app.inject({
    method: 'POST', url: '/api/v1/integrations', headers: { 'x-zalocrm-mcp-credential': 'fixture' },
    payload: { type: 'telegram', config: { chatId: '@externalChat' }, operationId: 'connector' },
  });
  expect(response.statusCode).toBe(400);
  expect(db.integration.create).not.toHaveBeenCalled();
});
