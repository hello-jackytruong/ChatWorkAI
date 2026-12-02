import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import Fastify from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { signFixtureAccess } from './auth-session-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('CRM activity pagination on PostgreSQL', () => {
  it('uses stable cursors across a representative timeline and excludes the other tenant', async () => {
    const fixture = await createChatbotDb();
    const app = Fastify();
    vi.stubEnv('DATABASE_URL', fixture.url);
    const { prisma } = await import('../src/shared/database/prisma-client.js');
    try {
      const { timelineRoutes } = await import('../src/modules/activity/timeline-routes.js');
      await app.register(fastifyJwt, { secret: 'local-crm-activity-test-secret' });
      await app.register(timelineRoutes);

      const orgId = randomUUID();
      const otherOrgId = randomUUID();
      const userId = randomUUID();
      const contactId = randomUUID();
      const email = 'owner@example.test';
      await prisma.organization.createMany({ data: [{ id: orgId, name: 'Timeline' }, { id: otherOrgId, name: 'Other' }] });
      await prisma.user.create({
        data: { id: userId, orgId, fullName: 'Fixture owner', email, passwordHash: 'fixture', role: 'owner' },
      });
      await prisma.contact.create({ data: { id: contactId, orgId, fullName: 'Fixture contact' } });
      await fixture.pool.query(`
        INSERT INTO activity_logs (id, org_id, actor_type, action, entity_type, entity_id, created_at)
        SELECT 'fixture-' || lpad(i::text, 5, '0'), $1, 'system', 'test activity', 'contact', $2,
          '2026-11-01'::timestamp + (i / 101) * interval '1 day'
        FROM generate_series(1, 10000) AS seed(i)
      `, [orgId, contactId]);
      await fixture.pool.query(`
        INSERT INTO activity_logs (id, org_id, actor_type, action, entity_type, entity_id, created_at)
        VALUES ('outside', $1, 'system', 'outside', 'contact', $2, '2026-12-02')
      `, [otherOrgId, contactId]);
      await fixture.pool.query('ANALYZE activity_logs');

      const authorization = 'Bearer ' + await signFixtureAccess(app, fixture.pool, userId, orgId);
      const observed = new Set<string>();
      let cursor: string | null = null;
      let cursorId: string | null = null;
      const started = performance.now();
      for (let page = 0; page < 5; page++) {
        const query = new URLSearchParams({ limit: '40' });
        if (cursor && cursorId) {
          query.set('cursor', cursor);
          query.set('cursorId', cursorId);
        }
        const response = await app.inject({
          url: '/api/v1/customers/' + contactId + '/activity-log?' + query,
          headers: { authorization },
        });
        expect(response.statusCode).toBe(200);
        const data = response.json();
        expect(data.items).toHaveLength(40);
        for (const item of data.items) {
          expect(item.orgId).toBe(orgId);
          expect(observed.has(item.id)).toBe(false);
          observed.add(item.id);
        }
        cursor = data.nextCursor;
        cursorId = data.nextCursorId;
      }
      expect(observed.size).toBe(200);
      console.info('CRM activity: 5 authenticated pages over 10,000 seeded rows took ' + Math.round(performance.now() - started) + ' ms.');
    } finally {
      await app.close();
      await prisma.$disconnect();
      await fixture.close();
      vi.unstubAllEnvs();
    }
  }, 60_000);
});
