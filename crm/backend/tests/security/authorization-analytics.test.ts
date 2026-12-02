import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { signFixtureAccess } from '../auth-session-fixture.js';
import { createChatbotDb } from '../chatbot-db-fixture.js';

describe.runIf(process.env.AUTHORIZATION_ANALYTICS_DB_TEST === '1')('analytics and customer timeline scopes', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let app: FastifyInstance;
  let disconnect: () => Promise<void>;
  const tokens: Record<string, string> = {};
  const dates = 'from=2026-01-01&to=2026-12-31';
  const get = (id: string, url: string) => app.inject({ url, headers: { authorization: `Bearer ${tokens[id]}` } });

  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    await db.pool.query(`
      INSERT INTO organizations(id,name,updated_at) VALUES ('org','Fixture',now()),('foreign','Foreign',now());
      INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES
        ('analyst','org','Analyst','{"engagement_score":{"access":true},"contact":{"access":true}}',now()),
        ('wide','org','Wide','{"engagement_score":{"access":true,"view_all":true},"contact":{"access":true}}',now());
      INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,updated_at) VALUES
        ('member','org','fixture','Member','member','analyst',now()),
        ('leader','org','fixture','Leader','member','analyst',now()),
        ('wide','org','fixture','Wide','member','wide',now()),
        ('outsider','org','fixture','Other','member','analyst',now()),
        ('no-grant','org','fixture','No grant','member',NULL,now()),
        ('foreign','foreign','fixture','Foreign','member',NULL,now());
      INSERT INTO departments(id,org_id,name,path,updated_at) VALUES ('dept','org','Department','/dept/',now());
      INSERT INTO department_members(id,department_id,user_id,dept_role) VALUES
        ('leader','dept','leader','leader'), ('member','dept','member','member');
      INSERT INTO contacts(id,org_id,full_name,assigned_user_id,status,created_at,updated_at) VALUES
        ('mine','org','Mine','member','converted','2026-03-01','2026-03-04'),
        ('theirs','org','Theirs','outsider','converted','2026-03-01','2026-03-18'),
        ('foreign','foreign','Foreign','foreign','converted','2026-03-01','2026-03-12');
      INSERT INTO contact_access(id,org_id,contact_id,user_id,role,updated_at) VALUES
        ('mine','org','mine','member','primary',now()),('theirs','org','theirs','outsider','primary',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES
        ('readable','org','member','sub'),('private','org','outsider','main');
      INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission) VALUES
        ('wide-readable','readable','wide','read'),('wide-private','private','wide','read');
      INSERT INTO conversations(id,org_id,zalo_account_id,contact_id,external_thread_id) VALUES
        ('plain','org','readable','mine','one'),('private','org','private','mine','two');
      INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,sent_at) VALUES
        ('plain','plain','contact','fixture','Visible detail','2026-03-02'),
        ('private','private','contact','fixture','Private detail','2026-03-02');
      INSERT INTO daily_message_stats(id,org_id,user_id,zalo_account_id,stat_date,avg_response_time_seconds) VALUES
        ('plain','org','member','readable','2026-03-02',20),
        ('private','org','member','private','2026-03-02',500);
      INSERT INTO activity_logs(id,org_id,entity_type,entity_id,action,details) VALUES
        ('plain','org','contact','mine','first_inbound','{"messageId":"plain","preview":"Visible detail"}'),
        ('private','org','contact','mine','first_inbound','{"messageId":"private","preview":"Private detail"}');
      INSERT INTO saved_reports(id,org_id,name,type,config,created_by) VALUES
        ('mine','org','My report','conversion_funnel','{"dateRange":{"from":"2026-01-01","to":"2026-12-31"}}','member'),
        ('theirs','org','Other report','conversion_funnel','{}','outsider');
    `);
    app = Fastify();
    await app.register(jwt, { secret: randomUUID() });
    await app.register((await import('../../src/modules/analytics/analytics-routes.js')).analyticsRoutes);
    await app.register((await import('../../src/modules/analytics/saved-report-routes.js')).savedReportRoutes);
    await app.register((await import('../../src/modules/activity/timeline-routes.js')).timelineRoutes);
    const { prisma } = await import('../../src/shared/database/prisma-client.js');
    disconnect = () => prisma.$disconnect();
    for (const id of ['member', 'leader', 'wide', 'outsider', 'no-grant']) {
      tokens[id] = await signFixtureAccess(app, db.pool, id, 'org');
    }
  }, 240_000);

  afterAll(async () => {
    try {
      await app?.close();
      await disconnect?.();
    } finally {
      await db?.close();
      vi.unstubAllEnvs();
    }
  });

  it('uses explicit access and computes current member, department, and organization scopes', async () => {
    const url = `/api/v1/analytics/conversion-funnel?${dates}`;
    for (const user of ['member', 'leader', 'wide']) {
      const res = await get(user, url);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ totalContacts: user === 'wide' ? 2 : 1 });
    }
    expect((await get('no-grant', url)).statusCode).toBe(403);
    const res = await get('leader', `/api/v1/analytics/team-performance?${dates}`);
    expect(res.json().users.map((entry: { userId: string }) => entry.userId).sort()).toEqual(['leader', 'member']);
    await db.pool.query("UPDATE departments SET archived_at=now() WHERE id='dept'");
    try {
      const archived = await get('leader', url);
      expect(archived.json().totalContacts).toBe(0);
    } finally {
      await db.pool.query("UPDATE departments SET archived_at=NULL WHERE id='dept'");
    }
  });

  it('uses caller scope for saved execution and keeps write scope separate', async () => {
    const run = (user: string, id: string) => app.inject({
      method: 'POST', url: `/api/v1/saved-reports/${id}/run`,
      headers: { authorization: `Bearer ${tokens[user]}` },
    });
    const visible = await run('leader', 'mine');
    expect(visible.statusCode, visible.body).toBe(200);
    expect(visible.json().totalContacts).toBe(1);
    expect((await run('member', 'theirs')).statusCode).toBe(404);
    expect((await app.inject({
      method: 'DELETE', url: '/api/v1/saved-reports/theirs',
      headers: { authorization: `Bearer ${tokens.wide}` },
    })).statusCode).toBe(404);
  });

  it('keeps organization contact browsing separate from organization analytics', async () => {
    await db.pool.query("UPDATE permission_groups SET grants=jsonb_set(grants,'{contact,view_all}','true') WHERE id='analyst'");
    const prior = process.env.CONTACT_VIEW_ALL_ENABLED;
    process.env.CONTACT_VIEW_ALL_ENABLED = 'true';
    try {
      const res = await get('member', `/api/v1/analytics/conversion-funnel?${dates}`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().totalContacts).toBe(1);
    } finally {
      if (prior === undefined) delete process.env.CONTACT_VIEW_ALL_ENABLED;
      else process.env.CONTACT_VIEW_ALL_ENABLED = prior;
      await db.pool.query("UPDATE permission_groups SET grants=grants #- '{contact,view_all}' WHERE id='analyst'");
    }
  });

  it('keeps message and response metrics within ACL and Privacy when CRM metrics expand', async () => {
    const response = await get('wide', `/api/v1/analytics/response-time?${dates}`);
    expect(response.json()).toMatchObject({ overall: 20 });
    const report = await app.inject({
      method: 'POST', url: '/api/v1/analytics/custom',
      headers: { authorization: `Bearer ${tokens.wide}` },
      payload: { metrics: ['messages_received'], groupBy: 'day', dateRange: { from: '2026-01-01', to: '2026-12-31' } },
    });
    expect(report.json()).toMatchObject({ datasets: [{ metric: 'messages_received', data: [1] }] });
  });

  it('includes a private nick only while its owner has an active Privacy session', async () => {
    await db.pool.query(`
      INSERT INTO contact_access(id,org_id,contact_id,user_id,role,updated_at)
        VALUES ('shared','org','mine','outsider','collaborator',now());
      INSERT INTO user_privacy_sessions(id,user_id,session_token,expires_at)
        VALUES ('privacy','outsider','fixture-privacy',now()+interval '15 minutes');
    `);
    const report = (cookie?: string) => app.inject({
      method: 'POST', url: '/api/v1/analytics/custom',
      headers: { authorization: `Bearer ${tokens.outsider}`, ...(cookie ? { cookie } : {}) },
      payload: { metrics: ['messages_received'], groupBy: 'day', dateRange: { from: '2026-01-01', to: '2026-12-31' } },
    });
    const locked = await report();
    expect(locked.statusCode, locked.body).toBe(200);
    expect(locked.json().datasets[0].data).toEqual([]);
    const unlocked = await report('priv_session=fixture-privacy');
    expect(unlocked.statusCode, unlocked.body).toBe(200);
    expect(unlocked.json().datasets[0].data).toEqual([1]);
  });

  it('uses contact scope and hides restricted previews in timeline and CSV export', async () => {
    expect((await get('member', '/api/v1/timeline/export?customerId=theirs')).statusCode).toBe(404);
    for (const url of [
      '/api/v1/customers/mine/timeline',
      '/api/v1/customers/mine/activity-log',
      '/api/v1/timeline/export?customerId=mine',
    ]) {
      const res = await get('member', url);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).toContain('Visible detail');
      expect(res.body).not.toContain('Private detail');
    }
    const search = await get('member', '/api/v1/customers/mine/activity-log?search=Private%20detail');
    expect(search.json().items).toEqual([]);
  });
});
