import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import fastifyJwt from '@fastify/jwt';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { injectFixtureStdio, signFixtureAccess } from './auth-session-fixture.js';

const id = () => randomUUID();
const orgId = id();
const outsideOrgId = id();
const manager = { id: id(), orgId, role: 'member', email: 'manager@example.test', tv: 0 } as const;
const sale = { id: id(), orgId, role: 'member', email: 'sale@example.test', tv: 0 } as const;
const sibling = { id: id(), orgId, role: 'member', email: 'sibling@example.test', tv: 0 } as const;
const outsider = { id: id(), orgId: outsideOrgId, role: 'owner', email: 'outsider@example.test', tv: 0 } as const;
const north = id();
const south = id();
const from = '2026-01-01';
const to = '2026-01-02';
const query = '?from=' + from + '&to=' + to;
const targetReportId = id();
const ownReportId = id();
const nonceSet = new Set<string>();
vi.mock('../src/shared/redis-client.js', () => ({
  getRedis: async () => ({ set: async (nonce: string) => nonceSet.has(nonce) ? null : (nonceSet.add(nonce), 'OK') }),
}));

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('authorized report PostgreSQL integration', () => {
  let app: ReturnType<typeof Fastify>;
  let fixture: Awaited<ReturnType<typeof createChatbotDb>>;
  let db: typeof import('../src/shared/database/prisma-client.js').prisma;
  let issueCredential: typeof import('../src/modules/mcp-auth/credential.js').issueCredential;
  let restSecrets: typeof import('../src/modules/mcp-auth/credential.js').restSecrets;
  const access = new Map<string, string>();

  beforeAll(async () => {
    fixture = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', fixture.url);
    vi.stubEnv('MCP_OAUTH_ENABLED', 'true');
    vi.stubEnv('MCP_REPORTS_ENABLED', 'true');
    ({ prisma: db } = await import('../src/shared/database/prisma-client.js'));
    ({ issueCredential, restSecrets } = await import('../src/modules/mcp-auth/credential.js'));
    const { dashboardRoutes } = await import('../src/modules/dashboard/dashboard-routes.js');
    const { dashboardActionHubRoutes } = await import('../src/modules/dashboard/dashboard-action-hub-routes.js');
    const { reportRoutes } = await import('../src/modules/dashboard/report-routes.js');
    const { reportAnalyticsRoutes } = await import('../src/modules/dashboard/report-analytics-routes.js');
    const { analyticsRoutes } = await import('../src/modules/analytics/analytics-routes.js');
    const { savedReportRoutes } = await import('../src/modules/analytics/saved-report-routes.js');
    app = Fastify();
    await app.register(fastifyJwt, { secret: 'local-report-test-secret-not-for-running-a-server' });
    const { mountMcpStdioAuthorization } = await import('../src/modules/mcp-auth/routes.js');
    mountMcpStdioAuthorization(app);
    for (const routes of [dashboardRoutes, dashboardActionHubRoutes, reportRoutes, reportAnalyticsRoutes, analyticsRoutes, savedReportRoutes]) {
      await app.register(routes);
    }

    await db.organization.createMany({ data: [{ id: orgId, name: 'CRM reports' }, { id: outsideOrgId, name: 'Other CRM' }] });
    const group = await db.permissionGroup.create({
      data: {
        orgId, name: 'Reports',
        grants: { engagement_score: { access: true, view_all: true }, contact: { view_all: true }, mcp: { access: true } },
      },
    });
    const staffGroup = await db.permissionGroup.create({
      data: { orgId, name: 'Scoped analytics', grants: { engagement_score: { access: true } } },
    });
    await db.user.createMany({ data: [manager, sale, sibling, outsider].map(user => ({
      id: user.id, orgId: user.orgId, fullName: user.email.split('@')[0], role: user.role, passwordHash: 'fixture',
      permissionGroupId: user === manager ? group.id : user === sale ? staffGroup.id : undefined,
    })) });
    for (const user of [manager, sale]) access.set(user.id, await signFixtureAccess(app, fixture.pool, user.id, user.orgId));
    await db.department.createMany({ data: [
      { id: north, orgId, name: 'North', path: '/' + north + '/' },
      { id: south, orgId, name: 'South', path: '/' + south + '/' },
    ] });
    await db.departmentMember.createMany({ data: [
      { userId: manager.id, departmentId: north, deptRole: 'leader' }, { userId: sale.id, departmentId: north }, { userId: sibling.id, departmentId: south },
    ] });

    for (const [i, user] of [sale, sibling, outsider].entries()) {
      const account = await db.zaloAccount.create({ data: { ownerUserId: user.id, orgId: user.orgId, displayName: ['North', 'South', 'Other'][i] } });
      if (user === sale) {
        await db.zaloAccountAccess.create({ data: { userId: manager.id, zaloAccountId: account.id, permission: 'read' } });
      }
      const contact = await db.contact.create({
        data: { orgId: user.orgId, assignedUserId: user.id, fullName: 'Fixture ' + i, source: 'web', status: 'converted', createdAt: new Date('2026-01-01T23:59:00Z') },
      });
      await db.contactAccess.create({ data: { orgId: user.orgId, userId: user.id, contactId: contact.id } });
      const conversation = await db.conversation.create({ data: { orgId: user.orgId, zaloAccountId: account.id, contactId: contact.id } });
      const details = { conversationId: conversation.id, repliedByUserId: user.id };
      await db.message.createMany({ data: [
        { ...details, senderType: 'self', sentAt: new Date('2026-01-02T23:59:59.999Z') },
        { ...details, senderType: 'contact', sentAt: new Date('2026-01-02T23:59:59.999Z') },
        { ...details, senderType: 'self', sentAt: new Date('2026-01-03T00:00:00Z') },
      ] });
      await db.appointment.create({
        data: { orgId: user.orgId, assignedUserId: user.id, contactId: contact.id, status: 'completed', type: 'meeting', appointmentDate: new Date('2026-01-02T23:59:59.999Z') },
      });
      await db.dailyMessageStat.create({
        data: { orgId: user.orgId, zaloAccountId: account.id, userId: user.id, avgResponseTime: i * 100 + 40, statDate: new Date('2026-01-02T00:00:00Z') },
      });
    }
    await db.savedReport.createMany({ data: [
      { id: targetReportId, orgId, name: 'Sibling', type: 'conversion_funnel', createdBy: sibling.id },
      { id: ownReportId, orgId, name: 'Own', type: 'conversion_funnel', config: { dateRange: { from, to } }, createdBy: sale.id },
    ] });
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
      await db?.$disconnect();
    } finally {
      await fixture?.close();
      vi.unstubAllEnvs();
    }
  });

  function browser(url: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', user: typeof manager | typeof sale = manager, payload?: object, cookie?: string) {
    return app.inject({
      method, url, headers: { authorization: 'Bearer ' + access.get(user.id), ...(cookie && { cookie }) },
      ...(payload && { payload }),
    });
  }

  it('shares scoped browser, stdio and delegated tool data while excluding the sibling and foreign tenant', async () => {
    const url = '/api/v1/reports/messages' + query;
    const web = await browser(url);
    expect(web.statusCode).toBe(200);
    expect(web.json()).toEqual({ from, to, timezone: 'UTC', data: [{ date: to, sent: 1, received: 1, total: 2 }] });
    const stdio = await injectFixtureStdio(app, access.get(manager.id)!, 'GET', url);
    expect(stdio.json()).toEqual(web.json());
    const delegated = await app.inject({
      method: 'GET', url,
      headers: {
        'x-zalocrm-mcp-bridge': restSecrets.peer,
        'x-zalocrm-mcp-credential': issueCredential(restSecrets.key, manager, { method: 'GET', url }, 'human', 'reports-fixture'),
      },
    });
    expect(delegated.statusCode).toBe(200);
    expect(delegated.json()).toEqual(web.json());
    const volume = (await browser('/api/v1/dashboard/message-volume' + query)).json();
    expect(volume.data).toEqual([{ date: to, sent: 1, received: 1 }]);
    expect((await browser('/api/v1/reports/nick-fleet' + query)).json().nicks.map((nick: { name: string }) => nick.name)).toEqual(['North']);

    const path = '/api/v1/reports/export' + query + '&type=messages';
    const binary = await browser(path);
    const encoded = await browser(path + '&format=base64');
    const sheet = new ExcelJS.Workbook();
    await sheet.xlsx.load(binary.rawPayload as never);
    expect(sheet.worksheets[0].getRow(2).values).toEqual([, to, 1, 1, 2]);
    await sheet.xlsx.load(Buffer.from(encoded.json().data, 'base64') as never);
    expect(sheet.worksheets[0].getRow(2).values).toEqual([, to, 1, 1, 2]);
    expect((await browser(path, 'GET', sale)).statusCode).toBe(403);
  });

  it('enforces saved-owner CRUD, merges distinct grouping labels, and scopes response stats', async () => {
    const reports = '/api/v1/saved-reports/';
    expect((await browser(reports + targetReportId, 'PUT', manager, { name: 'Changed' })).statusCode).toBe(404);
    expect((await browser(reports + targetReportId, 'DELETE')).statusCode).toBe(404);
    expect((await browser(reports + targetReportId + '/run', 'POST')).statusCode).toBe(404);
    const personal = await browser(reports + ownReportId + '/run', 'POST', sale);
    expect(personal.json()).toMatchObject({ totalContacts: 1, from, to });
    expect((await browser(reports + ownReportId, 'PUT', sale, { name: 'Updated' })).json().name).toBe('Updated');
    expect((await browser('/api/v1/saved-reports?page=2&limit=1')).json()).toEqual({ data: [], page: 2, limit: 1, total: 1, hasMore: false });
    const funnel = await browser(reports + ownReportId + '/run', 'POST');
    expect(funnel.json()).toMatchObject({ totalContacts: 2, from, to });
    const custom = await browser('/api/v1/analytics/custom', 'POST', manager, {
      metrics: ['messages_sent', 'contacts_new', 'appointments', 'avg_response_time'],
      groupBy: 'day',
      dateRange: { from, to },
    });
    expect(custom.statusCode).toBe(200);
    expect(custom.json()).toMatchObject({
      labels: [from, to],
      datasets: [
        { metric: 'messages_sent', data: [0, 1] }, { metric: 'contacts_new', data: [2, 0] },
        { metric: 'appointments', data: [0, 2] }, { metric: 'avg_response_time', data: [null, 40] },
      ],
    });
    expect((await browser('/api/v1/analytics/response-time' + query)).json()).toMatchObject({
      overall: 40, byUser: [{ userId: sale.id, fullName: 'sale', avgSeconds: 40 }],
    });
    expect((await browser('/api/v1/dashboard/action-hub/team?deptIds=' + south)).statusCode).toBe(403);
    expect((await browser('/api/v1/reports/pipeline' + query)).statusCode).toBe(200);
    expect((await browser('/api/v1/reports/lead-pool' + query)).statusCode).toBe(200);
  });

  it('requires nick read access as well as operator scope and privacy clearance for urgent previews', async () => {
    const secret = 'Fixture urgent message';
    const account = await db.zaloAccount.findFirstOrThrow({ where: { orgId, ownerUserId: sale.id } });
    await db.zaloAccountAccess.deleteMany({ where: { userId: manager.id, zaloAccountId: account.id } });
    const conversation = await db.conversation.findFirstOrThrow({ where: { orgId, zaloAccountId: account.id } });
    await db.zaloAccount.update({ where: { id: account.id }, data: { privacyMode: 'sub' } });
    await db.conversation.update({
      where: { id: conversation.id }, data: { unreadCount: 2, isReplied: false, lastMessageAt: new Date() },
    });
    await db.message.create({
      data: { conversationId: conversation.id, senderType: 'contact', contentType: 'text', content: secret, sentAt: new Date() },
    });
    const url = '/api/v1/dashboard/action-hub/me?asUserId=' + sale.id;

    const masked = await browser(url);
    expect(masked.statusCode).toBe(200);
    expect(masked.json()).toMatchObject({
      targetUserId: sale.id,
      kpi: { unreplied: { public: 1, private: 0 } },
      urgent: [{ conversationId: conversation.id, unreadCount: 2, redacted: true }],
    });
    expect(masked.json().urgent[0].messagePreview).not.toContain(secret);
    expect((await browser(url, 'GET', sale)).json().urgent[0].messagePreview).toBe(secret);

    await db.zaloAccountAccess.create({ data: { userId: manager.id, zaloAccountId: account.id, permission: 'read' } });
    expect((await browser(url)).json()).toMatchObject({
      kpi: { unreplied: { public: 1, private: 0 } },
      urgent: [{ unreadCount: 2, redacted: false, messagePreview: secret }],
    });

    await db.zaloAccount.update({ where: { id: account.id }, data: { privacyMode: 'main' } });
    const privateNick = (await browser(url)).json();
    expect(privateNick).toMatchObject({
      kpi: { unreplied: { public: 0, private: 1 } },
      urgent: [{ unreadCount: 2, redacted: true, isPrivateNick: true }],
    });
    expect(privateNick.urgent[0].messagePreview).not.toContain(secret);
    const volume = '/api/v1/dashboard/message-volume' + query;
    expect((await browser(volume, 'GET', sale)).json().data).toEqual([]);
    await db.userPrivacySession.create({
      data: { userId: sale.id, sessionToken: 'fixture-privacy-cookie', expiresAt: new Date(Date.now() + 60_000) },
    });
    expect((await browser(volume, 'GET', sale, undefined, 'priv_session=fixture-privacy-cookie')).json().data)
      .toEqual([{ date: to, sent: 1, received: 1 }]);
  });

});
