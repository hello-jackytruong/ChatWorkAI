import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type HTTPMethods } from 'fastify';
import jwt from '@fastify/jwt';
import { createChatbotDb } from '../chatbot-db-fixture.js';
import { injectFixtureStdio } from '../auth-session-fixture.js';

const nonces = new Set<string>();
vi.mock('../../src/shared/redis-client.js', () => ({
  getRedis: async () => ({ set: async (key: string) => nonces.has(key) ? null : (nonces.add(key), 'OK') }),
}));

const ORG = 'authorization-admin-org';
const OTHER_ORG = 'authorization-admin-other';
const OWNER = 'owner-fixture';
const ADMIN = 'admin-fixture';
const HR = 'hr-fixture';
const MEMBER = 'member-fixture';
const OTHER_MEMBER = 'other-member-fixture';
const INACTIVE = 'inactive-fixture';
const HR_GROUP = 'hr-policy-fixture';
const GROUP = 'staff-policy-fixture';
const ARCHIVED_GROUP = 'archived-policy-fixture';
const FOREIGN_GROUP = 'other-policy-fixture';
const DEPARTMENT = 'department-fixture';
const FOREIGN_DEPARTMENT = 'foreign-department-fixture';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof createChatbotDb>>;
const families = new Map<string, string>();
let prisma: typeof import('../../src/shared/database/prisma-client.js').prisma;
const previousDb = process.env.DATABASE_URL;

beforeAll(async () => {
  db = await createChatbotDb();
  process.env.DATABASE_URL = db.url;
  const database = await import('../../src/shared/database/prisma-client.js');
  prisma = database.prisma;

  await prisma.organization.createMany({ data: [
    { id: ORG, name: 'Fixture organization' },
    { id: OTHER_ORG, name: 'Separate fixture organization' },
  ] });
  await prisma.permissionGroup.createMany({ data: [
    { id: GROUP, orgId: ORG, name: 'Staff policy' },
    { id: ARCHIVED_GROUP, orgId: ORG, name: 'Archived policy', archivedAt: new Date() },
    { id: FOREIGN_GROUP, orgId: OTHER_ORG, name: 'Separate policy' },
    { id: HR_GROUP, orgId: ORG, name: 'HR policy', grants: {
      user: { access: true, create: true, edit: true },
      audit_log: { access: true },
      mcp: { access: true },
      permission_group: { access: true, create: true, edit: true, delete: true },
    } },
  ] });
  await prisma.user.createMany({ data: [
    { id: OWNER, role: 'owner', orgId: ORG },
    { id: ADMIN, role: 'admin', orgId: ORG },
    { id: HR, role: 'member', orgId: ORG, permissionGroupId: HR_GROUP },
    { id: MEMBER, role: 'member', orgId: ORG },
    { id: OTHER_MEMBER, role: 'member', orgId: OTHER_ORG },
    { id: INACTIVE, role: 'admin', orgId: ORG, isActive: false },
  ].map((user) => ({ ...user, fullName: user.id, email: `${user.id}@example.invalid`, passwordHash: 'fixture' })) });
  await prisma.department.createMany({ data: [
    { id: DEPARTMENT, orgId: ORG, name: 'Fixture department', path: '/fixture/', depth: 0 },
    { id: FOREIGN_DEPARTMENT, orgId: OTHER_ORG, name: 'Separate department', path: '/fixture/', depth: 0 },
  ] });

  const { issueRefreshToken } = await import('../../src/modules/auth/refresh-token-service.js');
  for (const id of [OWNER, ADMIN, HR, MEMBER]) {
    families.set(id, (await issueRefreshToken(id)).familyId);
  }

  const { userRoutes } = await import('../../src/modules/auth/user-routes.js');
  const { registerUserAssignmentRoutes } = await import('../../src/modules/rbac/user-assignment-routes.js');
  const { registerPermissionGroupRoutes } = await import('../../src/modules/rbac/permission-group-routes.js');
  const { registerDepartmentRoutes } = await import('../../src/modules/rbac/department-routes.js');
  const { userCreateWithZaloRoutes } = await import('../../src/modules/system-notifications/user-create-with-zalo-routes.js');
  app = Fastify();
  await app.register(jwt, { secret: 'authorization-admin-isolated-test-key' });
  const { mountMcpStdioAuthorization } = await import('../../src/modules/mcp-auth/routes.js');
  mountMcpStdioAuthorization(app);
  await app.register(userRoutes);
  await registerUserAssignmentRoutes(app);
  await registerPermissionGroupRoutes(app);
  await registerDepartmentRoutes(app);
  await app.register(userCreateWithZaloRoutes);
  await app.ready();
}, 180_000);

