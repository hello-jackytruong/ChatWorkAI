import Fastify from 'fastify';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const data = vi.hoisted(() => {
  const users = [
    { id: 'leader', orgId: 'org', role: 'member', departmentId: 'north', deptRole: 'leader', grants: { engagement_score: { access: true, view_all: true }, contact: { view_all: true }, audit_log: { access: true } } },
    { id: 'sale', orgId: 'org', role: 'member', departmentId: 'north', deptRole: 'member', grants: { engagement_score: { access: true } } },
    { id: 'sibling', orgId: 'org', role: 'member', departmentId: 'south', deptRole: 'leader', grants: { engagement_score: { access: true, view_all: true } } },
    { id: 'foreign', orgId: 'outside', role: 'owner', departmentId: 'east', deptRole: 'leader', grants: {} },
    { id: 'auditor', orgId: 'org', role: 'member', departmentId: null, deptRole: null, grants: { audit_log: { access: true, view_all: true } } },
    { id: 'restricted', orgId: 'org', role: 'member', departmentId: 'north-child', deptRole: 'leader', grants: {} },
  ];
  const departments = [
    { orgId: 'org', id: 'north', path: '/north/' },
    { orgId: 'org', id: 'north-child', path: '/north/north-child/' },
    { orgId: 'org', id: 'south', path: '/south/' },
    { orgId: 'outside', id: 'east', path: '/east/' },
  ];
  const reports = [
    { id: 'leader-report', orgId: 'org', createdBy: 'leader', name: 'Leader report' },
    { id: 'own-report', orgId: 'org', createdBy: 'sale', name: 'Own report' },
    { id: 'sibling-report', orgId: 'org', createdBy: 'sibling', name: 'Sibling report' },
    { id: 'foreign-report', orgId: 'outside', createdBy: 'foreign', name: 'Foreign report' },
  ].map(row => ({ ...row, type: 'conversion_funnel', config: {} }));
  return {
    users, reports,
    db: {
      user: {
        findUnique: vi.fn(async ({ where }) => {
          const user = users.find(row => row.id === where.id);
          return user ? {
            role: user.role, orgId: user.orgId, isActive: true,
            permissionGroup: { orgId: user.orgId, grants: user.grants, archivedAt: null },
          } : null;
        }),
        findFirst: vi.fn(async ({ where }) => {
          const user = users.find(row => row.id === where.id && row.orgId === where.orgId);
          return user ? { ...user, departmentMember: { deptRole: user.deptRole, departmentId: user.departmentId, department: departments.find(row => row.id === user.departmentId) } } : null;
        }),
      },
      department: { findMany: vi.fn(async ({ where }) => departments.filter(row =>
        (where.AND ?? [where]).every((clause: { orgId?: string; id?: { in: string[] }; path?: { startsWith: string } }) =>
          (!clause.orgId || row.orgId === clause.orgId) && (!clause.id || clause.id.in.includes(row.id)) &&
          (!clause.path || row.path.startsWith(clause.path.startsWith))))) },

      departmentMember: { findMany: vi.fn(async ({ where }) => users.filter(row => where.departmentId?.in.includes(row.departmentId)).map(row => ({ userId: row.id }))) },
      contactAccess: { findMany: vi.fn(async ({ where }) => where.userId.in.filter((id: string) => id !== 'restricted').map((id: string) => ({ contactId: 'contact-' + id, userId: id, role: 'primary' }))) },
      contact: { groupBy: vi.fn(async () => []) },
      appointment: { groupBy: vi.fn(async ({ where }) => where.appointmentDate?.lt > new Date('2026-01-01T20:00:00Z') ? [{ status: 'completed', type: 'meeting', _count: 1 }] : []) },
      zaloAccount: { findMany: vi.fn(async ({ where }) => (where.ownerUserId?.in ?? []).map((id: string) => ({ id: 'nick-' + id, ownerUserId: id, archivedAt: null }))) },
      zaloAccountAccess: { findMany: vi.fn(async () => []) },
      savedReport: {
        findFirst: vi.fn(async ({ where }) => reports.find(row => row.id === where.id && row.orgId === where.orgId && (!where.createdBy || where.createdBy.in.includes(row.createdBy))) ?? null),
        findMany: vi.fn(async ({ where }) => reports.filter(row => row.orgId === where.orgId && (!where.createdBy || where.createdBy.in.includes(row.createdBy)))),
      },
      activityLog: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
      zaloAccountStatusLog: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
      automationEventLog: { count: vi.fn(async () => 0) },
      $queryRaw: vi.fn(async (..._args: unknown[]) => []),
    },
  };
});
vi.mock('../src/shared/database/prisma-client.js', () => ({
  prisma: data.db,
  tenantTransaction: (query: (tx: typeof data.db) => unknown) => query(data.db),
}));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: any, reply: any) => {
    const user = data.users.find(row => row.id === request.headers['x-test-user']);
    if (!user) return reply.code(401).send({});
    request.user = user;
  },
}));

import { analyticsRoutes } from '../src/modules/analytics/analytics-routes.js';
import { savedReportRoutes } from '../src/modules/analytics/saved-report-routes.js';
import { dashboardActionHubRoutes } from '../src/modules/dashboard/dashboard-action-hub-routes.js';
import { reportAnalyticsRoutes } from '../src/modules/dashboard/report-analytics-routes.js';
import { reportRoutes } from '../src/modules/dashboard/report-routes.js';

