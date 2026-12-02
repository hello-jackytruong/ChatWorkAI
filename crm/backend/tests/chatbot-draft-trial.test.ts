import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { injectFixtureStdio, signFixtureAccess } from './auth-session-fixture.js';

const nonces = new Set<string>();
vi.mock('../src/shared/redis-client.js', () => ({
  getRedis: async () => ({ set: async (key: string) => nonces.has(key) ? null : (nonces.add(key), 'OK') }),
}));
const provider = vi.hoisted(() => ({
  messages: [] as Array<{ messages: unknown[]; tools: unknown[] }>,
  onTurn: async () => {},
}));
vi.mock('../src/modules/ai/providers/openai-compat.js', async load => ({
  ...await load<object>(),
  openaiTurn: async (input: { messages: unknown[]; tools: unknown[] }) => {
    provider.messages.push({ messages: input.messages, tools: input.tools });
    await provider.onTurn();
    const text = JSON.stringify({ decision: 'reply', text: 'Fixture answer' });
    return { text, calls: [], model: 'gpt-4.1', usage: {}, message: { role: 'assistant', content: text } };
  },
}));

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('versioned assistant draft trials', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let app: FastifyInstance;
  let prisma: typeof import('../src/shared/database/prisma-client.js').prisma;
  let processReplayOperation: typeof import('../src/modules/chatbot/engine/replay-operations.js').processReplayOperation;
  const org = 'trial-org';
  const botPath = '/bots/duty/draft-replay-operations';
  const selected = Array.from({ length: 13 }, (_, n) => 'doc-' + n);
  const b = {
    name: 'Assistant', role: '', prompt: 'Prompt B', provider: 'openai', model: 'gpt-4.1', reasoning: 'default',
    skillRevisionIds: ['b-skill'], toolAllowlist: ['search_documents', 'add_contact_note'],
    permission: 'full', documentIds: selected, mcpToolIds: ['mcp:external/lookup'],
  };
  async function call(method: 'POST' | 'GET', path: string, payload?: object, actor = 'manager', orgId = org) {
    return app.inject({
      method, url: '/api/v1/chatbot' + path, payload,
      headers: { authorization: 'Bearer ' + await signFixtureAccess(app, db.pool, actor, orgId) },
    });
  }
  function enqueue(expectedRevision: number, idempotencyKey: string, actor = 'manager', orgId = org) {
    return call('POST', botPath, { originRunId: 'origin', expectedRevision, idempotencyKey }, actor, orgId);
  }
  function evidence(run: string) {
    return call('GET', '/draft-replay-runs/' + run + '/trace?includeSources=true&includeContent=true&includeIO=true');
  }
  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    vi.stubEnv('CHATBOT_MCP_CONNECTIONS_JSON', JSON.stringify([{
      orgId: org, id: 'external', name: 'Fixture', url: 'https://tools.example.test/mcp', readOnlyTools: ['lookup'], readOnlyCredentials: true,
    }]));
    await db.pool.query(`INSERT INTO organizations(id,name,updated_at) VALUES('trial-org','Fixture',now()),('else-org','Else',now());
      INSERT INTO users(id,org_id,password_hash,full_name,role,updated_at)
        VALUES('manager','trial-org','fixture','Manager','owner',now()),('else-manager','else-org','fixture','Else','owner',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES('nick','trial-org','manager','sub');
      INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES('conversation','trial-org','nick','peer');
      INSERT INTO messages(id,conversation_id,sender_type,content,sent_at) VALUES('message','conversation','contact','hskspecific',now());
      INSERT INTO app_settings(id,org_id,setting_key,value_plain,updated_at) VALUES('key','trial-org','ai_openai_api_key','fixture',now());
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('nick','trial-org','zalo_personal','nick','nick');
      INSERT INTO chatbot_skills(id,org_id,enabled) VALUES('skill','trial-org',true);
      INSERT INTO chatbot_skill_revisions(id,org_id,skill_id,revision,name,description,instructions)
        VALUES('b-skill','trial-org','skill',1,'Skill B','','Draft B skill instructions'),
          ('c-skill','trial-org','skill',2,'Skill C','','Draft C skill instructions');`);
    await db.pool.query(`INSERT INTO chatbot_assistants(id,org_id,draft,revision) VALUES('assistant','trial-org',$1,2),
      ('second','trial-org',$2,1)`, [b, { ...b, prompt: 'Prompt second', skillRevisionIds: ['c-skill'], documentIds: ['doc-14'], mcpToolIds: [], permission: 'suggest' }]);
    await db.pool.query(`INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
      VALUES('pub-a','trial-org','assistant',1,$1,'manager')`, [{ ...b, prompt: 'Published A', documentIds: [], mcpToolIds: [] }]);
    await db.pool.query(`UPDATE chatbot_assistants SET published_revision_id='pub-a' WHERE id='assistant';
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,config,principal_id)
        VALUES('duty','trial-org','assistant','Duty','{"audience":"all"}','manager');
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('trial-org','nick','duty');
      INSERT INTO chatbot_runs(id,org_id,kind,principal_id,assistant_id,revision_id,bot_id,bot_revision,account_id,thread_id,mode,permission,
        trigger_ids,pins,decision,reason) VALUES('origin','trial-org','customer','manager','assistant','pub-a','duty',1,'nick','conversation',
          'draft','read_docs','["message"]','[{"id":"message","sender":"contact"}]','silent','fixture');`);
    const { pinMessages } = await import('../src/modules/chatbot/engine/inputs.js');
    const result = await db.pool.query('SELECT sent_at AS "sentAt",created_at AS "createdAt",content,sender_type AS "senderType",is_deleted AS "isDeleted",id FROM messages');
    await db.pool.query('UPDATE chatbot_runs SET pins=$1 WHERE id=$2', [JSON.stringify(pinMessages(result.rows)), 'origin']);
    for (const [id, organization, actor, word, label] of [
      ...selected.map((id, index) => [id, org, 'manager', index === 0 ? 'hskspecific' : 'misc', index === 0 ? 'DRAFT B EVIDENCE' : id]),
      ['doc-14', org, 'manager', 'hskspecific', 'EXCLUDED LOCAL EVIDENCE'],
      ['foreign-doc', 'else-org', 'else-manager', 'hskspecific', 'EXCLUDED FOREIGN EVIDENCE'],
    ]) {
      await db.pool.query(`INSERT INTO chatbot_documents(id,org_id,title,created_by) VALUES($1,$2,$3,$4)`, [id, organization, label, actor]);
      await db.pool.query(`INSERT INTO chatbot_document_versions(id,org_id,document_id,revision,filename,mime,content_hash,original,state,effective_from)
        VALUES($1,$2,$3,1,'source.txt','text/plain','fixture',$4,'published',now())`, ['v-' + id, organization, id, Buffer.from(label)]);
      await db.pool.query(`INSERT INTO chatbot_document_chunks(id,org_id,version_id,position,locator,text,words,heading_words)
        VALUES($1,$2,$3,0,'{}',$4,ARRAY[$5]::text[],ARRAY[]::text[])`, ['c-' + id, organization, 'v-' + id, label, word]);
    }
    await db.pool.query(`UPDATE chatbot_assistants SET draft=draft || '{"permission":"read_docs","toolAllowlist":["list_documents"]}' WHERE id='second';
      INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        SELECT 'second-published',org_id,id,1,draft,'manager' FROM chatbot_assistants WHERE id='second';
      UPDATE chatbot_assistants SET published_revision_id='second-published' WHERE id='second';
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES('nick-2','trial-org','manager','sub');
      INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES('conversation-2','trial-org','nick-2','peer-2');
      INSERT INTO messages(id,conversation_id,sender_type,content,sent_at) VALUES('message-2','conversation-2','contact','hskspecific',now());
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('nick-2','trial-org','zalo_personal','nick-2','nick-2');
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,config,principal_id)
        VALUES('duty-2','trial-org','second','Duty second','{"audience":"all"}','manager');
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('trial-org','nick-2','duty-2');`);
    const secondMessages = await db.pool.query('SELECT sent_at AS "sentAt",created_at AS "createdAt",content,sender_type AS "senderType",is_deleted AS "isDeleted",id FROM messages WHERE id=$1', ['message-2']);
    await db.pool.query(`INSERT INTO chatbot_runs(id,org_id,kind,principal_id,assistant_id,revision_id,bot_id,bot_revision,account_id,thread_id,mode,permission,
      trigger_ids,pins,decision,reason) VALUES('origin-2','trial-org','customer','manager','second','second-published','duty-2',1,'nick-2','conversation-2',
        'draft','read_docs','["message-2"]',$1,'silent','fixture')`, [JSON.stringify(pinMessages(secondMessages.rows))]);
    ({ prisma } = await import('../src/shared/database/prisma-client.js'));
    ({ processReplayOperation } = await import('../src/modules/chatbot/engine/replay-operations.js'));
    app = Fastify();
    await app.register(jwt, { secret: randomUUID() });
    const { mountMcpStdioAuthorization } = await import('../src/modules/mcp-auth/routes.js');
    mountMcpStdioAuthorization(app);
    await app.register((await import('../src/modules/chatbot/engine/routes.js')).registerEngineRoutes);
    await app.register((await import('../src/modules/chatbot/routes.js')).registerBotRoutes);
  }, 180000);
  afterAll(async () => { await app?.close(); await prisma?.$disconnect(); await db?.close(); vi.unstubAllEnvs(); });

  it('pins B through a competing C save, filters source access, and never writes live outcomes', async () => {
    expect((await enqueue(2, 'foreign', 'else-manager', 'else-org')).statusCode).toBe(404);
    const requested = await enqueue(2, 'same');
    expect(requested.statusCode, requested.body).toBe(202);
    const poll = '/draft-replay-operations/' + requested.json().operationId;
    const { openToolGrant } = await import('../src/modules/chatbot/engine/mcp.js');
    const grant = vi.spyOn(await import('../src/modules/chatbot/engine/mcp.js'), 'openToolGrant');
    const remote = vi.spyOn(await import('../src/modules/chatbot/engine/connected-tools.js'), 'openConnectedTools');
    const zalo = vi.spyOn((await import('../src/modules/zalo/zalo-pool.js')).zaloPool, 'getApi');
    expect(openToolGrant).toBeDefined();
    const done = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    provider.onTurn = async () => { started.resolve(); await done.promise; };
    vi.stubEnv('MCP_CHATBOT_DRAFT_ENABLED', 'false');
    expect((await enqueue(2, 'disabled')).statusCode).toBe(503);
    const running = processReplayOperation(org);
    try {
      await Promise.race([running, started.promise]);
      expect(provider.messages).toHaveLength(1);
      expect((await call('GET', poll)).json()).toMatchObject({ status: 'running' });
      vi.stubEnv('MCP_CHATBOT_DRAFT_ENABLED', 'true');
      await db.pool.query('UPDATE chatbot_assistants SET draft=$1,revision=3 WHERE id=$2', [
        { ...b, prompt: 'Prompt C', skillRevisionIds: ['c-skill'], documentIds: ['doc-14'], mcpToolIds: [], permission: 'suggest' }, 'assistant',
      ]);
      expect((await enqueue(2, 'stale')).statusCode).toBe(409);
      expect((await enqueue(2, 'same')).json()).toMatchObject({ operationId: requested.json().operationId, status: 'running' });
    } finally {
      done.resolve();
      await running;
      provider.onTurn = async () => {};
    }
    const wire = JSON.stringify(provider.messages[0]);
    expect(wire).toContain('Prompt B');
    expect(wire).toContain('Draft B skill instructions');
    expect(wire).toContain('DRAFT B EVIDENCE');
    expect(wire).toContain('search_documents');
    for (const denied of ['Prompt C', 'Published A', 'EXCLUDED LOCAL', 'EXCLUDED FOREIGN', 'add_contact_note', 'external/lookup'])
      expect(wire).not.toContain(denied);
    expect(grant).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
    expect(zalo).not.toHaveBeenCalled();
    const operation = (await call('GET', poll)).json();
    expect(operation).toMatchObject({ status: 'completed', revision: 'draft', result: { draftRevision: 2, decision: 'reply', revisionId: null } });
    const trace = await evidence(operation.runId);
    expect(trace.statusCode, trace.body).toBe(200);
    expect(trace.json()).toMatchObject({ kind: 'draft_trial', draftRevision: 2,
      sources: { items: [expect.objectContaining({ documentId: 'doc-0', text: 'DRAFT B EVIDENCE' })] } });
    expect((await call('GET', '/history/conversations')).body).not.toContain(operation.runId);
    expect((await call('GET', '/runs/origin/cases')).json()).toEqual({ items: [] });
    for (const table of ['chatbot_drafts', 'chatbot_deliveries', 'chatbot_operations', 'chatbot_assistance'])
      expect((await db.pool.query('SELECT count(*)::int n FROM ' + table)).rows[0].n).toBe(0);
    expect((await db.pool.query("SELECT published_revision_id FROM chatbot_assistants WHERE id='assistant'")).rows[0].published_revision_id).toBe('pub-a');
    await db.pool.query("UPDATE chatbot_document_versions SET state='revoked' WHERE id='v-doc-0'");
    expect((await evidence(operation.runId)).json()).toMatchObject({
      answer: { status: 'redacted' }, sources: { items: [{ status: 'redacted' }] },
    });
  });

  it('isolates a second assistant and never retries an already-started model turn after a lost lease', async () => {
    expect((await call('POST', botPath, { originRunId: 'origin-2', expectedRevision: 1, idempotencyKey: 'wrong-bot' })).statusCode).toBe(404);
    const result = await call('POST', '/bots/duty-2/draft-replay-operations', {
      originRunId: 'origin-2', expectedRevision: 1, idempotencyKey: 'recover',
    });
    expect(result.statusCode, result.body).toBe(202);
    const job = result.json().operationId;
    const done = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    provider.onTurn = async () => { started.resolve(); await done.promise; };
    const wireBefore = provider.messages.length;
    const old = processReplayOperation(org);
    try {
      await Promise.race([old, started.promise]);
      expect(provider.messages).toHaveLength(wireBefore + 1);
      const wire = JSON.stringify(provider.messages.at(-1));
      expect(wire).toContain('Prompt second');
      expect(wire).toContain('Draft C skill instructions');
      expect(wire).toContain('EXCLUDED LOCAL EVIDENCE');
      expect(wire).toContain('list_documents');
      expect(wire).not.toContain('search_documents');
      expect(wire).not.toContain('Draft B');
      await db.pool.query("UPDATE chatbot_replay_operations SET lease_until=now()-interval '1 second' WHERE id=$1", [job]);
      await processReplayOperation(org);
    } finally {
      done.resolve();
      await old;
      provider.onTurn = async () => {};
    }
    expect(provider.messages).toHaveLength(wireBefore + 1);
    const operation = await call('GET', '/draft-replay-operations/' + job);
    expect(operation.json()).toMatchObject({ status: 'failed', errorCode: 'recovery_interrupted' });
  });


  it('round-trips duty policy settings with server-side confirmations and private nick filtering', async () => {
    const token = await signFixtureAccess(app, db.pool, 'manager', org);
    const configure = (expectedRevision: number, config: object, confirmRisk?: true) =>
      injectFixtureStdio(app, token, 'PATCH', '/api/v1/chatbot/bots/duty', { expectedRevision, config, confirmRisk });
    expect((await configure(1, { acceptFriends: true })).statusCode).toBe(422);
    const replyScope = [
      { audience: 'all', automateGroups: false },
      { audience: 'nhom', automateGroups: false },
      { audience: 'chon', automateGroups: false },
      { audience: 'all', automateGroups: true },
    ];
    let revision = 1;
    for (const audience of replyScope) {
      for (const replyWhen of ['mention', 'always', 'auto']) {
        const config = {
          ...audience, replyWhen, typing: false, acceptFriends: true,
          startTime: '22:00', endTime: '06:00', skipLabels: ['VIP'], waitSeconds: 7,
          holdMinutes: 8, escalatePrivate: true, bellGapMinutes: 9,
          staffContact: { accountId: 'nick', chatId: 'staff' },
          exceptions: [{ accountId: 'nick', chatId: 'vip', waitSeconds: 0 }],
          people: [{ accountId: 'nick', chatId: 'vip' }], groups: [{ accountId: 'nick', chatId: 'group' }],
          blocked: [{ accountId: 'nick', chatId: 'block' }],
        };
        const result = await configure(revision, config, true);
        if (audience.automateGroups && replyWhen !== 'auto') expect(result.statusCode).toBe(422);
        else {
          expect(result.statusCode, result.body).toBe(200);
          expect(result.json()).toMatchObject({ bot: { revision: ++revision, config } });
        }
      }
    }
    await db.pool.query("UPDATE zalo_accounts SET privacy_mode='main' WHERE id='nick'");
    try {
      const listing = await injectFixtureStdio(app, token, 'GET', '/api/v1/chatbot/bots');
      expect(listing.json().bots.map((bot: { id: string }) => bot.id)).toEqual(['duty-2']);
      expect((await injectFixtureStdio(app, token, 'GET', '/api/v1/chatbot/bots/duty')).statusCode).toBe(404);
      expect((await configure(revision, { typing: true }, true)).statusCode).toBe(404);
    } finally {
      await db.pool.query("UPDATE zalo_accounts SET privacy_mode='sub' WHERE id='nick'");
    }
  });

});
