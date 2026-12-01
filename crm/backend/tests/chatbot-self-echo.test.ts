import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('native self echoes during a bot send', () => {
  it('resolves the exact remote receipt and yields to any other observed self message', async () => {
    const db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    const { transaction } = await import('../src/modules/chatbot/store.js');
    const { prisma } = await import('../src/shared/database/prisma-client.js');
    try {
      const { settleSelfEchoes } = await import('../src/modules/chatbot/self-echo.js');
      await db.pool.query(`INSERT INTO organizations(id,name,updated_at) VALUES('o','Org',now());
        INSERT INTO users(id,org_id,email,full_name,password_hash,updated_at) VALUES('u','o','u@example.invalid','User','x',now());
        INSERT INTO zalo_accounts(id,org_id,owner_user_id,status) VALUES('a','o','u','connected');
        INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id) VALUES('c','o','a','user','4');
        INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('agent','o','{}');
        INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('a','o','zalo_personal','a','a');
        INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,enabled,config,principal_id) VALUES('bot','o','agent','Test','auto',true,'{}','u');
        INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('o','a','bot');
        INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES('t','o','a','4','c');
        INSERT INTO messages(id,conversation_id,zalo_msg_id,sender_type,content,sent_at,sent_via)
          VALUES('own','c','100','self','hello',now(),'automation'),('other','c','101','self','same',now(),'pending');
      `);
      await transaction('o', (tx) => settleSelfEchoes(tx, 'o', 'c'));
      const row = (await db.pool.query("SELECT hold_kind,epoch FROM chatbot_threads WHERE id='t'")).rows[0];
      expect(row).toEqual({ hold_kind: 'manual', epoch: 1 });
      expect((await db.pool.query("SELECT sent_via FROM messages WHERE id='own'")).rows[0].sent_via).toBe(
        'automation',
      );
    } finally {
      await prisma.$disconnect();
      await db.close();
      vi.unstubAllEnvs();
    }
  }, 180000);
});
