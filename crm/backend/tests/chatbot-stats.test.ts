import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')(
  'account scope, stable cursors and production counts',
  () => {
    let db: Awaited<ReturnType<typeof createChatbotDb>>,
      history: typeof import('../src/modules/chatbot/engine/history.js');
    let orm: typeof import('../src/shared/database/prisma-client.js').prisma;
    const employee = { orgId: 'org', userId: 'user', manager: false, canReadConversations: true, canReadKnowledge: false, canApprove: false, canUseMcp: false, unlocked: false };
    beforeAll(async () => {
      db = await createChatbotDb();
      vi.stubEnv('DATABASE_URL', db.url);
      await db.pool.query(`INSERT INTO organizations(id,name,updated_at) VALUES('org','Test',now());
      INSERT INTO users(id,org_id,password_hash,full_name,updated_at) VALUES('user','org','x','First',now()),('other','org','x','Second',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES('mine','org','user','sub'),('theirs','org','other','sub');
      INSERT INTO chatbot_runs(id,org_id,kind,principal_id,assistant_id,account_id,permission,mode,trigger_ids,decision,created_at)
      SELECT id,'org',kind,principal,'agent',acct,'suggest','draft','[]',verdict,'2026-01-01T01:00:00Z'::timestamptz
      FROM(VALUES ('a','customer','user','mine','reply'),('b','customer','other','mine','silent'),('c','replay','user','mine','reply'),
        ('d','customer','other','theirs','error'),('e','owner','other',NULL,'reply')) AS x(id,kind,principal,acct,verdict);`);
      history = await import('../src/modules/chatbot/engine/history.js');
      orm = (await import('../src/shared/database/prisma-client.js')).prisma;
    }, 180000);
    afterAll(async () => {
      await orm?.$disconnect();
      await db?.close();
      vi.unstubAllEnvs();
    });
    it('uses the ID tie-breaker and counts only accessible customer runs', async () => {
      const first = await history.listRuns(employee, { limit: '2' });
      expect(first.items.map((r) => r.id)).toEqual(['c', 'b']);
      const second = await history.listRuns(employee, { limit: '2', cursor: first.nextCursor });
      expect(second.items.map((r) => r.id)).toEqual(['a']);
      expect(second.nextCursor).toBeNull();
      expect(await history.stats(employee, {})).toMatchObject({
        total: 2,
        generated: 1,
        silent: 1,
        failed: 0,
        delivered: 0,
      });
      expect(await history.stats(employee, { accountId: 'theirs' })).toMatchObject({ total: 0 });
      await expect(history.authorizedRun(employee, 'e')).rejects.toMatchObject({ statusCode: 404 });
    });
  },
);
