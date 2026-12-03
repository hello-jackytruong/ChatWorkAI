import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
describe.runIf(process.env.CHATBOT_DB_TEST === '1')('staff escalation and correlated answers', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>,
    help: typeof import('../src/modules/chatbot/assistance.js'),
    store: typeof import('../src/modules/chatbot/store.js');
  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    vi.stubEnv('CHATBOT_LIVE_SEND_ENABLED', 'true');
    store = await import('../src/modules/chatbot/store.js');
    help = await import('../src/modules/chatbot/assistance.js');
    await db.pool.query(`
    INSERT INTO organizations(id,name,updated_at) VALUES('org','Test',now());
    INSERT INTO users(id,org_id,email,full_name,password_hash,role,updated_at) VALUES('owner','org','staff@test.invalid','Owner','fixture','owner',now());
    INSERT INTO zalo_accounts(id,org_id,owner_user_id,status,zalo_uid) VALUES('nick','org','owner','connected','zme');
    INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id) VALUES('conv','org','nick','user','client'),('staff-conv','org','nick','user','staffuid');
    INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('nick','org','zalo_personal','zme','nick');
    INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('agent','org','{}');
    INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
      VALUES('initial-revision','org','agent',1,'{"skillRevisionIds":[]}','owner');
    UPDATE chatbot_assistants SET published_revision_id='initial-revision' WHERE id='agent';
    INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,enabled,config,principal_id,enabled_at)
      VALUES('bot','org','agent','Bot','auto',true,'{"permission":"full","escalatePrivate":true,"staffContact":{"accountId":"nick","chatId":"staffuid"}}','owner',now());
    INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('org','nick','bot');
    INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES('thread','org','nick','client','conv');
    INSERT INTO chatbot_runs(id,org_id,kind,principal_id,assistant_id,revision_id,bot_id,account_id,thread_id,mode,permission,trigger_ids,decision,bot_revision)
      SELECT id,'org','customer','owner','agent','initial-revision','bot','nick','conv','auto','full','[]','needs_staff',1 FROM unnest(ARRAY['r1','r2','r3']) id;
    `);
  }, 180000);
  afterAll(async () => {
    if (store) await (await import('../src/shared/database/prisma-client.js')).prisma.$disconnect();
    await db?.close();
    vi.unstubAllEnvs();
  });
  it('keeps independent requests, coalesces notices and prevents late, duplicate or wrong-person relay', async () => {
    for (const runId of ['r1', 'r2', 'r3']) {
      await store.transaction('org', async (tx) => {
        const bot = (await store.loadBot(tx, 'org', 'bot'))!;
        await help.recordStaffGap(tx, {
          orgId: 'org',
          accountId: 'nick',
          botId: 'bot',
          conversationId: 'conv',
          threadId: 'thread',
          runId,
          text: 'Question',
          mode: 'auto',
          config: bot.config,
          epoch: 0,
          triggerIds: [],
        });
      });
    }
    const q = await db.pool.query(
      'SELECT id,run_id,notify_owner,status FROM chatbot_assistance ORDER BY run_id',
    );
    expect(q.rows.map((r) => r.status)).toEqual(['queued', 'queued', 'queued']);
    expect(q.rows.filter((r) => r.notify_owner)).toHaveLength(1);
    await db.pool.query("UPDATE chatbot_assistance SET status='pending'");
    const answer = (account: string, uid: string, id: string) =>
      store.transaction('org', (tx) =>
        help.receiveStaffAnswer(
          tx,
          'org',
          account,
          uid,
          uid,
          '#CRM-' + id + ' Học phí đã xác nhận',
          'remote-' + id,
        ),
      );
    await answer('other', 'staffuid', q.rows[0].id);
    await answer('nick', 'intruder', q.rows[0].id);
    expect((await db.pool.query('SELECT id FROM chatbot_deliveries')).rowCount).toBe(0);
    await answer('nick', 'staffuid', q.rows[0].id);
    await answer('nick', 'staffuid', q.rows[0].id);
    expect((await db.pool.query('SELECT run_id,kind FROM chatbot_deliveries')).rows).toEqual([
      { run_id: 'r1', kind: 'staff_reply' },
    ]);
    const request = q.rows[0].id;
    await db.pool.query(`INSERT INTO messages(id,conversation_id,sender_type,sender_uid,zalo_msg_id,content,sent_at)
      VALUES('staff-proof','staff-conv','contact','staffuid',$1,$2,now())`, ['remote-' + request, '#CRM-' + request + ' Học phí đã xác nhận']);
    await db.pool.query(`INSERT INTO chatbot_drafts(org_id,thread_id,account_id,conversation_id,bot_id,run_id,
      original_text,text,message_ids,epoch,bot_revision,status,approved_by)
      VALUES('org','thread','nick','conv','bot','r1','Học phí đã xác nhận','Đã xác nhận học phí',ARRAY['trigger'],0,1,'approved','owner')`);
    const deliveryId = (await db.pool.query("SELECT id FROM chatbot_deliveries WHERE run_id='r1'")).rows[0].id;
    expect(await help.staffReplyAvailable('org','r1','Đã xác nhận học phí',true,deliveryId)).toBe(true);
    expect(await help.staffReplyAvailable('org','r1','Thay bằng tin khác',true,deliveryId)).toBe(false);
    await db.pool.query("UPDATE messages SET is_deleted=true WHERE id='staff-proof'");
    expect(await help.staffReplyAvailable('org','r1','Đã xác nhận học phí',true,deliveryId)).toBe(false);
    await db.pool.query("UPDATE chatbot_threads SET mode_override='human',epoch=epoch+1");
    await answer('nick', 'staffuid', q.rows[1].id);
    await db.pool.query(
      "UPDATE chatbot_assistance SET expires_at=now()-interval '1 minute' WHERE run_id='r3'",
    );
    await answer('nick', 'staffuid', q.rows[2].id);
    expect((await db.pool.query('SELECT id FROM chatbot_deliveries')).rowCount).toBe(1);
    expect(
      (await db.pool.query("SELECT answer FROM chatbot_assistance WHERE run_id='r2'")).rows[0].answer,
    ).toContain('xác nhận');
  });
});
