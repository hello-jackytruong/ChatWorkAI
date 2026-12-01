import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('live message ingress', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let ingest: typeof import('../src/modules/chatbot/inbound.js');
  let store: typeof import('../src/modules/chatbot/store.js');
  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    store = await import('../src/modules/chatbot/store.js');
    ingest = await import('../src/modules/chatbot/inbound.js');
    await db.pool.query(`
      INSERT INTO organizations(id,name,updated_at) VALUES ('org','Org',now());
      INSERT INTO users(id,org_id,email,full_name,password_hash,updated_at) VALUES ('sale','org','sales@example.invalid','Sale','test',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,status) VALUES ('nick','org','sale','connected');
      INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id) VALUES ('conv','org','nick','user','42');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES ('nick','org','zalo_personal','z','nick');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES ('agent','org','{}');
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,enabled,config,principal_id,enabled_at)
        VALUES('bot','org','agent','Tuyển sinh','draft',true,'{"waitSeconds":0}','sale',now()-interval '1 hour');
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES ('org','nick','bot');
    `);
  }, 180000);
  afterAll(async () => {
    if (store) await (await import('../src/shared/database/prisma-client.js')).prisma.$disconnect();
    await db?.close();
    vi.unstubAllEnvs();
  });
  it('allows live customer messages once, never schedules a backfill; preserves transactional rollback', async () => {
    const event = {
      accountId: 'nick',
      senderUid: '42',
      senderName: 'KH',
      threadId: '42',
      threadType: 'user' as const,
      content: 'Học phí?',
      contentType: 'text',
      msgId: '300',
      timestamp: Date.now(),
      isSelf: false,
    };
    const record = (e: typeof event & { isBackfill?: boolean }, id: string) =>
      store.transaction('org', (tx) => ingest.observeMessage(tx, 'org', 'conv', id, e));
    await record({ ...event, isBackfill: true }, 'm0');
    await record(event, 'm1');
    await record(event, 'm1');
    expect((await db.pool.query('SELECT message_id FROM chatbot_ingress')).rows).toEqual([
      { message_id: 'm1' },
    ]);
    await expect(
      store.transaction('org', async (tx) => {
        await ingest.observeMessage(tx, 'org', 'conv', 'm2', { ...event, msgId: '301' });
        throw Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect((await db.pool.query('SELECT message_id FROM chatbot_ingress')).rowCount).toBe(1);
  });
  it('recalls only the receiving account when client message IDs collide', async () => {
    const { handleMessageUndo } = await import('../src/modules/chat/message-handler.js');
    await db.pool.query(`
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,status) VALUES('nick2','org','sale','connected');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('nick2','org','zalo_personal','z2','nick2');
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('org','nick2','bot');
      INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id)
        VALUES('recall1','org','nick','user','71'),('recall2','org','nick2','user','71');
      INSERT INTO messages(id,conversation_id,sender_type,content,zalo_cli_msg_id,sent_at)
        VALUES('recall-m1','recall1','contact','original','9357',now()),('recall-m2','recall2','contact','other','9357',now());
    `);
    for (const [n, account] of ['nick', 'nick2'].entries()) {
      await store.transaction('org', (tx) => ingest.observeMessage(tx, 'org', 'recall' + (n + 1), 'recall-m' + (n + 1), {
        accountId: account, threadType: 'user', threadId: '71', senderUid: '71', senderName: 'KH',
        content: 'Text', contentType: 'text', msgId: 'remote' + n, timestamp: Date.now(), isSelf: false,
      }));
    }
    const refs = { globalMsgIdNum: null, cliMsgIdNum: 9357n };
    expect(await handleMessageUndo('nick', refs)).toEqual(['recall-m1']);
    const rows = await db.pool.query(`SELECT m.id,m.is_deleted,i.covered,t.epoch FROM messages m
      JOIN chatbot_ingress i ON i.message_id=m.id JOIN chatbot_threads t ON t.id=i.thread_id
      WHERE m.id IN ('recall-m1','recall-m2') ORDER BY m.id`);
    expect(rows.rows).toEqual([
      { id: 'recall-m1', is_deleted: true, covered: true, epoch: 2 },
      { id: 'recall-m2', is_deleted: false, covered: false, epoch: 1 },
    ]);
    expect(await handleMessageUndo('', refs)).toEqual([]);
  });
});
