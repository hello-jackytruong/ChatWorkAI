import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('tenant-bound dispatch access', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  beforeAll(async () => {
    db = await createChatbotDb();
    await db.pool.query(`
      CREATE ROLE dispatcher LOGIN NOSUPERUSER NOBYPASSRLS;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dispatcher;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dispatcher;
      INSERT INTO organizations(id,name,updated_at) VALUES ('org','School',now()),('foreign','Elsewhere',now());
      INSERT INTO users(id,org_id,full_name,password_hash,role,updated_at) VALUES
        ('manager','org','Configurator','x','member',now()),('approver','org','Sale','x','member',now()),
        ('owner','org','Owner','x','owner',now()),('foreign','foreign','Foreign owner','x','owner',now());
      INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES
        ('manager-policy','org','Bot operator','{"ai":{"access":true},"chatbot":{"access":true},"conversation":{"access":true}}',now()),
        ('approver-policy','org','Approver','{"chatbot_approval":{"access":true},"conversation":{"access":true,"edit":true}}',now());
      UPDATE users SET permission_group_id='manager-policy' WHERE id='manager';
      UPDATE users SET permission_group_id='approver-policy' WHERE id='approver';
      INSERT INTO refresh_tokens(id,user_id,token_hash,family_id,expires_at)
        VALUES ('approver-token','approver','fixture-hash','approver-session',now()+interval '1 hour');
      INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES ('nick','org','owner');
      INSERT INTO zalo_account_access(id,user_id,zalo_account_id,permission)
        VALUES ('admin','manager','nick','admin'),('sale','approver','nick','chat');
      INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES ('conv','org','nick','customer');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES ('nick','org','zalo_personal','nick','nick');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES ('agent','org','{}');
      INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        VALUES('initial-revision','org','agent',1,'{"skillRevisionIds":[]}','owner');
      UPDATE chatbot_assistants SET published_revision_id='initial-revision' WHERE id='agent';
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,enabled,config,principal_id,enabled_at)
        VALUES ('bot','org','agent','Duty','draft',true,'{}','manager',now());
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES ('org','nick','bot');
      INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES ('thread','org','nick','customer','conv');
      INSERT INTO messages(id,conversation_id,sender_type,content,sent_at) VALUES ('input','conv','contact','Question',now());
      INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision,metadata)
        VALUES ('org','thread','bot','input','m1',1,'{"mentionIds":[],"quoteOwner":null}');
    `);
    await db.pool.query(await readFile(new URL('../prisma/rls/tenant-rls.sql', import.meta.url), 'utf8'));
    vi.stubEnv('DATABASE_URL', db.url.replace('postgres@', 'dispatcher@'));
    vi.stubEnv('RLS_SET_CONFIG', 'true');
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    vi.stubEnv('CHATBOT_LIVE_SEND_ENABLED', 'true');
    vi.stubEnv('REDIS_URL', '');
  }, 240000);
  afterAll(async () => {
    try {
      await (await import('../src/shared/database/prisma-client.js')).prisma.$disconnect();
    } finally {
      await db?.close();
      vi.unstubAllEnvs();
    }
  });
  it('dispatches a personally approved draft and stops after the approver loses chat access', async () => {
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    const { dispatchNext } = await import('../src/modules/chatbot/delivery.js');
    const client = {};
    const send = vi.fn(async () => '9300');
    const transport = { session: () => client, send, allowed: async () => true, sent: () => {} };
    const dispatch = async (id: string) => {
      await db.pool.query(
        `INSERT INTO chatbot_deliveries(id,org_id,thread_id,chat_thread_id,bot_id,run_id,
        account_id,epoch,bot_revision,text,trigger_ids,approved_by,approval_session_id,approval_token_version)
        VALUES($1,'org','conv','thread','bot',$1,'nick',0,1,'Approved',ARRAY['input'],'approver','approver-session',0)`,
        [id],
      );
      return withTenant('org', () => dispatchNext('org', 'nick', transport, async () => true));
    };
    expect(await dispatch('valid')).toBe(true);
    await db.pool.query("UPDATE zalo_account_access SET permission='read' WHERE id='sale'");
    expect(await dispatch('revoked')).toBe(false);
    await db.pool.query("UPDATE zalo_account_access SET permission='chat' WHERE id='sale'");
    await db.pool.query("UPDATE refresh_tokens SET revoked_at=now() WHERE id='approver-token'");
    expect(await dispatch('signed-out')).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await db.pool.query('SELECT id,status FROM chatbot_deliveries ORDER BY id')).rows).toEqual([
      { id: 'revoked', status: 'cancelled' },
      { id: 'signed-out', status: 'cancelled' },
      { id: 'valid', status: 'accepted' },
    ]);
  });
});