afterAll(async () => {
  try {
    await app?.close();
    await prisma?.$disconnect();
  } finally {
    await db?.close();
    if (previousDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDb;
  }
});

function request(actor: string, method: HTTPMethods, url: string, payload?: object, role?: string, mcp = false) {
  const token = app.jwt.sign({
    id: actor,
    email: `${actor}@example.invalid`,
    orgId: ORG,
    role: role ?? actor.replace('-fixture', ''),
    typ: 'access',
    tv: 0,
    sid: families.get(actor),
  });
  if (mcp) return injectFixtureStdio(app, token, method, url, payload);
  return app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
}

function assignedGroup(userId: string) {
  return prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { permissionGroupId: true } })
    .then((user) => user.permissionGroupId);
}

describe('employee and permission administration', () => {
  it('does not register an HTTP route for provisioning test employees', () => {
    expect(app.hasRoute({ method: 'POST', url: '/api/v1/admin/rbac/create-test-users' })).toBe(false);
  });

  it('lets an HR user rename an ordinary employee using user.edit', async () => {
    const response = await request(HR, 'PUT', `/api/v1/users/${MEMBER}`, { fullName: 'Updated employee name' }, 'member');
    expect(response.statusCode).toBe(200);
    expect(response.json().fullName).toBe('Updated employee name');
  });

  it('rejects invalid batches without changing either group assignment or department membership', async () => {
    const before = await assignedGroup(MEMBER);
    const denied = await request(ADMIN, 'POST', '/api/v1/users/bulk-assign', {
      userIds: [MEMBER, OTHER_MEMBER], permissionGroupId: GROUP, departmentId: DEPARTMENT,
    });
    expect(denied.statusCode).toBe(404);
    expect(await assignedGroup(MEMBER)).toBe(before);
    expect(await prisma.departmentMember.findUnique({ where: { userId: MEMBER } })).toBeNull();

    const foreign = await request(ADMIN, 'POST', '/api/v1/users/bulk-assign', {
      userIds: [MEMBER], permissionGroupId: GROUP, departmentId: FOREIGN_DEPARTMENT,
    });
    expect(foreign.statusCode).toBe(400);
    expect(await assignedGroup(MEMBER)).toBe(before);
  });

  it('requires an explicit assignment field and an active same-organization group', async () => {
    const path = `/api/v1/rbac/users/${MEMBER}/permission-group`;
    const before = await assignedGroup(MEMBER);
    for (const payload of [{}, { permissionGroupId: ARCHIVED_GROUP }, { permissionGroupId: FOREIGN_GROUP }]) {
      expect((await request(ADMIN, 'PATCH', path, payload)).statusCode).toBe(400);
      expect(await assignedGroup(MEMBER)).toBe(before);
    }
  });

  it('lets owner and admin assign and remove a group with before and after audit records', async () => {
    const path = `/api/v1/rbac/users/${MEMBER}/permission-group`;
    expect((await request(OWNER, 'PATCH', path, { permissionGroupId: GROUP })).statusCode).toBe(200);
    expect(await assignedGroup(MEMBER)).toBe(GROUP);
    expect((await request(ADMIN, 'PATCH', path, { permissionGroupId: null })).statusCode).toBe(200);
    expect(await assignedGroup(MEMBER)).toBeNull();
    const audit = await prisma.activityLog.findMany({
      where: { orgId: ORG, category: 'admin', action: 'user.assign_permission_group', entityId: MEMBER },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map(({ userId, details }) => ({ userId, details }))).toEqual([
      { userId: OWNER, details: { before: { permissionGroupId: null }, after: { permissionGroupId: GROUP }, result: 'success' } },
      { userId: ADMIN, details: { before: { permissionGroupId: GROUP }, after: { permissionGroupId: null }, result: 'success' } },
    ]);
  });

  it('limits audit readers to their actor scope and intersects a requested actor filter', async () => {
    const action = 'fixture.audit_scope';
    await prisma.activityLog.createMany({ data: [
      { orgId: ORG, userId: HR, action, category: 'admin' },
      { orgId: ORG, userId: OWNER, action, category: 'admin' },
    ] });
    const path = '/api/v1/audit-logs?action=' + action;
    const logs = await request(HR, 'GET', path, undefined, 'member');
    expect(logs.statusCode).toBe(200);
    expect(logs.json().logs).toHaveLength(1);
    expect(logs.json().logs[0].actor.id).toBe(HR);

    const filtered = path + '&actorId=' + OWNER;
    expect((await request(HR, 'GET', filtered, undefined, 'member')).json()).toMatchObject({ total: 0, logs: [] });

    const { grants } = await prisma.permissionGroup.findUniqueOrThrow({ where: { id: HR_GROUP }, select: { grants: true } });
    const previous = grants as Record<string, Record<string, boolean>>;
    await prisma.permissionGroup.update({
      where: { id: HR_GROUP }, data: { grants: { ...previous, audit_log: { access: true, view_all: true } } },
    });
    try {
      const fullScope = await request(HR, 'GET', filtered, undefined, 'member');
      expect(fullScope.json()).toMatchObject({ total: 1, logs: [{ actor: { id: OWNER } }] });
      const mcp = await request(HR, 'GET', filtered, undefined, 'member', true);
      expect(mcp.statusCode, mcp.body).toBe(200);
      expect(mcp.json().logs[0]).not.toHaveProperty('details');
      expect((await request(HR, 'GET', filtered + '&from=2100-01-01', undefined, 'member')).json()).toMatchObject({ total: 0, logs: [] });
      expect((await request(HR, 'GET', filtered + '&from=invalid', undefined, 'member')).statusCode).toBe(400);
    } finally {
      await prisma.permissionGroup.update({ where: { id: HR_GROUP }, data: { grants: previous } });
    }
  });

  it('blocks changes when the administrator is no longer active', async () => {
    const path = `/api/v1/rbac/users/${MEMBER}/permission-group`;
    expect((await request(INACTIVE, 'PATCH', path, { permissionGroupId: GROUP }, 'admin')).statusCode).toBe(401);
    expect(await assignedGroup(MEMBER)).toBeNull();
  });

  it('keeps organization scope and permission administration separate from profile edit', async () => {
    const before = await prisma.user.findUniqueOrThrow({ where: { id: MEMBER } });
    const auditCount = await prisma.activityLog.count();
    const groupPath = `/api/v1/rbac/users/${MEMBER}/permission-group`;
    expect((await request(HR, 'PATCH', groupPath, { permissionGroupId: GROUP }, 'member')).statusCode).toBe(403);
    expect((await request(HR, 'POST', '/api/v1/admin/rbac/seed-default-groups', undefined, 'member')).statusCode).toBe(403);
    expect((await request(HR, 'PATCH', `/api/v1/permission-groups/${GROUP}`, { name: 'UI label' }, 'member')).statusCode).toBe(403);
    expect((await request(HR, 'POST', `/api/v1/departments/${DEPARTMENT}/members`, { userId: MEMBER }, 'member')).statusCode).toBe(403);
    expect((await request(HR, 'PUT', `/api/v1/users/${MEMBER}`, { isActive: false }, 'member')).statusCode).toBe(403);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: MEMBER } })).toEqual(before);
    expect(await prisma.activityLog.count()).toBe(auditCount);
  });

  it('protects owner identity, password and account state during administrator operations', async () => {
    const before = await prisma.user.findUniqueOrThrow({ where: { id: OWNER } });
    const path = `/api/v1/users/${OWNER}`;
    expect((await request(ADMIN, 'PUT', path, { email: 'updated@example.invalid' })).statusCode).toBe(403);
    expect((await request(ADMIN, 'PUT', `${path}/password`, { password: 'temporary-fixture-secret' })).statusCode).toBe(403);
    expect((await request(ADMIN, 'POST', `${path}/resend-credentials`)).statusCode).toBe(403);
    expect((await request(ADMIN, 'DELETE', path)).statusCode).toBe(403);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: OWNER } })).toEqual(before);
    expect(await prisma.activityLog.count({ where: { userId: ADMIN, entityId: OWNER } })).toBe(0);
  });

  it('rolls back permission writes when the audit write cannot commit', async () => {
    const group = await assignedGroup(MEMBER);
    const auditCount = await prisma.activityLog.count();
    await db.pool.query(`
      ALTER TABLE activity_logs ADD CONSTRAINT fixture_reject_assignment
      CHECK (action <> 'user.assign_permission_group') NOT VALID
    `);
    try {
      const result = await request(ADMIN, 'PATCH', `/api/v1/rbac/users/${MEMBER}/permission-group`, { permissionGroupId: GROUP });
      expect(result.statusCode).toBe(500);
      expect(await assignedGroup(MEMBER)).toBe(group);
      expect(await prisma.activityLog.count()).toBe(auditCount);
    } finally {
      await db.pool.query('ALTER TABLE activity_logs DROP CONSTRAINT fixture_reject_assignment');
    }
  });

  it('serializes concurrent group writes with an unbroken audit chain', async () => {
    const userId = HR;
    const path = `/api/v1/rbac/users/${userId}/permission-group`;
    const start = await assignedGroup(userId);
    const [first, second] = await Promise.all([
      request(OWNER, 'PATCH', path, { permissionGroupId: GROUP }),
      request(ADMIN, 'PATCH', path, { permissionGroupId: null }),
    ]);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    const rows = await prisma.activityLog.findMany({
      where: { entityId: userId, action: 'user.assign_permission_group' },
    });
    const changes = rows.map((row) => row.details as { before: { permissionGroupId: string | null }, after: { permissionGroupId: string | null } });
    const initial = changes.find((change) => change.before.permissionGroupId === start);
    const final = changes.find((change) => change !== initial);
    expect(changes).toHaveLength(2);
    expect(initial).toBeDefined();
    expect(final?.before).toEqual(initial?.after);
    expect(final?.after.permissionGroupId).toBe(await assignedGroup(userId));
    expect((await request(OWNER, 'PATCH', path, { permissionGroupId: HR_GROUP })).statusCode).toBe(200);
  });

  it('keeps permission maintenance available to owners with an idempotent migration preview', async () => {
    expect((await request(OWNER, 'POST', '/api/v1/admin/rbac/seed-default-groups')).statusCode).toBe(200);
    const path = '/api/v1/admin/rbac/migrate-legacy-users';
    const preview = await request(OWNER, 'POST', path, { dryRun: true });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ dryRun: true, memberCount: 1, users: expect.arrayContaining([expect.objectContaining({ userId: MEMBER })]) });
    expect(await assignedGroup(MEMBER)).toBeNull();
    expect((await request(OWNER, 'POST', path, { dryRun: false })).json()).toMatchObject({ memberCount: 1 });
    expect(await assignedGroup(MEMBER)).not.toBeNull();
    expect((await request(OWNER, 'POST', path, { dryRun: false })).json()).toMatchObject({ memberCount: 0 });
  });
  it('hands MCP credential entry to the web form and allows an HR employee to create an ordinary profile there', async () => {
    const handoff = await request(HR, 'GET', '/api/v1/users/creation-handoff', undefined, 'member', true);
    expect(handoff.json()).toEqual({ status: 'requires_web', settingsPath: '/settings/rbac/users?create=password' });
    expect(handoff.headers['cache-control']).toBe('no-store');

    const employee = {
      email: 'web-new-employee@example.invalid',
      fullName: 'New fixture employee',
      password: 'Test-only-onboarding-password',
    };
    const direct = await request(HR, 'POST', '/api/v1/users', employee, 'member', true);
    expect(direct.statusCode).toBe(400);
    expect(direct.json().code).toBe('MCP_OPERATION_NOT_ALLOWED');
    expect(await prisma.user.findUnique({ where: { email: employee.email } })).toBeNull();
    const created = await request(HR, 'POST', '/api/v1/users', employee, 'member');
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({ fullName: employee.fullName, role: 'member' });
    expect(created.json()).not.toHaveProperty('passwordHash');
  });

  it.each([
    { route: '/api/v1/departments', entity: 'department', action: 'department.create' },
    { route: '/api/v1/permission-groups', entity: 'group', action: 'permission_group.create' },
  ])('requires an MCP operation ID on $route while preserving browser creation and audit', async ({ route, entity, action }) => {
    const payload = { name: 'Fixture ' + entity };
    const denied = await request(OWNER, 'POST', route, payload, undefined, true);
    expect(denied.statusCode, denied.body).toBe(400);
    expect(denied.json()).toEqual({ code: 'OPERATION_ID_REQUIRED' });
    expect(await prisma.activityLog.count({ where: { orgId: ORG, userId: OWNER, action } })).toBe(0);

    const created = await request(OWNER, 'POST', route, payload);
    expect(created.statusCode, created.body).toBe(200);
    const entityId = created.json()[entity].id;
    expect(await prisma.activityLog.count({ where: { orgId: ORG, userId: OWNER, action, entityId } })).toBe(1);
  });

  it('requires handoff before deactivation and increments the token version on each status transition', async () => {
    const path = `/api/v1/users/${MEMBER}`;
    const contact = await prisma.contact.create({
      data: { orgId: ORG, assignedUserId: MEMBER, fullName: 'Fixture assigned contact' },
    });
    const snapshot = () => prisma.user.findUniqueOrThrow({
      where: { id: MEMBER }, select: { isActive: true, jwtTokenVersion: true },
    });
    const before = await snapshot();
    const deleted = await request(OWNER, 'DELETE', path);
    expect(deleted.statusCode).toBe(409);
    expect(deleted.json().code).toBe('USER_HANDOFF_REQUIRED');
    expect((await request(OWNER, 'PUT', path, { isActive: false })).statusCode).toBe(409);
    expect(await snapshot()).toEqual(before);

    const handoff = await request(OWNER, 'POST', path + '/handoff', { toUserId: ADMIN });
    expect(handoff.json()).toMatchObject({ success: true, contacts: 1 });
    expect(await prisma.contact.findUnique({ where: { id: contact.id }, select: { assignedUserId: true } }))
      .toEqual({ assignedUserId: ADMIN });
    expect((await request(OWNER, 'DELETE', path)).statusCode).toBe(200);
    expect(await snapshot()).toEqual({ isActive: false, jwtTokenVersion: before.jwtTokenVersion + 1 });
    expect((await request(OWNER, 'PUT', path, { isActive: true })).statusCode).toBe(200);
    expect(await snapshot()).toEqual({ isActive: true, jwtTokenVersion: before.jwtTokenVersion + 2 });
  });

});
