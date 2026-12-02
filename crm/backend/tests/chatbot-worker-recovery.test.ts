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
    vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:1');
    worker = await import('../src/modules/chatbot/worker.js');
    runs = await import('../src/modules/chatbot/engine/store.js');
    await db.pool.query(`
      INSERT INTO organizations(id,name,updated_at) VALUES('org','Test',now());
      INSERT INTO users(id,org_id,email,full_name,password_hash,role,updated_at) VALUES('sale','org','sale@test.invalid','Sale','fixture','owner',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,status) VALUES('nick','org','sale','connected');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('nick','org','zalo_personal','nick','nick');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('assistant','org','{}');
      INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        VALUES('initial-revision','org','assistant',1,'{"skillRevisionIds":[]}','sale');
      UPDATE chatbot_assistants SET published_revision_id='initial-revision' WHERE id='assistant';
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

  it('shows group typing only while composing an eligible automatic reply', async () => {
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    const { zaloPool } = await import('../src/modules/zalo/zalo-pool.js');
    const { dispatchNext } = await import('../src/modules/chatbot/delivery.js');
    const calls: string[] = [];
    let verdict: 'reply' | 'silent' = 'reply';
    const typingFinished = Promise.withResolvers<void>();
    const sdk = {
      sendTypingEvent: vi.fn(async () => {
        calls.push('typing');
        await typingFinished.promise;
        calls.push('typing finished');
      }),
    };
    const adapter = {
      session: () => sdk,
      allowed: async () => true,
      sent: () => {},
      send: async () => {
        calls.push('sent');
        return '9301';
      },
    };
    const session = vi.spyOn(zaloPool, 'getApi').mockReturnValue(sdk as unknown as ReturnType<typeof zaloPool.getApi>);
    const provider = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      const judge = request.messages[0].content.includes('Decide whether the group');
      calls.push(judge ? 'judge' : 'answer');
      const response = judge
        ? { verdict, confidence: 0.9 }
        : { decision: 'reply', text: 'Chào bạn!' };
      return Response.json({
        model: 'gpt-4.1',
        choices: [{ message: { content: JSON.stringify(response) }, finish_reason: 'stop' }],
      });
    });
    vi.stubEnv('CHATBOT_LIVE_SEND_ENABLED', undefined);
    vi.stubEnv('REDIS_URL', '');
    try {
      await db.pool.query(`
        INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        VALUES('typing-revision','org','assistant',2,'{"provider":"openai","model":"gpt-4.1","reasoning":"default","skillRevisionIds":[],"toolAllowlist":[],"documentIds":[],"mcpToolIds":[]}', 'sale');
        UPDATE chatbot_assistants SET published_revision_id='typing-revision' WHERE id='assistant';
        UPDATE chatbot_bots SET mode='auto',config='{"audience":"all","replyWhen":"auto","typing":true}' WHERE id='bot';
        INSERT INTO app_settings(id,org_id,setting_key,value_plain,updated_at) VALUES
          ('typing-key','org','ai_openai_api_key','fixture',now());
      `);
      await seed('typing-group', 1);
      await db.pool.query(`UPDATE conversations SET "threadType"='group' WHERE id='typing-group'`);
      const process = withTenant('org', () => worker.processNext('org', 'nick'));
      try {
        await vi.waitFor(async () => {
          const { rows } = await db.pool.query("SELECT decision,reason FROM chatbot_runs WHERE thread_id='typing-group'");
          expect(rows[0]?.decision, rows[0]?.reason).toBe('reply');
        });
        expect(calls).toEqual(['judge', 'typing', 'answer']);
        expect(sdk.sendTypingEvent).toHaveBeenCalledWith('typing-group', 1);
        expect(await withTenant('org', () => dispatchNext('org', 'nick', adapter, async () => true))).toBe(false);
      } finally {
        typingFinished.resolve();
        await process;
      }
      expect(await withTenant('org', () => dispatchNext('org', 'nick', adapter, async () => true))).toBe(true);
      expect(calls).toEqual(['judge', 'typing', 'answer', 'typing finished', 'sent']);

      const cases = [
        { id: 'typing-judge-silent', mode: 'auto', typing: true, verdict: 'silent', expected: ['judge'] },
        { id: 'typing-off', mode: 'auto', typing: false, verdict: 'reply', expected: ['judge', 'answer'] },
        { id: 'typing-draft', mode: 'draft', typing: true, verdict: 'reply', expected: ['judge', 'answer'] },
        { id: 'typing-human', mode: 'human', typing: true, verdict: 'reply', expected: [] },
      ] as const;
      for (const test of cases) {
        calls.length = 0;
        verdict = test.verdict;
        const config = JSON.stringify({ audience: 'all', replyWhen: 'auto', typing: test.typing });
        await db.pool.query("UPDATE chatbot_bots SET mode=$1,config=$2 WHERE id='bot'", [test.mode, config]);
        await seed(test.id, 1);
        await db.pool.query(`UPDATE conversations SET "threadType"='group' WHERE id=$1`, [test.id]);
        await withTenant('org', () => worker.processNext('org', 'nick'));
        expect(calls, test.id).toEqual(test.expected);
      }
    } finally {
      provider.mockRestore();
      session.mockRestore();
      vi.stubEnv('CHATBOT_LIVE_SEND_ENABLED', 'false');
    }
  });
});

vi.mock('../src/modules/ai/providers/provider-http.js', async importOriginal => {
  const { mockChatbotProviderHttp } = await import('./chatbot-db-fixture.js');
  return mockChatbotProviderHttp(await importOriginal<typeof import('../src/modules/ai/providers/provider-http.js')>());
});
