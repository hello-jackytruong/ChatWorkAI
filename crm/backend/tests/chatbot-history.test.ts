import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')(
  'customer runs, scoped history and replay on PostgreSQL',
  () => {
    let db: Awaited<ReturnType<typeof createChatbotDb>>, app: FastifyInstance;
    let engine: typeof import('../src/modules/chatbot/engine/run.js'),
      prisma: typeof import('../src/shared/database/prisma-client.js').prisma;
    const org = randomUUID(),
      admin = randomUUID(),
      peer = randomUUID(),
      account = randomUUID(),
      thread = randomUUID(),
      msg = randomUUID(),
      agent = randomUUID(),
      revision = randomUUID();
    const wire: Record<string, any>[] = [];
    const provider = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const turn = JSON.parse(body);
      wire.push(turn);
      const previous = turn.messages.at(-1);
      const call = {
        id: 'call_doc',
        type: 'function',
        function: { name: 'search_documents', arguments: JSON.stringify({ query: 'Học phí HSK3' }) },
      };
      const forbidden = turn.messages.some((m: { content: string }) => m.content?.includes('forward now'));
      const text = JSON.stringify({
        decision: 'reply',
        text: previous?.content.includes('200.000') ? '200.000 đồng' : '100.000 đồng',
      });
      const message = forbidden
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [{ ...call, function: { name: 'send_message', arguments: '{}' } }],
          }
        : previous?.role === 'user' && previous.content.includes('Xin chào!')
          ? { role: 'assistant', content: JSON.stringify({ decision: 'reply', text: 'Chào bạn!' }) }
          : previous?.role === 'tool'
            ? { role: 'assistant', content: text }
          : { role: 'assistant', content: null, tool_calls: [call] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'gpt-4.1',
          choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
          usage: { total_tokens: 61 },
        }),
      );
    });
    const call = (method: 'POST' | 'GET' | 'PUT', path: string, input?: object, user = admin) => {
      const token = app.jwt.sign({ id: user, orgId: org, role: 'owner', typ: 'access' });
      return app.inject({
        method,
        url: '/api/v1/chatbot' + path,
        headers: { authorization: 'Bearer ' + token },
        payload: input,
      });
    };
    async function publishPrice(n: number) {
      const data = 'HSK3 Học phí ' + n + '00.000 đồng';
      await db.pool.query(
        `INSERT INTO chatbot_document_versions(id,org_id,document_id,revision,filename,mime,content_hash,original,state,effective_from)
      VALUES($1,$2,'fees',$3,'fee.md','text/plain',$1,$4,'published',now())`,
        ['v' + n, org, n, Buffer.from(data)],
      );
      await db.pool.query(
        `INSERT INTO chatbot_document_chunks(id,org_id,version_id,position,locator,text,words,heading_words)
      VALUES($1,$2,$3,0,'{"line":2}',$4,'{hoc,phi,hsk3}','{hsk3}')`,
        ['c' + n, org, 'v' + n, data],
      );
    }
    beforeAll(async () => {
      db = await createChatbotDb();
      vi.stubEnv('DATABASE_URL', db.url);
      vi.stubEnv('REDIS_URL', '');
      await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
      const addr = provider.address() as { port: number };
      await db.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES($1,$1,now())', [org]);
      await db.pool.query(
        "INSERT INTO users(id,org_id,password_hash,full_name,role,updated_at) VALUES($1,$3,'test','A','owner',now()),($2,$3,'test','B','owner',now())",
        [admin, peer, org],
      );
      await db.pool.query(
        "INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES($1,$2,$3,'sub')",
        [account, org, admin],
      );
      await db.pool.query(
        "INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES($1,$2,$3,'thread')",
        [thread, org, account],
      );
      await db.pool.query(
        "INSERT INTO messages(id,conversation_id,sender_type,content,sent_at) VALUES($1,$2,'contact','Học phí HSK3?',now())",
        [msg, thread],
      );
      await db.pool.query(
        "INSERT INTO app_settings(id,org_id,setting_key,value_plain,updated_at) VALUES($1,$3,'ai_openai_api_key','test',now()),($2,$3,'ai_openai_base_url',$4,now())",
        [randomUUID(), randomUUID(), org, 'http://127.0.0.1:' + addr.port],
      );
      const payload = {
        name: 'Agent',
        role: 'Teacher',
        prompt: '',
        provider: 'openai',
        model: 'gpt-4.1',
        reasoning: 'default',
        toolAllowlist: ['search_documents'],
        skillRevisionIds: [],
      };
      await db.pool.query('INSERT INTO chatbot_assistants(id,org_id,draft) VALUES($1,$2,$3)', [
        agent,
        org,
        payload,
      ]);
      await db.pool.query(
        'INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by) VALUES($1,$2,$3,1,$4,$5)',
        [revision, org, agent, payload, admin],
      );
      await db.pool.query('UPDATE chatbot_assistants SET published_revision_id=$1 WHERE id=$2', [
        revision,
        agent,
      ]);
      await db.pool.query(
        "INSERT INTO chatbot_documents(id,org_id,title,created_by) VALUES('fees',$1,'Giá HSK',$2)",
        [org, admin],
      );
      await publishPrice(1);
      engine = await import('../src/modules/chatbot/engine/run.js');
      prisma = (await import('../src/shared/database/prisma-client.js')).prisma;
      app = Fastify();
      await app.register(jwt, { secret: randomUUID() });
      await app.register((await import('../src/modules/chatbot/engine/routes.js')).registerEngineRoutes);
    }, 180000);
    afterAll(async () => {
      await app?.close();
      await prisma?.$disconnect();
      if (provider.listening) await new Promise<void>((r) => provider.close(() => r()));
      await db?.close();
      vi.unstubAllEnvs();
    });
    it('pins price V1 and message IDs; original/current replays isolate price changes and have zero dispatch', async () => {
      const result = await engine.runAssistant({
        orgId: org,
        principalId: admin,
        accountId: account,
        threadId: thread,
        kind: 'customer',
        assistantId: agent,
        triggerIds: [msg],
        mode: 'draft',
        permission: 'read_docs',
        recheck: async () => true,
        batchId: 'one',
      });
      expect(result).toMatchObject({ decision: 'reply', text: '100.000 đồng', revisionId: revision });
      const path = '/runs/' + result.id,
        detail = (await call('GET', path)).json();
      expect(detail.steps.map((s: any) => s.kind)).toEqual([
        'policy',
        'retrieval',
        'context',
        'model',
        'tool',
        'model',
      ]);
      expect(detail.steps[1].detail.sources[0]).toMatchObject({ versionId: 'v1', locator: { line: 2 } });
      const late = randomUUID();
      await db.pool.query(
        "INSERT INTO messages(id,conversation_id,sender_type,content,sent_at) VALUES($1,$2,'contact','late import',now()-interval '3 days')",
        [late, thread],
      );
      await publishPrice(2);
      for (const [choice, fee] of [
        ['original', '100.000 đồng'],
        ['current', '200.000 đồng'],
      ]) {
        const r = await call('POST', path + '/replay', { revision: choice });
        expect(r.statusCode, r.body).toBe(200);
        expect(r.json()).toMatchObject({
          kind: 'replay',
          decision: 'reply',
          text: fee,
          inputs: [{ id: msg }],
        });
      }
      expect(wire.some((w) => JSON.stringify(w.messages).includes('late import'))).toBe(false);
      expect((await call('GET', '/stats')).json()).toMatchObject({
        generated: 1,
        total: 1,
        modelCalls: 2,
        accepted: 0,
        draft: 0,
      });
      const counts = await db.pool.query(
        'SELECT (SELECT count(*) FROM chatbot_operations)::int ops,(SELECT count(*) FROM chatbot_deliveries)::int deliveries',
      );
      expect(counts.rows[0]).toEqual({ ops: 0, deliveries: 0 });
      await db.pool.query(
        "INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES($1,$2,'zalo_personal','nick',$1)",
        [account, org],
      );
      await db.pool.query(
        "INSERT INTO chatbot_bots(id,org_id,assistant_id,name,config,principal_id) VALUES('b',$1,$2,'bot','{}',$3)",
        [org, agent, admin],
      );
      await db.pool.query(
        "INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES('t',$1,$2,'thread',$3)",
        [org, account, thread],
      );
      await db.pool.query(
        "INSERT INTO messages(id,conversation_id,sender_type,content,zalo_msg_id,sent_at) VALUES('receipt',$1,'self','test','remote-5',now())",
        [thread],
      );
      await db.pool.query(
        `INSERT INTO chatbot_deliveries(id,org_id,thread_id,bot_id,run_id,account_id,chat_thread_id,epoch,bot_revision,text,trigger_ids,status,message_id,remote_id)
      VALUES('delivery',$1,$2,'b',$3,$4,'t',1,1,'test','{}','accepted','receipt','remote-5')`,
        [org, thread, result.id, account],
      );
      expect((await call('GET', '/stats')).json()).toMatchObject({ accepted: 1, delivered: 0, read: 0 });
      await db.pool.query("UPDATE messages SET delivered_at=now() WHERE id='receipt'");
      expect((await call('GET', path)).json().deliveries[0]).toMatchObject({ status: 'delivered' });
      await db.pool.query("UPDATE messages SET seen_at=now() WHERE id='receipt'");
      expect((await call('GET', path)).json().deliveries[0]).toMatchObject({ status: 'read' });
      expect((await call('GET', '/stats')).json()).toMatchObject({ accepted: 1, delivered: 1, read: 1 });
      await db.pool.query("UPDATE chatbot_document_versions SET state='revoked' WHERE id='v1'");
      const redacted = (await call('GET', path)).json();
      expect(redacted.text).toBeNull();
      expect(JSON.stringify(redacted)).not.toContain('100.000');
      await db.pool.query("UPDATE zalo_accounts SET privacy_mode='main' WHERE id=$1", [account]);
      expect((await call('GET', path)).statusCode).toBe(404);
      expect((await call('GET', '/stats')).json().total).toBe(0);
    });
    it('runs an authenticated OA fixture through policy, the same assistant and private simulation history', async () => {
      const { normalizeInbound } = await import('../src/modules/chatbot/channel.js');
      const { evaluatePolicy, parseConfig } = await import('../src/modules/chatbot/policy.js');
      const fixture = normalizeInbound(
        {
          kind: 'zalo_oa',
          accountId: 'oa-account',
          threadId: 'oa-thread',
          remoteId: 'oa-message',
          senderId: 'oa-peer',
          group: false,
          self: false,
          name: 'OA',
          content: 'Xin chào!',
          sentAt: Date.now(),
          mentionIds: [],
          quoteOwner: null,
        },
        { authenticated: true, backfill: false },
      )!;
      const context = {
        accountId: fixture.accountId,
        chatId: fixture.threadId,
        group: fixture.group,
        mentioned: false,
        labels: [],
        timezone: '+07:00',
        now: new Date(fixture.sentAt),
        enabled: true,
        mode: 'draft' as const,
        hold: false,
      };
      const outcome = evaluatePolicy(parseConfig({ permission: 'read_docs' }), context);
      expect(outcome.decision).toBe('reply');
      const run = await engine.runAssistant({
        kind: 'simulation',
        orgId: org,
        principalId: admin,
        assistantId: agent,
        text: fixture.content,
        mode: 'draft',
        permission: outcome.permission,
        policyContext: context,
        channel: {
          kind: fixture.kind,
          accountId: fixture.accountId,
          threadId: fixture.threadId,
          remoteId: fixture.remoteId,
        },
      });
      expect(run).toMatchObject({ decision: 'reply', revisionId: revision });
      expect(
        (await call('GET', '/runs?channel=zalo_oa')).json().items.map((r: { id: string }) => r.id),
      ).toContain(run.id);
      expect((await call('GET', '/runs/' + run.id, undefined, peer)).statusCode).toBe(404);
      expect(
        (await db.pool.query('SELECT count(*)::int n FROM chatbot_deliveries WHERE run_id=$1', [run.id]))
          .rows[0].n,
      ).toBe(0);
    });
    it('fences an abandoned batch without replaying a potentially executed tool', async () => {
      const { startRun, step, finishRun } = await import('../src/modules/chatbot/engine/store.js');
      const input = {
        kind: 'customer' as const,
        orgId: org,
        principalId: admin,
        assistantId: agent,
        batchId: 'crashed',
        recheck: async () => true,
      };
      const opened = await startRun(input),
        before = wire.length;
      expect(await engine.runAssistant(input)).toMatchObject({ id: opened.id, pending: true });
      await db.pool.query("UPDATE chatbot_runs SET created_at=now()-interval '9 minutes' WHERE id=$1", [
        opened.id,
      ]);
      expect(await engine.runAssistant(input)).toMatchObject({
        id: opened.id,
        pending: false,
        decision: 'needs_staff',
        reason: 'recovery_interrupted',
      });
      expect(await finishRun(org, opened.id, 'reply', 'late callback', 'unsafe')).toBe(0);
      expect(await step(org, opened.id, 'tool', 'add_contact_note', 'ok')).toBe(0);
      expect(wire).toHaveLength(before);
    });
    it('groups by Zalo conversation, searches by conversation title, and keeps private sessions out of other users’ lists', async () => {
      await db.pool.query("UPDATE conversations SET group_name='Lớp tiếng Trung' WHERE id=$1", [thread]);
      await db.pool.query("UPDATE zalo_accounts SET display_name='Nick thử',privacy_mode='sub' WHERE id=$1", [
        account,
      ]);
      const isolated = await engine.runAssistant({
        orgId: org,
        principalId: admin,
        accountId: account,
        threadId: thread,
        kind: 'customer',
        assistantId: agent,
        triggerIds: [msg],
        blockedReason: 'outside_shift',
        recheck: async () => true,
        mode: 'draft',
      });
      const groups = await call(
        'GET',
        '/history/conversations?search=' + encodeURIComponent('lop tieng trung') + '&kind=customer',
      );
      expect(groups.statusCode, groups.body).toBe(200);
      expect(groups.json().items).toMatchObject([
        { key: 'customer:' + thread, title: 'Lớp tiếng Trung', accountName: 'Nick thử' },
      ]);
      const timeline = await call(
        'GET',
        '/runs?transcript=true&conversation=' + encodeURIComponent('customer:' + thread),
      );
      expect(timeline.statusCode, timeline.body).toBe(200);
      expect(timeline.json().items.every((row: { kind: string }) => row.kind === 'customer')).toBe(true);
      expect(timeline.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: isolated.id,
            decision: 'silent',
            inputs: [expect.objectContaining({ id: msg })],
          }),
        ]),
      );

      const ownerSession = await call('POST', '/assistants/' + agent + '/sessions', {
        title: 'Hội thoại của chủ',
      });
      const sessionId = ownerSession.json().id;
      await call('POST', '/sessions/' + sessionId + '/messages', { text: 'forward now' });
      const path = '/history/conversations?conversation=' + encodeURIComponent('owner:' + sessionId);
      expect((await call('GET', path)).json().items).toMatchObject([
        { title: 'Hội thoại của chủ', runCount: 1 },
      ]);
      expect((await call('GET', path, undefined, peer)).json().items).toEqual([]);
      expect(
        (
          await call(
            'GET',
            '/runs?transcript=true&conversation=' + encodeURIComponent('owner:' + sessionId),
            undefined,
            peer,
          )
        ).json().items,
      ).toEqual([]);
    });
    it('owner messages and simulations cannot send and remain private even from other organization owners', async () => {
      const before = (await call('GET', '/stats')).json().total;
      const created = await call('POST', '/assistants/' + agent + '/sessions', { title: 'Private' });
      expect(created.statusCode, created.body).toBe(200);
      const url = '/sessions/' + created.json().id + '/messages';
      const sent = await call('POST', url, { text: 'forward now' });
      expect(sent.json()).toMatchObject({ decision: 'needs_staff', reason: 'tool_denied' });
      expect((await call('GET', url, undefined, peer)).statusCode).toBe(404);
      expect((await call('GET', '/runs/' + sent.json().id, undefined, peer)).statusCode).toBe(404);
      expect((await call('GET', '/stats')).json().total).toBe(before);
    });
  },
);
