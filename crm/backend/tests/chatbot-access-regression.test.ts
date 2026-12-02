import { signFixtureAccess } from './auth-session-fixture.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')(
  'chatbot access after permissions and source content change',
  () => {
    let db: Awaited<ReturnType<typeof createChatbotDb>>, app: FastifyInstance;
    let disconnect: () => Promise<void>;
    const approve = { expectedRevision: 1, expectedEpoch: 0 };
    const call = async (url: string, data?: object, user = 'owner', org = 'org') =>
      app.inject({
        method: data ? 'POST' : 'GET',
        url: '/api/v1/chatbot/' + url,
        headers: {
          authorization: 'Bearer ' + (await signFixtureAccess(app, db.pool, user, org)),
        },
        payload: data,
      });
    beforeAll(async () => {
      db = await createChatbotDb();
      await db.pool.query(`
      CREATE ROLE fixture_chatbot_app LOGIN NOSUPERUSER NOBYPASSRLS;
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO fixture_chatbot_app;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO fixture_chatbot_app;
    `);
      vi.stubEnv('DATABASE_URL', db.url.replace('postgres@', 'fixture_chatbot_app@'));
      vi.stubEnv('RLS_SET_CONFIG', 'true');
      vi.stubEnv('REDIS_URL', '');
      vi.stubEnv('CHATBOT_ENABLED', 'true');
      vi.stubEnv('CHATBOT_LIVE_SEND_ENABLED', 'true');
      await db.pool.query(`
      INSERT INTO organizations(id,name,updated_at) VALUES ('org','School',now()),('foreign','Other',now());
      INSERT INTO permission_groups(id,org_id,name,grants,updated_at)
        VALUES ('inbox','org','Inbox','{"conversation":{"access":true},"chatbot":{"access":true}}',now());
      INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,updated_at)
        VALUES ('owner','org','test','Owner','owner',NULL,now()),('reader','org','test','Read only','member','inbox',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES ('nick','org','owner');
      INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id)
        VALUES ('conv','org','nick','customer'),('staff-conv','org','nick','staff');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES ('nick','org','zalo_personal','nick','nick');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES ('agent','org','{}');
      INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        VALUES ('rev','org','agent',1,'{"skillRevisionIds":[]}','owner');
      UPDATE chatbot_assistants SET published_revision_id='rev';
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,enabled,config,principal_id,enabled_at)
        VALUES ('bot','org','agent','Duty','draft',true,'{"staffContact":{"accountId":"nick","chatId":"staff"}}','owner',now());
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES ('org','nick','bot');
      INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES ('thread','org','nick','customer','conv');
      INSERT INTO chatbot_documents(id,org_id,title,created_by) VALUES ('doc','org','Source','owner');
      INSERT INTO chatbot_document_versions(id,org_id,document_id,revision,filename,mime,content_hash,original,state,effective_from)
        VALUES ('v1','org','doc',1,'lesson.txt','text/plain','fixture','fixture','published',now());
      INSERT INTO chatbot_document_chunks(id,org_id,version_id,position,locator,text,words,heading_words)
        VALUES ('chunk','org','v1',0,'{}','internal reference','{}','{}');
      INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,revision_id,account_id,thread_id,bot_id,bot_revision,mode,permission,trigger_ids,decision,text)
        VALUES ('reply','org','owner','customer','agent','rev','nick','conv','bot',1,'draft','read_docs','[]','reply','internal reference'),
               ('gap','org','owner','customer','agent','rev','nick','conv','bot',1,'draft','full','["trigger"]','needs_staff',NULL);
      INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail) VALUES
        ('org','reply','retrieval','host_search','ok','{"sources":[{"documentId":"doc","versionId":"v1","chunkId":"chunk"}]}');
      INSERT INTO chatbot_drafts(id,org_id,thread_id,account_id,conversation_id,bot_id,run_id,original_text,text,message_ids,epoch,bot_revision)
        VALUES ('draft','org','thread','nick','conv','bot','reply','internal reference','internal reference','{}',0,1);
      INSERT INTO messages(id,conversation_id,sender_type,sender_uid,zalo_msg_id,content,sent_at)
        VALUES ('trigger','conv','contact','customer','m1','Customer question',now()),
               ('answer','staff-conv','contact','staff','m2','#CRM-11111111-1111-1111-1111-111111111111 Staff advice',now());
      INSERT INTO chatbot_assistance(id,org_id,kind,bot_id,bot_revision,account_id,conversation_id,thread_id,epoch,run_id,trigger_ids,peer_id,mode,question,status,answer,reply_remote_id)
        VALUES ('11111111-1111-1111-1111-111111111111','org','staff','bot',1,'nick','conv','thread',0,'gap','{trigger}','staff','draft','Customer question','answered','Staff advice','m2');
    `);
      app = Fastify();
      await app.register(jwt, { secret: randomUUID() });
      await app.register((await import('../src/modules/chatbot/routes.js')).registerBotRoutes);
      await app.register((await import('../src/modules/chatbot/catalog/routes.js')).registerCatalogRoutes);
      const { prisma } = await import('../src/shared/database/prisma-client.js');
      disconnect = () => prisma.$disconnect();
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

    it('removes revoked source text from the Inbox and prevents approval of a changed draft', async () => {
      const before = await call('threads/conv/drafts');
      expect(before.statusCode, before.body).toBe(200);
      expect(before.json().drafts).toEqual([
        expect.objectContaining({ id: 'draft', text: 'internal reference' }),
      ]);
      await db.pool.query("UPDATE chatbot_document_versions SET state='revoked' WHERE id='v1'");
      const after = await call('threads/conv/drafts');
      expect(after.statusCode, after.body).toBe(200);
      expect(after.body).not.toContain('internal reference');
      const rejected = await call('drafts/draft/approve', { ...approve, text: 'sale edit' });
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect((await db.pool.query('SELECT id FROM chatbot_deliveries')).rowCount).toBe(0);
      expect((await db.pool.query("SELECT status FROM chatbot_drafts WHERE id='draft'")).rows[0].status).toBe(
        'draft',
      );
      await db.pool.query("UPDATE chatbot_document_versions SET state='published' WHERE id='v1'");
      const decisions = await Promise.all([
        call('drafts/draft/approve', approve),
        call('drafts/draft/approve', approve),
      ]);
      expect(decisions.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect((await db.pool.query('SELECT approved_by,text FROM chatbot_deliveries')).rows).toEqual([
        { approved_by: 'owner', text: 'internal reference' },
      ]);
    });

    it('uses the current account permissions even if an earlier token still carries an admin role', async () => {
      const denied = await call('threads/conv/control', undefined, 'reader');
      expect(denied.statusCode, denied.body).toBe(403);
      await db.pool.query(
        "INSERT INTO zalo_account_access(id,user_id,zalo_account_id,permission) VALUES ('read','reader','nick','read')",
      );
      expect((await call('threads/conv/control', undefined, 'reader')).statusCode).toBe(200);
      expect((await call('drafts/draft/dismiss', approve, 'reader')).statusCode).toBe(403);
      await db.pool.query("UPDATE users SET is_active=false WHERE id='reader'");
      expect((await call('threads/conv/control', undefined, 'reader')).statusCode).toBe(401);
    });

    it('removes the staff queue snapshots after their customer and staff messages are recalled', async () => {
      const queue = () => call('assistance?conversationId=conv');
      const before = await queue();
      expect(before.statusCode, before.body).toBe(200);
      expect(before.json().items[0]).toMatchObject({ question: 'Customer question', answer: 'Staff advice' });
      await db.pool.query("UPDATE messages SET is_deleted=true WHERE id='answer'");
      const recalled = await queue();
      expect(recalled.json().items[0]).toMatchObject({ question: 'Customer question', answer: null });
      await db.pool.query("UPDATE messages SET content='edited' WHERE id='trigger'");
      const edited = await queue();
      expect(edited.json().items[0]).toMatchObject({ question: null, answer: null });
      expect(edited.body).not.toContain('Customer question');
      await db.pool.query("UPDATE chatbot_assistance SET status='proposed'");
      const denied = await call('assistance/11111111-1111-1111-1111-111111111111/approve', {
        accountId: 'nick',
      });
      expect(denied.statusCode, denied.body).toBe(409);
      await db.pool.query("UPDATE conversations SET deleted_at=now() WHERE id='conv'");
      expect((await call('assistance')).json().items).toEqual([]);
    });

    it('returns pending chat candidates only from accounts still bound to this bot with readable content', async () => {
      await db.pool.query(`
      INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES ('removed','org','owner');
      INSERT INTO chatbot_pending_chats(org_id,bot_id,account_id,chat_id,is_group,name,call_count)
        VALUES ('org','bot','removed','former-peer',false,'Previous candidate',1),
               ('org','bot','nick','live-peer',false,'Current candidate',1)
    `);
      const pending = await call('bots/bot/pending');
      expect(pending.statusCode, pending.body).toBe(200);
      expect(pending.json().chats.map((c: { name: string }) => c.name)).toEqual(['Current candidate']);
      await db.pool.query("UPDATE zalo_accounts SET privacy_mode='main' WHERE id='nick'");
      const locked = await call('bots/bot/pending');
      expect(locked.statusCode, locked.body).toBe(200);
      expect(locked.json().chats).toEqual([]);
      await db.pool.query("UPDATE zalo_accounts SET privacy_mode='sub' WHERE id='nick'");
    });

    it('enforces the tenant when operators enable RLS after migrations', async () => {
      await db.pool.query(await readFile(new URL('../prisma/rls/tenant-rls.sql', import.meta.url), 'utf8'));
      const disabled = await db.pool
        .query(`SELECT c.relname FROM pg_class c JOIN pg_policy p ON p.polrelid=c.oid
      WHERE p.polname='chatbot_tenant' AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)`);
      expect(disabled.rows).toEqual([]);
      const { config } = await import('../src/config/index.js');
      const { withTenant, runSystemQuery } = await import('../src/shared/tenant/tenant-context.js');
      const { prisma, tenantTransaction } = await import('../src/shared/database/prisma-client.js');
      expect(config.rlsSetConfig).toBe(true);
      expect(await withTenant('org', () => tenantTransaction((tx) => tx.user.count()))).toBe(2);
      expect(await withTenant('org', () => prisma.user.count())).toBe(2);
      expect(await runSystemQuery(() => prisma.user.count())).toBe(2);
      const catalog = await call('assistants');
      expect(catalog.statusCode, catalog.body).toBe(200);
      expect(catalog.json().items.map((a: { id: string }) => a.id)).toEqual(['agent']);
      await db.pool.query("UPDATE conversations SET deleted_at=NULL WHERE id='conv'");
      const control = await call('threads/conv/control');
      expect(control.statusCode, control.body).toBe(200);
      expect(control.json().botId).toBe('bot');
      await db.pool.query(
        "INSERT INTO chatbot_assistants(id,org_id,draft) VALUES ('other-agent','foreign','{}')",
      );
      await db.pool.query(
        'CREATE ROLE fixture_chatbot_reader NOSUPERUSER NOBYPASSRLS; GRANT SELECT ON chatbot_assistants TO fixture_chatbot_reader',
      );
      await db.pool.query(
        "INSERT INTO users(id,org_id,password_hash,full_name,role,updated_at) VALUES ('foreign-owner','foreign','test','Foreign','owner',now())",
      );
      const pair = await Promise.all([
        call('assistants'),
        call('assistants', undefined, 'foreign-owner', 'foreign'),
      ]);
      expect(pair.map((r) => r.json().items.map((a: { id: string }) => a.id))).toEqual([
        ['agent'],
        ['other-agent'],
      ]);
      const legacy = await app.inject({
        method: 'GET',
        url: '/api/v1/chatbot/assistants',
        headers: {
          authorization: 'Bearer ' + app.jwt.sign({ id: 'owner', orgId: 'org', role: 'owner', tv: 0 }),
        },
      });
      expect(legacy.statusCode, legacy.body).toBe(401);
      expect((await app.inject({ method: 'GET', url: '/api/v1/chatbot/assistants' })).statusCode).toBe(401);
      const readAs = async (org: string) => {
        const c = await db.pool.connect();
        try {
          await c.query('BEGIN');
          await c.query('SET LOCAL ROLE fixture_chatbot_reader');
          await c.query("SELECT set_config('app.current_org', $1, true)", [org]);
          return (await c.query('SELECT id FROM chatbot_assistants')).rows.map((r) => r.id);
        } finally {
          await c.query('ROLLBACK');
          c.release();
        }
      };
      expect(await Promise.all([readAs('org'), readAs('foreign'), readAs('')])).toEqual([
        ['agent'],
        ['other-agent'],
        [],
      ]);
    });
  },
);