const app = Fastify();
beforeAll(async () => {
  await app.register(analyticsRoutes);
  await app.register(savedReportRoutes);
  await app.register(dashboardActionHubRoutes);
  await app.register(reportAnalyticsRoutes);
  await app.register(reportRoutes);
});
afterAll(() => app.close());

function call(id: string, path: string, method: 'GET' | 'POST' = 'GET', payload?: object) {
  return app.inject({ method, url: '/api/v1/' + path, headers: { 'x-test-user': id }, ...(payload && { payload }) });
}

it('uses the saved-report owner scope on get and run', async () => {
  expect((await call('sale', 'saved-reports')).json().data.map((row: { id: string }) => row.id)).toEqual(['own-report']);
  expect((await call('sale', 'saved-reports/own-report')).statusCode).toBe(200);
  expect((await call('sale', 'saved-reports/own-report/run', 'POST')).statusCode).toBe(200);
  for (const id of ['sibling-report', 'foreign-report']) {
    expect((await call('leader', 'saved-reports/' + id)).statusCode).toBe(404);
    expect((await call('leader', 'saved-reports/' + id + '/run', 'POST')).statusCode).toBe(404);
  }
  expect((await call('leader', 'saved-reports/own-report/run', 'POST')).statusCode).toBe(200);
});

it('denies a sibling, foreign department and foreign user from the Action Hub', async () => {
  expect((await call('leader', 'dashboard/action-hub/team?deptIds=south')).statusCode).toBe(403);
  expect((await call('leader', 'dashboard/action-hub/team?deptIds=east')).statusCode).toBe(403);
  expect((await call('leader', 'dashboard/action-hub/me?asUserId=foreign')).statusCode).toBe(403);
  expect((await call('leader', 'dashboard/action-hub/me?asUserId=sibling')).statusCode).toBe(403);
});

it('limits scoped analytics and denies missing grants and out-of-scope custom filters', async () => {
  const funnel = await call('sale', 'analytics/conversion-funnel?from=2026-01-01&to=2026-01-01');
  expect(funnel.statusCode).toBe(200);
  expect(funnel.json()).toMatchObject({ totalContacts: 0, timezone: 'UTC' });
  expect(data.db.contact.groupBy).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ orgId: 'org', id: { in: ['contact-sale'] } }),
  }));
  expect((await call('leader', 'analytics/conversion-funnel?from=2026-01-01&to=2026-01-01')).statusCode).toBe(200);
  expect(data.db.contact.groupBy).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ orgId: 'org', id: undefined }),
  }));
  expect((await call('restricted', 'analytics/conversion-funnel')).statusCode).toBe(403);
  const settings = { metrics: ['contacts_new'], groupBy: 'day', dateRange: { from: '2026-01-01', to: '2026-01-01' } };
  expect((await call('sale', 'analytics/custom', 'POST', { ...settings, filters: { userId: 'sibling' } })).statusCode).toBe(403);
  expect((await call('leader', 'analytics/custom', 'POST', { ...settings, metrics: ['unknown'] })).statusCode).toBe(400);
  expect((await call('leader', 'analytics/custom', 'POST', { ...settings, filters: { unknown: 'x' } })).statusCode).toBe(400);
});

it('requires the organization audit grant for the audit report', async () => {
  expect((await call('leader', 'reports/audit')).statusCode).toBe(403);
  expect((await call('auditor', 'reports/audit')).statusCode).toBe(200);
});

it('takes the whole inclusive report day and uses the same authorized rows for the XLSX', async () => {
  expect((await call('leader', 'reports/appointments?from=2026-02-30&to=2026-03-01')).statusCode).toBe(400);
  expect((await call('leader', 'reports/appointments?from=2024-01-01&to=2026-01-01')).statusCode).toBe(400);
  const range = 'from=2026-01-01&to=2026-01-01';
  const dataset = await call('leader', 'reports/appointments?' + range);
  expect(dataset.json()).toMatchObject({ timezone: 'UTC', byStatus: [{ status: 'completed', count: 1 }] });
  expect(data.db.appointment.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
    orgId: 'org', contactId: { in: ['contact-leader', 'contact-sale'] },
    appointmentDate: { gte: new Date('2026-01-01T00:00:00Z'), lt: new Date('2026-01-02T00:00:00Z') },
  }) }));
  const link = 'reports/export?type=appointments&' + range;
  expect((await call('sale', link + '&format=base64')).statusCode).toBe(403);
  const browser = await call('leader', link);
  const exported = await call('leader', link + '&format=base64');
  expect(browser.headers['content-type']).toMatch(/spreadsheetml\.sheet/);
  expect(exported.headers['cache-control']).toBe('private, no-store');
  expect(exported.json()).toMatchObject({ filename: 'appointments-report.xlsx', mimeType: browser.headers['content-type'] });
  const bytes = Buffer.from(exported.json().data, 'base64');
  expect(bytes.length).toBeLessThan(512 * 1024);
  const xlsx = new ExcelJS.Workbook();
  await xlsx.xlsx.load(bytes as never);
  expect(xlsx.worksheets[0].getRow(2).values).toEqual([, 'completed', 1]);
});
