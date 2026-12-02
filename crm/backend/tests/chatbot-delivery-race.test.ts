import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

const run = promisify(execFile);
describe.runIf(process.env.CHATBOT_DB_TEST === '1')('outbound delivery ownership', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    await db.pool.query(`
      INSERT INTO organizations(id,name,updated_at) VALUES('org','CRM',now());
      INSERT INTO users(id,org_id,email,role,full_name,password_hash,updated_at) VALUES('sale','org','test@example.invalid','admin','Sales','x',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,status) VALUES('nick','org','sale','connected');
      INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id) VALUES('conv','org','nick','user','customer');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('nick','org','zalo_personal','nick','nick');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('assistant','org','{}');
      INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        VALUES('initial-revision','org','assistant',1,'{"skillRevisionIds":[]}','sale');
      UPDATE chatbot_assistants SET published_revision_id='initial-revision' WHERE id='assistant';
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,enabled,config,principal_id,enabled_at)
        VALUES('bot','org','assistant','Sales','auto',true,'{}','sale',now()-interval '1 hour');
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('org','nick','bot');
      INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES('thread','org','nick','customer','conv');
      INSERT INTO messages(id,conversation_id,sender_type,content,sent_at) VALUES('input','conv','contact','Xin chào',now());
      INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision,metadata) VALUES('org','thread','bot','input','1',1,'{"mentionIds":[],"quoteOwner":null}');
      CREATE TABLE test_sdk_calls (n serial PRIMARY KEY);
    `);
  }, 180000);
  afterAll(async () => {
    if (db) {
      await (await import('../src/shared/database/prisma-client.js')).prisma.$disconnect();
      await db.close();
    }
    vi.unstubAllEnvs();
  });
  const enqueue = (id: string) =>
    db.pool.query(
      `INSERT INTO chatbot_deliveries(id,org_id,thread_id,chat_thread_id,bot_id,run_id,account_id,epoch,bot_revision,text,trigger_ids)
      VALUES($1,'org','conv','thread','bot',$1,'nick',0,1,'Chào bạn',ARRAY['input'])`,
      [id],
    );
  const child = (timeout: boolean) =>
    run(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
    import {dispatchNext} from './src/modules/chatbot/delivery.ts';
    import {prisma} from './src/shared/database/prisma-client.ts';
    import {withTenant} from './src/shared/tenant/tenant-context.ts';
    const session={};
    const adapter={session:()=>session,allowed:async()=>true,sent:()=>{},send:async()=>{
      await prisma.$executeRawUnsafe('INSERT INTO test_sdk_calls DEFAULT VALUES');
      await new Promise(r=>setTimeout(r,30));
      if(process.env.LOSE_ACK==='true') throw Error('timeout');
      return '8123456789012345678';
    }};
    try {await withTenant('org',()=>dispatchNext('org','nick',adapter,async()=>true));} finally {await prisma.$disconnect();}
  `,
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: 'test',
          DATABASE_URL: db.url,
          DOTENV_CONFIG_PATH: '/dev/null',
          CHATBOT_ENABLED: 'true',
          CHATBOT_LIVE_SEND_ENABLED: 'true',
          LOSE_ACK: String(timeout),
        },
        timeout: 60000,
      },
    );
  it('two independent processes make a single SDK request and retain a 64-bit remote ID', async () => {
    await enqueue('first');
    await Promise.all([child(false), child(false)]);
    const result = await db.pool.query(
      "SELECT status,zalo_msg_id_num FROM chatbot_deliveries d LEFT JOIN messages m ON m.id=d.message_id WHERE d.id='first'",
    );
    expect(result.rows).toEqual([{ status: 'accepted', zalo_msg_id_num: '8123456789012345678' }]);
    expect((await db.pool.query('SELECT * FROM test_sdk_calls')).rowCount).toBe(1);
  }, 120000);
  it('an ambiguous attempt blocks further dispatch until reconciled against the matching CRM message', async () => {
    await enqueue('second');
    await child(true);
    await enqueue('third');
    await db.restart();
    await child(false);
    expect(
      (await db.pool.query("SELECT status FROM chatbot_deliveries WHERE id='second'")).rows[0].status,
    ).toBe('unknown');
    expect((await db.pool.query('SELECT * FROM test_sdk_calls')).rowCount).toBe(2);
    const { reconcileDelivery } = await import('../src/modules/chatbot/reconciliation.js');
    const { transaction } = await import('../src/modules/chatbot/store.js');
    await expect(
      transaction('org', (tx) =>
        reconcileDelivery(tx, 'org', 'conv', 'second', 'sale', 'confirmed', 'input', 'Đã kiểm tra'),
      ),
    ).rejects.toThrow();
    await transaction('org', (tx) =>
      reconcileDelivery(tx, 'org', 'conv', 'second', 'sale', 'not_sent', null, 'Đã kiểm tra trên thiết bị'),
    );
    expect(
      (await db.pool.query("SELECT status,reconciled_by FROM chatbot_deliveries WHERE id='second'")).rows,
    ).toEqual([{ status: 'failed', reconciled_by: 'sale' }]);
    await expect(
      transaction('org', (tx) =>
        reconcileDelivery(tx, 'org', 'conv', 'second', 'sale', 'not_sent', null, 'Kiểm tra lại'),
      ),
    ).rejects.toThrow();
  }, 120000);
  it('confirms only an exact, unlinked self receipt and keeps who reconciled it', async () => {
    const { matchingReceipts, reconcileDelivery } = await import('../src/modules/chatbot/reconciliation.js');
    const { transaction } = await import('../src/modules/chatbot/store.js');
    await db.pool.query("UPDATE chatbot_deliveries SET status='unknown' WHERE id='third'");
    await db.pool
      .query(`INSERT INTO messages(id,conversation_id,zalo_msg_id,sender_type,content,sent_at,sent_via)
      VALUES('receipt','conv','12345','self','Chào bạn',now(),'pending'),('other-reply','conv','777','self','Khác',now(),'pending')`);
    const receipts = await transaction('org', (tx) => matchingReceipts(tx, 'org', 'conv', 'third'));
    expect(receipts.map((r) => r.id)).toEqual(['receipt']);
    await transaction('org', (tx) =>
      reconcileDelivery(
        tx,
        'org',
        'conv',
        'third',
        'sale',
        'confirmed',
        'receipt',
        'Đã thấy trên thiết bị thử',
      ),
    );
    const result = await db.pool.query(
      "SELECT d.status,d.remote_id,d.reconciled_by,m.sent_via FROM chatbot_deliveries d JOIN messages m ON m.id=d.message_id WHERE d.id='third'",
    );
    expect(result.rows[0]).toEqual({
      status: 'accepted',
      remote_id: '12345',
      reconciled_by: 'sale',
      sent_via: 'automation',
    });
  });
});
