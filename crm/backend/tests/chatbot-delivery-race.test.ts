import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

const run = promisify(execFile);
describe.runIf(process.env.CHATBOT_DB_TEST === '1')('outbound delivery ownership', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let enqueueReplyPlan: typeof import('../src/modules/chatbot/reply-queue.js').enqueueReplyPlan;
  let transaction: typeof import('../src/modules/chatbot/store.js').transaction;
  let withTenant: typeof import('../src/shared/tenant/tenant-context.js').withTenant;
  let dispatchNext: typeof import('../src/modules/chatbot/delivery.js').dispatchNext;
  const contextFor = (runId: string) => ({
    org: 'org',
    conversationId: 'conv',
    threadId: 'thread',
    botId: 'bot',
    runId,
    accountId: 'nick',
    epoch: 0,
    botRevision: 1,
    triggerIds: ['input'],
  });
  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    vi.stubEnv('CHATBOT_LIVE_SEND_ENABLED', 'true');
    ({ enqueueReplyPlan } = await import('../src/modules/chatbot/reply-queue.js'));
    ({ transaction } = await import('../src/modules/chatbot/store.js'));
    ({ withTenant } = await import('../src/shared/tenant/tenant-context.js'));
    ({ dispatchNext } = await import('../src/modules/chatbot/delivery.js'));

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
  it('queues identical retries once, then delivers text in order and reacts on the original customer message', async () => {
    await db.pool.query(`UPDATE chatbot_threads SET epoch=0,hold_until=NULL WHERE id='thread';
      UPDATE chatbot_bots SET config='{"replyBehavior":{"reactionsEnabled":true}}' WHERE id='bot';
      UPDATE zalo_accounts SET zalo_uid='own-uid' WHERE id='nick';
      UPDATE messages SET zalo_msg_id='110',zalo_cli_msg_id='111' WHERE id='input'`);
    const context = contextFor('multi');
    const plan = {
      version: 1 as const,
      messages: ['One', 'Two', 'Three'],
      reaction: { kind: 'heart' as const, targetMessageId: 'input' },
    };
    const queue = () => transaction('org', (tx) => enqueueReplyPlan(tx, context, plan));
    const jobs = await queue();
    expect(jobs).toHaveLength(4);
    expect(await queue()).toEqual(jobs);
    await expect(
      transaction('org', (tx) => enqueueReplyPlan(tx, context, { ...plan, messages: ['Changed'] })),
    ).rejects.toThrow();
    const calls: string[] = [];
    const quota = vi.fn();
    const { attachZaloListener } = await import('../src/modules/zalo/zalo-listener-factory.js');
    const event = {
      threadId: 'customer',
      data: { uidFrom: 'own-uid', content: { rMsg: [{ gMsgID: 110 }], rIcon: '/-heart', rType: 5 } },
    };
    let onReaction!: (data: typeof event) => Promise<void>;
    const session = {
      listener: {
        on: (name: string, callback: typeof onReaction) => {
          if (name === 'reaction') onReaction = callback;
        },
        start: () => {},
      },
      addReaction: async (icon: string, dest: { data: { msgId: string; cliMsgId: string } }) => {
        calls.push([icon, dest.data.msgId, dest.data.cliMsgId].join('/'));
        await onReaction(event);
        expect(
          (await db.pool.query("SELECT id FROM message_reactions WHERE message_id='input'")).rowCount,
        ).toBe(0);
        return { msgIds: [] };
      },
    };
    attachZaloListener({
      accountId: 'nick',
      api: session,
      io: null,
      userInfoCache: new Map(),
      onDisconnected: () => {},
    });
    const adapter = {
      session: () => session,
      allowed: async () => true,
      sent: quota,
      send: async (_session: object, text: string) => {
        calls.push(text);
        return String(220 + calls.length);
      },
    };
    for (let i = 0; i < 5; i++)
      await Promise.all(
        [0, 1].map(() => withTenant('org', () => dispatchNext('org', 'nick', adapter, async () => true))),
      );
    expect(calls).toEqual(['One', 'Two', 'Three', '/-heart/110/111']);
    expect(quota.mock.calls).toEqual([
      ['nick', 'message'],
      ['nick', 'message'],
      ['nick', 'message'],
      ['nick', 'reaction'],
    ]);
    // A listener restarted without its echo cache observes the same Zalo identity.
    await withTenant('org', () => onReaction(event));
    expect((await db.pool.query("SELECT seen_at,delivered_at FROM messages WHERE id='input'")).rows).toEqual([
      { seen_at: null, delivered_at: null },
    ]);
    const rows = (
      await db.pool.query(
        "SELECT position,status,message_id,reaction_receipt FROM chatbot_deliveries WHERE run_id='multi' ORDER BY position",
      )
    ).rows;
    expect(rows.map((r) => r.status)).toEqual(Array(4).fill('accepted'));
    expect(rows[3]).toMatchObject({
      message_id: null,
      reaction_receipt: { source: 'sdk', reactorUid: 'own-uid' },
    });
    expect(
      (await db.pool.query("SELECT reactor_id,emoji FROM message_reactions WHERE message_id='input'")).rows,
    ).toEqual([{ reactor_id: 'own-uid', emoji: '❤️' }]);
  }, 30000);

  it('records a human-confirmed reaction without an outbound receipt and fences a late SDK callback', async () => {
    const { matchingReceipts, reconcileDelivery } = await import('../src/modules/chatbot/reconciliation.js');
    const { beforeManualSend } = await import('../src/modules/chatbot/store.js');
    const { handleIncomingMessage } = await import('../src/modules/chat/message-handler.js');
    await db.pool.query(`UPDATE chatbot_threads SET epoch=0,hold_until=NULL WHERE id='thread';
      UPDATE chatbot_bots SET config='{"replyBehavior":{"reactionsEnabled":true}}' WHERE id='bot';
      UPDATE zalo_accounts SET zalo_uid='own-uid' WHERE id='nick';
      UPDATE messages SET zalo_msg_id='110',zalo_cli_msg_id=NULL WHERE id='input'`);
    const ctx = contextFor('late-reaction');
    const [d] = await transaction('org', (tx) =>
      enqueueReplyPlan(tx, ctx, {
        version: 1,
        messages: [],
        reaction: { kind: 'like', targetMessageId: 'input' },
      }),
    );
    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<boolean>();
    const client = {},
      sent = vi.fn();
    const dispatch = withTenant('org', () =>
      dispatchNext(
        'org',
        'nick',
        {
          session: () => client,
          allowed: async () => true,
          sent,
          send: async () => {
            throw Error('unexpected text');
          },
          react: async (_s, t) => {
            expect(t.cliMsgId).toBe('110');
            started.resolve();
            return finish.promise;
          },
        },
        async () => true,
      ),
    );
    try {
      await started.promise;
      await expect(beforeManualSend('org', 'conv', 'sale')).rejects.toThrow(/đối soát/);
      const observe = (msgId: string) =>
        withTenant('org', () =>
          handleIncomingMessage({
            accountId: 'nick',
            threadId: 'customer',
            threadType: 'user',
            isSelf: true,
            senderUid: 'own-uid',
            senderName: 'Sale',
            timestamp: Date.now(),
            content: 'Tôi sẽ gọi lại',
            contentType: 'text',
            msgId,
          }),
        );
      await observe('290');
      await observe('290');
      await db.pool.query("UPDATE chatbot_deliveries SET status='unknown' WHERE id=$1", [d.id]);
      await observe('291');
      expect(
        (
          await db.pool.query(
            "SELECT sent_via FROM messages WHERE zalo_msg_id IN ('290','291') ORDER BY zalo_msg_id",
          )
        ).rows,
      ).toEqual([{ sent_via: 'user_native' }, { sent_via: 'user_native' }]);
      expect(
        (await db.pool.query("SELECT epoch,hold_kind FROM chatbot_threads WHERE id='thread'")).rows,
      ).toEqual([{ epoch: 2, hold_kind: 'manual' }]);
      expect(await transaction('org', (tx) => matchingReceipts(tx, 'org', 'conv', d.id))).toEqual([]);
      await expect(
        transaction('org', (tx) =>
          reconcileDelivery(tx, 'org', 'conv', d.id, 'sale', 'confirmed', 'input', 'Checked'),
        ),
      ).rejects.toThrow();
      await transaction('org', (tx) =>
        reconcileDelivery(tx, 'org', 'conv', d.id, 'sale', 'confirmed', null, 'Đã thấy trên Zalo'),
      );
    } finally {
      finish.resolve(true);
      await dispatch;
    }
    const [row] = (
      await db.pool.query(
        'SELECT status,message_id,reaction_receipt,reconciled_by FROM chatbot_deliveries WHERE id=$1',
        [d.id],
      )
    ).rows;
    expect(row).toMatchObject({
      status: 'accepted',
      message_id: null,
      reconciled_by: 'sale',
      reaction_receipt: { source: 'operator', reactorUid: 'own-uid' },
    });
    expect(sent).not.toHaveBeenCalled();
  }, 30000);

  it('leaves a missing reaction acknowledgement unknown, refuses to infer it from an existing emoji, and preserves delivered text', async () => {
    const { reconcileDelivery } = await import('../src/modules/chatbot/reconciliation.js');
    await db.pool.query(`UPDATE chatbot_threads SET epoch=0,hold_until=NULL WHERE id='thread';
      UPDATE chatbot_bots SET config='{"replyBehavior":{"reactionsEnabled":true}}' WHERE id='bot';
      UPDATE zalo_accounts SET zalo_uid='own-uid' WHERE id='nick';
      UPDATE messages SET zalo_msg_id='110',zalo_cli_msg_id='111' WHERE id='input';
      INSERT INTO message_reactions(id,message_id,reactor_id,emoji,reactor_source) VALUES('previous','input','own-uid','❤️','zalo') ON CONFLICT DO NOTHING`);
    const ctx = contextFor('acknowledgements');
    const jobs = await transaction('org', (tx) =>
      enqueueReplyPlan(tx, ctx, {
        version: 1,
        messages: ['Hello'],
        reaction: { kind: 'heart', targetMessageId: 'input' },
      }),
    );
    const session = { addReaction: vi.fn(async () => ({})) },
      sent = vi.fn();
    const adapter = { session: () => session, allowed: async () => true, sent, send: async () => '340' };
    const run = () => withTenant('org', () => dispatchNext('org', 'nick', adapter, async () => true));
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
    expect(await run()).toBe(false);
    expect(session.addReaction).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls).toEqual([['nick', 'message']]);
    const rows = await db.pool.query(
      'SELECT status,message_id,reaction_receipt FROM chatbot_deliveries WHERE run_id=$1 ORDER BY position',
      [ctx.runId],
    );
    expect(rows.rows[0]).toMatchObject({ status: 'accepted', message_id: expect.any(String) });
    expect(rows.rows[1]).toEqual({ status: 'unknown', message_id: null, reaction_receipt: null });
    await transaction('org', (tx) =>
      reconcileDelivery(tx, 'org', 'conv', jobs[1].id, 'sale', 'not_sent', null, 'Đã kiểm tra'),
    );
  });

  it('cancels every later position when a recalled input or revised bot invalidates a partly delivered run', async () => {
    const session = {},
      send = vi.fn(async () => '450'),
      adapter = { session: () => session, allowed: async () => true, sent: () => {}, send };
    const run = () => withTenant('org', () => dispatchNext('org', 'nick', adapter, async () => true));
    for (const cause of ['recall', 'revision']) {
      await db.pool.query(`UPDATE chatbot_threads SET epoch=0,hold_until=NULL WHERE id='thread';
        UPDATE messages SET is_deleted=false WHERE id='input';
        UPDATE chatbot_bots SET revision=1 WHERE id='bot'`);
      const ctx = contextFor(cause);
      await transaction('org', (tx) =>
        enqueueReplyPlan(tx, ctx, { version: 1, messages: ['A', 'B', 'C'], reaction: null }),
      );
      send.mockResolvedValueOnce(cause === 'recall' ? '450' : '451');
      expect(await run()).toBe(true);
      await db.pool.query(
        cause === 'recall'
          ? "UPDATE messages SET is_deleted=true WHERE id='input'"
          : "UPDATE chatbot_bots SET revision=2 WHERE id='bot'",
      );
      expect(await run()).toBe(false);
      expect(
        (
          await db.pool.query('SELECT status FROM chatbot_deliveries WHERE run_id=$1 ORDER BY position', [
            cause,
          ])
        ).rows.map((r) => r.status),
      ).toEqual(['accepted', 'cancelled', 'cancelled']);
    }
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('requeues only before SDK entry and blocks the tail after persistence fails, while another conversation proceeds', async () => {
    const { reconcileDelivery } = await import('../src/modules/chatbot/reconciliation.js');
    await db.pool.query(`UPDATE chatbot_threads SET epoch=0,hold_until=NULL WHERE id='thread';
      UPDATE chatbot_bots SET revision=1 WHERE id='bot';
      INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id) VALUES('other','org','nick','user','other-user');
      INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES('other-thread','org','nick','other-user','other');
      INSERT INTO messages(id,conversation_id,sender_type,content,sent_at) VALUES('other-input','other','contact','Question',now());
      INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision,metadata)
        VALUES('org','other-thread','bot','other-input','1000',1,'{"mentionIds":[]}');
      CREATE FUNCTION test_receipt_fail() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.content='Persistence failure' THEN RAISE EXCEPTION 'Simulated lost receipt'; END IF; RETURN NEW; END; $$;
      CREATE TRIGGER test_receipt_fail BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION test_receipt_fail();`);
    const ctx = contextFor('lost-receipt');
    const jobs = await transaction('org', (tx) =>
      enqueueReplyPlan(tx, ctx, { version: 1, messages: ['Persistence failure', 'Tail'], reaction: null }),
    );
    const sdk = {},
      send = vi.fn(async () => '456');
    let current: object | null = sdk;
    const adapter = { session: () => current, allowed: async () => true, sent: () => {}, send };
    let rechecks = 0;
    const changeSession = async () => {
      if (++rechecks === 2) current = null;
      return true;
    };
    const run = (evidence = async () => true) =>
      withTenant('org', () => dispatchNext('org', 'nick', adapter, evidence));
    expect(await run(changeSession)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await db.pool.query('SELECT status FROM chatbot_deliveries WHERE id=$1', [jobs[0].id])).rows,
    ).toEqual([{ status: 'queued' }]);
    current = sdk;
    expect(await run()).toBe(false);
    await transaction('org', (tx) =>
      enqueueReplyPlan(
        tx,
        {
          ...ctx,
          conversationId: 'other',
          threadId: 'other-thread',
          runId: 'other-run',
          triggerIds: ['other-input'],
        },
        { version: 1, messages: ['Other conversation'], reaction: null },
      ),
    );
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
    expect(send.mock.calls).toHaveLength(2);
    expect(
      (await db.pool.query('SELECT status,reason FROM chatbot_deliveries WHERE id=$1', [jobs[0].id])).rows,
    ).toEqual([{ status: 'unknown', reason: 'receipt_persistence_failed' }]);
    await transaction('org', (tx) =>
      reconcileDelivery(tx, 'org', 'conv', jobs[0].id, 'sale', 'not_sent', null, 'Kiểm tra thiết bị'),
    );
    expect(
      (
        await db.pool.query(
          "SELECT status FROM chatbot_deliveries WHERE run_id='lost-receipt' ORDER BY position",
        )
      ).rows,
    ).toEqual([{ status: 'failed' }, { status: 'cancelled' }]);
  });
  it('rejects unaddressable or cross-participant group targets before entering the reaction SDK', async () => {
    const client = {},
      react = vi.fn(async () => true);
    const adapter = {
      session: () => client,
      allowed: async () => true,
      sent: () => {},
      send: async () => null,
      react,
    };
    await db.pool.query(`UPDATE chatbot_threads SET epoch=0,hold_until=NULL WHERE id='thread';
      UPDATE chatbot_bots SET revision=1,config='{"replyBehavior":{"reactionsEnabled":true},"audience":"all"}' WHERE id='bot';
      UPDATE zalo_accounts SET zalo_uid='own-uid' WHERE id='nick';
      UPDATE messages SET is_deleted=false,zalo_msg_id='8123456789012345679' WHERE id='input'`);
    const plan = {
      version: 1 as const,
      messages: [],
      reaction: { kind: 'like' as const, targetMessageId: 'input' },
    };
    const submit = async (run: string, ids: string[]) => {
      const [job] = await transaction('org', (tx) =>
        enqueueReplyPlan(tx, { ...contextFor(run), triggerIds: ids }, plan),
      );
      expect(await withTenant('org', () => dispatchNext('org', 'nick', adapter, async () => true))).toBe(
        false,
      );
      expect(
        (await db.pool.query('SELECT reason FROM chatbot_deliveries WHERE id=$1', [job.id])).rows,
      ).toEqual([{ reason: 'reaction_target_unavailable' }]);
    };
    await submit('inexact-id', ['input']);
    await db.pool.query(`UPDATE conversations SET "threadType"='group' WHERE id='conv';
      UPDATE messages SET zalo_msg_id='110',sender_uid='participant-a' WHERE id='input';
      UPDATE chatbot_ingress SET metadata='{"senderId":"participant-a","mentionIds":["own-uid"]}' WHERE message_id='input';
      INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,sent_at) VALUES('another-person','conv','contact','participant-b','Xin chào',now());
      INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision,metadata)
        VALUES('org','thread','bot','another-person','200',1,'{"senderId":"participant-b","mentionIds":["own-uid"]}')`);
    await submit('cross-participant', ['input', 'another-person']);
    expect(react).not.toHaveBeenCalled();
  });
  it('releases the worker when the SDK never settles and ignores its eventual receipt', async () => {
    const ctx = contextFor('hung-provider');
    await db.pool.query(`UPDATE conversations SET "threadType"='user' WHERE id='conv';
      UPDATE chatbot_threads SET epoch=0,hold_until=NULL WHERE id='thread';
      UPDATE chatbot_bots SET revision=1,config='{}' WHERE id='bot'; UPDATE messages SET is_deleted=false WHERE id='input'`);
    const [job] = await transaction('org', (tx) =>
      enqueueReplyPlan(tx, ctx, { version: 1, messages: ['Wait for receipt'], reaction: null }),
    );
    const pending = Promise.withResolvers<string>(),
      started = Promise.withResolvers<void>(),
      session = {},
      sent = vi.fn();
    const adapter = {
      session: () => session,
      allowed: async () => true,
      sent,
      receiptTimeoutMs: 15,
      send: () => {
        started.resolve();
        return pending.promise;
      },
    };
    const call = withTenant('org', () => dispatchNext('org', 'nick', adapter, async () => true));
    try {
      await started.promise;
      const result = await Promise.race([
        call,
        new Promise((resolve) => setTimeout(() => resolve('still blocked'), 1500).unref()),
      ]);
      expect(result).toBe(false);
    } finally {
      pending.resolve('657');
      await call;
    }
    expect((await db.pool.query('SELECT status FROM chatbot_deliveries WHERE id=$1', [job.id])).rows).toEqual(
      [{ status: 'unknown' }],
    );
    expect((await db.pool.query("SELECT id FROM messages WHERE zalo_msg_id='657'")).rowCount).toBe(0);
    expect(sent).not.toHaveBeenCalled();
  });
});
