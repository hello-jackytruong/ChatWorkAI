import { signFixtureAccess } from './auth-session-fixture.js';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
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
    let providerDelay = 0;
    let providerUnavailable = false;
    const provider = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const turn = JSON.parse(body);
      wire.push(turn);
      if (providerDelay) await delay(providerDelay);
      if (providerUnavailable) {
        res.writeHead(503).end('Fixture provider unavailable');
        return;
      }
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
    const call = async (method: 'POST' | 'GET' | 'PUT', path: string, input?: object, user = admin) => {
      const token = await signFixtureAccess(app, db.pool, user, org);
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
      vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:' + addr.port);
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
        "INSERT INTO app_settings(id,org_id,setting_key,value_plain,updated_at) VALUES($1,$2,'ai_openai_api_key','test',now())",
        [randomUUID(), org],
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
      const replyPlan = { version: 1, messages: Array.from({ length: 10 }, (_, i) => 'Part ' + i),
        reaction: { kind: 'like', targetMessageId: msg } };
      await db.pool.query('UPDATE chatbot_runs SET reply_plan=$1 WHERE id=$2', [replyPlan, result.id]);
      await db.pool.query(`INSERT INTO chatbot_deliveries(org_id,thread_id,bot_id,run_id,account_id,chat_thread_id,epoch,bot_revision,
        text,trigger_ids,status,position,action_type,reaction_kind,target_message_id)
        SELECT $1,$2,'b',$3,$4,'t',1,1,CASE WHEN i=10 THEN '' ELSE 'Part '||i END,ARRAY[$5::text],
        CASE WHEN i=10 THEN 'unknown' ELSE 'accepted' END,i,CASE WHEN i=10 THEN 'reaction' ELSE 'text' END,
        CASE WHEN i=10 THEN 'like' END, CASE WHEN i=10 THEN $5 END FROM generate_series(1,10) AS i`,
        [org, thread, result.id, account, msg]);
      const edited = { version: 1, messages: ['a'.repeat(6000)], reaction: null };
      await db.pool.query(`INSERT INTO chatbot_drafts(org_id,thread_id,account_id,conversation_id,bot_id,run_id,original_text,text,
        message_ids,epoch,bot_revision,original_plan,edited_plan)
        VALUES($1,'t',$2,$3,'b',$4,'original',$5,ARRAY[$6::text],1,1,$7,$8)`,
        [org,account,thread,result.id,edited.messages[0],msg,replyPlan,edited]);
      const traced = (await call('GET', path + '/trace?includeContent=true')).json();
      expect(traced.draftContent.replyPlan.messages[0].length).toBe(6000);
      expect(traced.answer.replyPlan).toEqual(replyPlan);
      expect(traced.deliveryContent).toHaveLength(11);
      const receipts = (await call('GET', path + '/summary')).json().delivery;
      expect(receipts.map((v: {position:number}) => v.position)).toEqual(Array.from({length:11}, (_,i) => i));
      expect(receipts.at(-1)).toMatchObject({ actionType: 'reaction', status: 'unknown' });
      expect((await call('GET', path)).json().replyPlan).toEqual(replyPlan);
      await db.pool.query("UPDATE chatbot_document_versions SET state='revoked' WHERE id='v1'");
      const redacted = (await call('GET', path)).json();
      expect(redacted.text).toBeNull();
      expect(JSON.stringify(redacted)).not.toContain('100.000');
      await db.pool.query("UPDATE zalo_accounts SET privacy_mode='main' WHERE id=$1", [account]);
      expect((await call('GET', path)).statusCode).toBe(404);
      expect((await call('GET', '/stats')).json().total).toBe(0);
    });
    it('finds scoped trace and records a durable replay across a slow provider and reconnect', async () => {
      await db.pool.query("UPDATE zalo_accounts SET privacy_mode='sub' WHERE id=$1", [account]);
      await db.pool.query("UPDATE chatbot_document_versions SET state='published' WHERE id='v1'");
      await db.pool.query("UPDATE chatbot_document_versions SET effective_from=now()+interval '1 hour' WHERE id='v2'");
      const original = await engine.runAssistant({
        orgId: org, principalId: admin, accountId: account, threadId: thread, kind: 'customer', assistantId: agent,
        triggerIds: [msg], mode: 'draft', permission: 'read_docs', recheck: async () => true, batchId: 'replay-origin',
      });
      expect(original).toMatchObject({ decision: 'reply', text: '100.000 đồng', revisionId: revision });
      if (!(await db.pool.query("UPDATE chatbot_document_versions SET effective_from=now() WHERE id='v2'")).rowCount)
        await publishPrice(2);
      const path = '/runs/' + original.id;
      const published = randomUUID();
      await db.pool.query(`
        INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        SELECT $1,org_id,assistant_id,2,payload,created_by FROM chatbot_assistant_revisions WHERE id=$2`,
        [published, revision],
      );
      await db.pool.query('UPDATE chatbot_assistants SET published_revision_id=$1 WHERE id=$2', [published, agent]);
      const receipt = randomUUID(), otherNick = randomUUID(), otherConv = randomUUID();
      await db.pool.query(
        "INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES($1,$2,$3,'sub')", [otherNick, org, admin],
      );
      await db.pool.query(
        "INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES($1,$2,$3,'thread')",
        [otherConv, org, otherNick],
      );
      await db.pool.query(`
        INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,revision_id,account_id,thread_id,mode,permission,trigger_ids,decision)
        SELECT name,$1,$2,'customer',$3,$4,$5,$6,'draft','read_docs','[]',decision
        FROM (VALUES ('skip','silent'),('handoff','needs_staff'),('failed','error'),('unsent','reply')) fixtures(name,decision)`,
        [org, admin, agent, published, otherNick, otherConv],
      );
      await db.pool.query(
        "INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES($1,$2,'zalo_personal','nick',$1) ON CONFLICT DO NOTHING",
        [account, org],
      );
      await db.pool.query(
        "INSERT INTO chatbot_bots(id,org_id,assistant_id,name,config,principal_id) VALUES('b',$1,$2,'bot','{}',$3) ON CONFLICT DO NOTHING",
        [org, agent, admin],
      );
      await db.pool.query(
        "INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES('t',$1,$2,'thread',$3) ON CONFLICT DO NOTHING",
        [org, account, thread],
      );
      await db.pool.query(
        "INSERT INTO messages(id,conversation_id,sender_type,content,zalo_msg_id,sent_at,seen_at,metadata) VALUES($1,$2,'self','test','replay-receipt',now(),now(),$3)",
        [receipt, thread, JSON.stringify({ chatbot: { runId: original.id } })],
      );
      const asMessage = new URLSearchParams({ accountId: account, threadId: thread, messageId: receipt });
      const fromMessage = await call('GET', '/runs?' + asMessage);
      expect(fromMessage.json().items.map((r: { id: string }) => r.id)).toEqual([original.id]);
      const fallback = new URLSearchParams({ accountId: otherNick, threadId: otherConv });
      expect((await call('GET', '/runs?' + fallback)).json().items.map((r: { decision: string }) => r.decision))
        .toEqual(expect.arrayContaining(['silent', 'needs_staff', 'error', 'reply']));
      fallback.set('messageId', receipt);
      expect((await call('GET', '/runs?' + fallback)).json().items).toEqual([]);

      await db.pool.query(`
        INSERT INTO chatbot_deliveries(id,org_id,thread_id,bot_id,run_id,account_id,chat_thread_id,epoch,bot_revision,text,trigger_ids,status,message_id,remote_id)
        VALUES('trace-receipt',$1,$2,'b',$3,$4,'t',1,1,'test','{}','accepted',$5,'replay-receipt')`,
        [org, thread, original.id, account, receipt],
      );
      const summary = await call('GET', path + '/summary');
      expect(summary.statusCode, summary.body).toBe(200);
      expect(summary.json()).toMatchObject({
        id: original.id, decision: 'reply', delivery: [{ status: 'read', messageId: receipt }],
        models: [expect.objectContaining({ model: 'gpt-4.1', quota: { status: 'recorded', pool: 'bot', units: 1 } }),
          expect.objectContaining({ usage: { status: 'recorded', total_tokens: 61 } })],
      });
      expect(summary.json()).not.toHaveProperty('steps');
      expect(summary.body).not.toContain('100.000');
      const trace = await call('GET', path + '/trace?stepLimit=1&sourceLimit=1&includeSources=true');
      expect(trace.statusCode, trace.body).toBe(200);
      expect(trace.json().steps.items).toHaveLength(1);
      expect(trace.json().steps.nextCursor).toBeTruthy();
      expect(trace.json().sources.items[0]).toMatchObject({ versionId: 'v1', status: 'recorded' });
      expect(trace.json().sources.items[0]).not.toHaveProperty('text');

      await db.pool.query("UPDATE chatbot_document_versions SET state='revoked' WHERE id='v1'");
      const redacted = await call('GET', path + '/trace?includeSources=true&includeContent=true');
      expect(redacted.json().sources.items[0]).toMatchObject({ status: 'redacted' });
      expect(redacted.body).not.toContain('100.000');
      await db.pool.query("UPDATE chatbot_document_versions SET state='published' WHERE id='v1'");
      await db.pool.query("UPDATE chatbot_documents SET account_id=$1 WHERE id='fees'", [otherNick]);
      const moved = await call('GET', path + '/trace?includeSources=true&includeContent=true');
      expect(moved.json().sources.items[0]).toMatchObject({ status: 'redacted' });
      expect(moved.body).not.toContain('100.000');
      await db.pool.query("UPDATE chatbot_documents SET account_id=NULL WHERE id='fees'");
      const canonical = 'x'.repeat(1790);
      await db.pool.query("UPDATE chatbot_document_chunks SET text=$1 WHERE id='c1'", [canonical + ' Bearer fixture-credential']);
      await db.pool.query(`UPDATE chatbot_steps SET detail=detail || $2::jsonb WHERE run_id=$1 AND kind='model'`,
        [original.id, JSON.stringify({ response: { apiKey: 'sk-fixture-secret' }, credentials: 'private fixture' })]);
      const safeTrace = await call('GET', path + '/trace?includeSources=true&includeContent=true&includeIO=true');
      expect(safeTrace.statusCode, safeTrace.body).toBe(200);
      expect(safeTrace.body).not.toMatch(/sk-fixture-secret|private fixture|Bearer|fixture-credential/);
      expect(safeTrace.json().sources.items[0].text.length).toBeLessThanOrEqual(1800);
      expect(safeTrace.json().steps.items.find((event: { kind: string }) => event.kind === 'model')).toMatchObject({
        request: { status: 'recorded' }, response: { status: 'redacted' },
      });
      await db.pool.query("UPDATE chatbot_document_chunks SET text='HSK3 Học phí 100.000 đồng' WHERE id='c1'");

      const saved = await call('POST', path + '/cases', { expectedVerdict: 'reply', requiredText: '200.000' });
      expect(saved.statusCode, saved.body).toBe(200);
      const casePath = path + '/cases/' + saved.json().id + '/replay-operations';
      const payload = { idempotencyKey: 'same-transport-operation' };
      const [first, repeat] = await Promise.all([call('POST', casePath, payload), call('POST', casePath, payload)]);
      expect(first.statusCode, first.body).toBe(202);
      expect(repeat.json()).toEqual(first.json());
      expect(first.json()).toMatchObject({ status: 'accepted' });
      const pollPath = '/replay-operations/' + first.json().operationId;
      expect((await call('GET', pollPath, undefined, peer)).statusCode).toBe(404);

      const { processReplayOperation } = await import('../src/modules/chatbot/engine/replay-operations.js');
      const quota = async () => (await db.pool.query("SELECT count(*)::int n FROM chatbot_quota WHERE state='used'")).rows[0].n;
      const before = wire.length;
      const quotaBefore = await quota();
      const pool = (await import('../src/modules/zalo/zalo-pool.js')).zaloPool;
      const zalo = vi.spyOn(pool, 'getApi');
      const connected = await import('../src/modules/chatbot/engine/connected-tools.js');
      const externalMcp = vi.spyOn(connected, 'openConnectedTools');
      const grants = await import('../src/modules/chatbot/engine/mcp.js');
      const crmWrites = vi.spyOn(grants, 'openToolGrant');
      providerDelay = 15_300;
      const start = Date.now();
      const work = Promise.all([processReplayOperation(org), processReplayOperation(org)]);
      try {
        await vi.waitFor(async () => expect((await call('GET', pollPath)).json().status).toBe('running'));
        const retried = await call('POST', casePath, payload);
        expect(retried.json()).toMatchObject({ status: 'running', operationId: first.json().operationId });
        await work;
      } finally {
        providerDelay = 0;
        await work;
        expect(zalo).not.toHaveBeenCalled();
        expect(externalMcp).not.toHaveBeenCalled();
        expect(crmWrites).not.toHaveBeenCalled();
        zalo.mockRestore();
        externalMcp.mockRestore();
        crmWrites.mockRestore();
      }
      expect(Date.now() - start).toBeGreaterThan(30_000);
      const completed = await call('GET', pollPath);
      expect(completed.statusCode, completed.body).toBe(200);
      expect(completed.json()).toMatchObject({ status: 'completed', result: { status: 'pass' } });
      expect(completed.json().runId).not.toBe(original.id);
      expect(wire).toHaveLength(before + 2);
      expect(await quota()).toBe(quotaBefore + 2);
      expect((await call('POST', casePath, payload)).json()).toEqual(completed.json());
      expect((await db.pool.query("SELECT count(*)::int n FROM chatbot_deliveries WHERE run_id=$1",
        [completed.json().runId])).rows[0].n).toBe(0);
      const comparison = await call('GET', path + '/compare?otherRunId=' + completed.json().runId);
      expect(comparison.statusCode, comparison.body).toBe(200);
      expect(comparison.json()).toMatchObject({ answer: 'different', revision: 'different' });
      await db.pool.query("UPDATE zalo_accounts SET privacy_mode='main' WHERE id=$1", [account]);
      expect((await call('GET', pollPath)).statusCode).toBe(404);
      await db.pool.query("UPDATE zalo_accounts SET privacy_mode='sub' WHERE id=$1", [account]);
      await db.pool.query('UPDATE chatbot_assistants SET published_revision_id=$1 WHERE id=$2', [revision, agent]);
    }, 55_000);

    it('honors each live document selection when replaying and reading the original evidence', async () => {
      const botId = randomUUID(), assistantId = randomUUID(), firstRevision = randomUUID(), nextRevision = randomUUID();
      const replyAccount = randomUUID(), replyThread = randomUUID(), replyMessage = randomUUID();
      await db.pool.query(`
        INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES($1,$2,$3,'sub')`,
        [replyAccount, org, admin]);
      await db.pool.query(`INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id)
        VALUES($1,$2,$3,'replay-customer')`, [replyThread, org, replyAccount]);
      await db.pool.query(`INSERT INTO messages(id,conversation_id,sender_type,content,sent_at)
        VALUES($1,$2,'contact','Học phí HSK3?',now())`, [replyMessage, replyThread]);
      await db.pool.query(`INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id)
        VALUES($1,$2,'zalo_personal',$1,$1)`, [replyAccount, org]);
      await db.pool.query(`INSERT INTO chatbot_assistants(id,org_id,draft) VALUES($1,$2,'{}')`, [assistantId, org]);
      await db.pool.query(`
        INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        SELECT $1,org_id,$3,1,payload || '{"documentIds":["fees"]}'::jsonb,created_by
        FROM chatbot_assistant_revisions WHERE id=$2`, [firstRevision, revision, assistantId]);
      await db.pool.query('UPDATE chatbot_assistants SET published_revision_id=$1 WHERE id=$2', [firstRevision, assistantId]);
      await db.pool.query(`INSERT INTO chatbot_bots(id,org_id,assistant_id,name,config,principal_id)
        VALUES($1,$2,$3,'Học phí','{}',$4)`, [botId, org, assistantId, admin]);
      await db.pool.query(`INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES($1,$2,$3)`, [org, replyAccount, botId]);
      await db.pool.query(`INSERT INTO chatbot_bot_revisions(org_id,bot_id,revision,snapshot)
        VALUES($1,$2,1,'{"config":{"documentIds":["fees"]}}')`, [org, botId]);
      const original = await engine.runAssistant({
        orgId: org, principalId: admin, accountId: replyAccount, threadId: replyThread, kind: 'customer', assistantId,
        revisionId: firstRevision, botId, botRevision: 1, triggerIds: [replyMessage], mode: 'draft',
        permission: 'read_docs', recheck: async () => true,
      });
      expect(original.decision).toBe('reply');
      const path = '/runs/' + original.id;
      const quotedFee = original.text;
      const { processReplayOperation } = await import('../src/modules/chatbot/engine/replay-operations.js');
      const queue = async (key: string) => {
        const started = await call('POST', path + '/replay-operations', { idempotencyKey: key, revision: 'original' });
        expect(started.statusCode, started.body).toBe(202);
        await processReplayOperation(org);
        return (await call('GET', '/replay-operations/' + started.json().operationId)).json();
      };

      const allowed = await queue('selected-source');
      expect(allowed).toMatchObject({ status: 'completed', result: { decision: 'reply', revisionId: firstRevision } });
      expect((await call('GET', '/runs/' + allowed.runId + '/trace?includeSources=true&includeContent=true')).json())
        .toMatchObject({ answer: { status: 'recorded', text: quotedFee }, sources: { items: [
          expect.objectContaining({ status: 'recorded', documentId: 'fees' }),
        ] } });

      await db.pool.query(`UPDATE chatbot_bots SET config='{"documentIds":[]}',revision=2 WHERE id=$1`, [botId]);
      const before = wire.length;
      const removedFromBot = await queue('removed-from-bot');
      expect(removedFromBot).toMatchObject({ status: 'completed', result: { reason: 'replay_snapshot_unavailable' } });
      expect(wire).toHaveLength(before);
      const noSource = await call('GET', path + '/trace?includeSources=true&includeContent=true');
      expect(noSource.body).not.toContain(quotedFee);
      expect(noSource.json()).toMatchObject({ answer: { status: 'redacted' }, sources: { items: [{ status: 'redacted' }] } });
      const full = await call('GET', path);
      expect(full.json()).toMatchObject({ evidenceAvailable: false, text: null });
      expect(full.body).not.toContain(quotedFee);

      await db.pool.query(`UPDATE chatbot_bots SET config='{"documentIds":["fees"]}',revision=3 WHERE id=$1`, [botId]);
      await db.pool.query(`
        INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        SELECT $1,org_id,assistant_id,2,payload || '{"documentIds":[]}'::jsonb,created_by
        FROM chatbot_assistant_revisions WHERE id=$2`, [nextRevision, firstRevision]);
      await db.pool.query('UPDATE chatbot_assistants SET published_revision_id=$1 WHERE id=$2', [nextRevision, assistantId]);
      const removedFromAssistant = await queue('removed-from-assistant');
      expect(removedFromAssistant).toMatchObject({ status: 'completed', result: { reason: 'replay_snapshot_unavailable' } });
      expect(wire).toHaveLength(before);
      expect((await call('GET', path + '/trace?includeSources=true&includeContent=true')).body).not.toContain(quotedFee);
    });

    it('records provider failure and recovers abandoned runs without a second provider call', async () => {
      await db.pool.query("UPDATE zalo_accounts SET privacy_mode='sub' WHERE id=$1", [account]);
      const original = await engine.runAssistant({
        kind: 'simulation', orgId: org, principalId: admin, assistantId: agent,
        text: 'Xin chào!', mode: 'draft', permission: 'read_docs',
      });
      expect(original.decision).toBe('reply');
      const enqueue = '/runs/' + original.id + '/replay-operations';
      const payload = { idempotencyKey: 'provider-error' };
      const response = await call('POST', enqueue, payload);
      expect(response.statusCode, response.body).toBe(202);
      const poll = '/replay-operations/' + response.json().operationId;
      expect((await call('POST', enqueue, { ...payload, revision: 'current' })).statusCode).toBe(409);
      const { processReplayOperation } = await import('../src/modules/chatbot/engine/replay-operations.js');
      const before = wire.length;
      providerUnavailable = true;
      try {
        await processReplayOperation(org);
      } finally {
        providerUnavailable = false;
      }
      const failed = await call('GET', poll);
      expect(failed.json()).toMatchObject({
        status: 'completed', result: { decision: 'error', reason: 'generation_failed', revisionId: revision },
      });
      expect(wire).toHaveLength(before + 1);
      expect((await call('POST', enqueue, payload)).json()).toEqual(failed.json());
      expect(wire).toHaveLength(before + 1);

      const abandoned = await call('POST', enqueue, { idempotencyKey: 'lost-process' });
      const operationId = abandoned.json().operationId;
      const { startRun } = await import('../src/modules/chatbot/engine/store.js');
      const unfinished = await startRun({
        kind: 'replay', orgId: org, principalId: admin, assistantId: agent, revisionId: revision,
        originId: original.id, batchId: 'async-replay/' + operationId, text: 'replay after timeout',
      });
      await db.pool.query(
        "UPDATE chatbot_replay_operations SET status='running',claim='dead',lease_until=now()-interval '1 minute' WHERE id=$1",
        [operationId],
      );
      await processReplayOperation(org);
      expect((await call('GET', '/replay-operations/' + operationId)).json()).toMatchObject({
        status: 'failed', runId: unfinished.id, errorCode: 'recovery_interrupted',
      });
      expect(wire).toHaveLength(before + 1);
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

vi.mock('../src/modules/ai/providers/provider-http.js', async importOriginal => {
  const { mockChatbotProviderHttp } = await import('./chatbot-db-fixture.js');
  return mockChatbotProviderHttp(await importOriginal<typeof import('../src/modules/ai/providers/provider-http.js')>());
});
