import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import type { RunInput } from '../src/modules/chatbot/engine/store.js';
describe.runIf(process.env.CHATBOT_DB_TEST === '1')('worker batch size and expired claims', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>,
    worker: typeof import('../src/modules/chatbot/worker.js'),
    runs: typeof import('../src/modules/chatbot/engine/store.js');
  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    worker = await import('../src/modules/chatbot/worker.js');
    runs = await import('../src/modules/chatbot/engine/store.js');
    await db.pool.query(`
      INSERT INTO organizations(id,name,updated_at) VALUES('org','Test',now());
      INSERT INTO users(id,org_id,email,full_name,password_hash,role,updated_at) VALUES('sale','org','sale@test.invalid','Sale','fixture','owner',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,status) VALUES('nick','org','sale','connected');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('nick','org','zalo_personal','nick','nick');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('assistant','org','{}');
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,enabled,config,principal_id,enabled_at)
        VALUES('bot','org','assistant','Sales','draft',true,'{}','sale',now()-interval '1 hour');
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('org','nick','bot');
    `);
  }, 180000);
  afterAll(async () => {
    if (worker) await (await import('../src/shared/database/prisma-client.js')).prisma.$disconnect();
    await db?.close();
    vi.unstubAllEnvs();
  });
  async function seed(id: string, size: number) {
    await db.pool.query(
      "INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES($1,'org','nick',$1)",
      [id],
    );
    await db.pool.query(
      "INSERT INTO chatbot_threads(id,org_id,account_id,conversation_id,external_id,ready_at) VALUES($1,'org','nick',$1,$1,now())",
      [id],
    );
    await db.pool.query(
      `WITH added AS (INSERT INTO messages(id,conversation_id,sender_type,content,sent_at)
      SELECT $1||n,$1,'contact','Q',now() FROM generate_series(1,$2) n RETURNING id)
      INSERT INTO chatbot_ingress(message_id,org_id,thread_id,bot_id,remote_id,bot_revision,metadata)
      SELECT id,'org',$1,'bot',id,1,'{"mentionIds":[]}' FROM added`,
      [id, size],
    );
  }
  it('claims at most the input assembler budget and covers every input once', async () => {
    await seed('burst', 45);
    const seen: string[][] = [];
    const generate = async (i: RunInput) => {
      seen.push(i.triggerIds!);
      const { id } = await runs.startRun(i);
      await runs.finishRun('org', id, 'reply', 'generated', 'A');
      return { id, decision: 'reply' as const, text: 'A', reason: 'generated', revisionId: null };
    };
    await worker.processNext('org', 'nick', generate);
    await worker.processNext('org', 'nick', generate);
    expect(seen.map((x) => x.length)).toEqual([40, 5]);
    expect(new Set(seen.flat()).size).toBe(45);
    expect(
      (await db.pool.query("SELECT count(*)::int n FROM chatbot_drafts WHERE conversation_id='burst'"))
        .rows[0].n,
    ).toBe(2);
  });
  it('keeps the original owner while a provider turn on that cohort is still making progress', async () => {
    await seed('slow', 1);
    const entered = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    const generate = vi.fn(async (i: RunInput) => {
      const { id, existing } = await runs.startRun(i);
      if (existing)
        return {
          id,
          decision: 'silent' as const,
          text: '',
          reason: 'batch_in_progress',
          revisionId: null,
          pending: true,
        };
      entered.resolve();
      await finish.promise;
      if (!(await i.recheck!()))
        return { id, decision: 'error' as const, text: '', reason: 'scope_revoked', revisionId: null };
      await runs.finishRun('org', id, 'reply', 'generated', 'Reply');
      return { id, decision: 'reply' as const, text: 'Reply', reason: 'generated', revisionId: null };
    });
    const first = worker.processNext('org', 'nick', generate);
    try {
      await entered.promise;
      await db.pool.query("UPDATE chatbot_threads SET lease_until=now()-interval '1 minute' WHERE id='slow'");
      await worker.processNext('org', 'nick', generate);
      expect(
        (await db.pool.query("SELECT covered FROM chatbot_ingress WHERE thread_id='slow'")).rows[0].covered,
      ).toBe(false);
    } finally {
      finish.resolve();
      await first;
    }
    expect(generate).toHaveBeenCalledTimes(1);
    expect(
      (await db.pool.query("SELECT text FROM chatbot_drafts WHERE conversation_id='slow'")).rows,
    ).toEqual([{ text: 'Reply' }]);
  });
});
