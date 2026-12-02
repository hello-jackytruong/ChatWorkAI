import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify, { type HTTPMethods } from 'fastify';
import jwt from '@fastify/jwt';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { signFixtureAccess } from './auth-session-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1' && process.env.CHATBOT_REDIS_TEST === '1')('assistant PAT routes and approvals', () => {
  const app = Fastify();
  const org = randomUUID(), owner = randomUUID(), colleague = randomUUID();
  const nick = randomUUID(), otherNick = randomUUID();
  const conversation = randomUUID(), otherConversation = randomUUID();
  const assistant = randomUUID(), publication = randomUUID(), bot = randomUUID();
  const run = randomUUID(), otherRun = randomUUID(), privateRun = randomUUID(), ownSessionRun = randomUUID();
  const ownSession = randomUUID(), foreignSession = randomUUID();
  const document = randomUUID(), otherDocument = randomUUID(), otherAssistant = randomUUID();
  const version = randomUUID(), otherVersion = randomUUID(), chunk = randomUUID(), otherChunk = randomUUID();
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let issue: typeof import('../src/modules/mcp-auth/workspace-tokens.js').issueMcpToken;
  let preview: typeof import('../src/modules/mcp-auth/workspace-tokens.js').previewMcpToken;
  let exchange: ReturnType<typeof import('../src/modules/mcp-auth/routes.js').createRestExchange>;
  let restSecrets: typeof import('../src/modules/mcp-auth/credential.js').restSecrets;
  let disconnect: () => Promise<void>;
  let closeRedis: () => Promise<void>;
  let redis: ChildProcess | undefined;
  let directory: string | undefined;
  let webClaim: Record<string, string>;
  let poolGetApi: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    db = await createChatbotDb();
    directory = await mkdtemp('/tmp/zcrm-assistant-pat-');
    const socket = join(directory, 'redis.sock');
    const child = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no', '--dir', directory]);
    redis = child;
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => reject(new Error('Fixture Redis exited with code ' + code)));
      child.stdout.on('data', data => { if (String(data).includes('accept connections')) resolve(); });
    });
    for (const [key, value] of Object.entries({
      DATABASE_URL: db.url, REDIS_URL: socket, MCP_PAT_ENABLED: 'true', MCP_PAT_ISSUE_ENABLED: 'true',
      MCP_PAT_ASSISTANT_ENABLED: 'true', MCP_APPROVALS_ENABLED: 'true', CHATBOT_ENABLED: 'true',
      CHATBOT_LIVE_SEND_ENABLED: 'false', MCP_CHATBOT_REPLAY_ENABLED: 'true',
      MCP_CHATBOT_ADMIN_ENABLED: 'true', MCP_CHATBOT_HISTORY_ENABLED: 'true', MCP_INTERNAL_AI_ENABLED: 'true',
    })) vi.stubEnv(key, value);
    await db.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES($1,$1,now())', [org]);
    await db.pool.query(`
      INSERT INTO users(id,org_id,password_hash,full_name,role,password_changed_at,updated_at)
      VALUES($1,$3,'fixture','Owner','owner',now(),now()),($2,$3,'fixture','Colleague','admin',now(),now())`,
    [owner, colleague, org]);
    await db.pool.query(`
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,display_name,privacy_mode)
      VALUES($1,$3,$4,'Selected','sub'),($2,$3,$4,'Other','sub')`,
    [nick, otherNick, org, owner]);
    await db.pool.query(`
      INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id)
      VALUES($1,$3,$4,'selected'),($2,$3,$5,'other')`, [conversation, otherConversation, org, nick, otherNick]);
    const draft = { name: 'Fixture assistant', provider: 'openai', model: 'gpt-4.1', reasoning: 'default',
      role: '', prompt: '', skillRevisionIds: [], toolAllowlist: [], documentIds: [], mcpToolIds: [], permission: 'read_docs' };
    await db.pool.query('INSERT INTO chatbot_assistants(id,org_id,draft) VALUES($1,$2,$3)', [assistant, org, draft]);
    await db.pool.query('INSERT INTO chatbot_assistants(id,org_id,draft) VALUES($1,$2,$3)', [otherAssistant, org, draft]);
    await db.pool.query(`
      INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
      VALUES($1,$2,$3,1,$4,$5)`, [publication, org, assistant, draft, owner]);
    await db.pool.query('UPDATE chatbot_assistants SET published_revision_id=$1, revision=2 WHERE id=$2', [publication, assistant]);
    await db.pool.query('INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES($1,$2,$3,$1,$1),($4,$2,$3,$4,$4)',
      [nick, org, 'zalo_personal', otherNick]);
    await db.pool.query('INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,config,principal_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [bot, org, assistant, 'Fixture duty bot', 'draft', {}, owner]);
    await db.pool.query('INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES($1,$2,$3)', [org, nick, bot]);
    await db.pool.query(`
      INSERT INTO chatbot_sessions(id,org_id,principal_id,assistant_id,title)
      VALUES($1,$3,$4,$6,'Owned'),($2,$3,$5,$6,'Private')`, [ownSession, foreignSession, org, owner, colleague, assistant]);
    await db.pool.query(`
      INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,revision_id,bot_id,bot_revision,account_id,
        thread_id,session_id,mode,permission,trigger_ids,decision,created_at)
      VALUES($1,$4,$5,'customer',$7,$8,$9,1,$10,$12,null,'draft','read_docs','[]','silent',now() - interval '1 minute'),
        ($2,$4,$5,'customer',$7,$8,$9,1,$11,$13,null,'draft','read_docs','[]','silent',now()),
        ($3,$4,$6,'owner',$7,$8,null,null,null,null,$14,'draft','read_docs','[]','silent',now())`,
    [run, otherRun, privateRun, org, owner, colleague, assistant, publication, bot, nick, otherNick, conversation, otherConversation, foreignSession]);
    await db.pool.query(`INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,revision_id,session_id,mode,permission,
      trigger_ids,input,text,decision) VALUES($1,$2,$3,'owner',$4,$5,$6,'draft','read_docs','[]','password=fixture-staff-secret','Fixture reply','reply')`,
    [ownSessionRun, org, owner, assistant, publication, ownSession]);
    await db.pool.query(`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
      VALUES($1,$2,'tool','recorded-tool','ok','{"output":"fixture-private-mcp-response"}')`, [org, ownSessionRun]);
    await db.pool.query(`
      INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
      VALUES($1,$2,'model','fixture','ok',$3)`, [org, run, {
      quota: { pool: 'bot', units: 1 }, request: { messages: { user: 1 }, content: 'fixture secret request' },
      response: { content: 'fixture secret response' },
    }]);
    await db.pool.query(`
      INSERT INTO chatbot_documents(id,org_id,title,assistant_id,account_id,created_by)
      VALUES($1,$3,'In scope document',$4,$5,$7),($2,$3,'Out of scope document',$8,$6,$7)`,
    [document, otherDocument, org, assistant, nick, otherNick, owner, otherAssistant]);
    for (const [documentId, versionId, chunkId, content] of [
      [document, version, chunk, 'Fixture visible document'], [otherDocument, otherVersion, otherChunk, 'Fixture unavailable document'],
    ]) {
      await db.pool.query(`INSERT INTO chatbot_document_versions(id,org_id,document_id,revision,filename,mime,content_hash,original,state,effective_from)
        VALUES($1,$2,$3,1,'fixture.md','text/plain',$1,$4,'published',now())`, [versionId, org, documentId, Buffer.from(content)]);
      await db.pool.query(`INSERT INTO chatbot_document_chunks(id,org_id,version_id,position,locator,text,words,heading_words)
        VALUES($1,$2,$3,0,'{"line":1}',$4,'{fixture}','{}')`, [chunkId, org, versionId, content]);
    }
    await db.pool.query('UPDATE chatbot_assistant_revisions SET payload=$1 WHERE id=$2', [{ ...draft, documentIds: [document] }, publication]);
    await db.pool.query(`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail) VALUES($1,$2,'retrieval','fixture','ok',$3)`,
      [org, run, { sources: [{ documentId: document, versionId: version, chunkId: chunk },
        { documentId: otherDocument, versionId: otherVersion, chunkId: otherChunk }] }]);
    await db.pool.query(`INSERT INTO app_settings(id,org_id,setting_key,value_plain,updated_at)
      VALUES($1,$2,'ai_openai_api_key','fixture-provider-key',now())`, [randomUUID(), org]);

    const token = await import('../src/modules/mcp-auth/workspace-tokens.js');
    issue = token.issueMcpToken;
    preview = token.previewMcpToken;
    restSecrets = (await import('../src/modules/mcp-auth/credential.js')).restSecrets;
    exchange = (await import('../src/modules/mcp-auth/routes.js')).createRestExchange(token.authenticateMcpPat);
    const { prisma } = await import('../src/shared/database/prisma-client.js');
    disconnect = () => prisma.$disconnect();
    ({ closeRedis } = await import('../src/shared/redis-client.js'));
    const { zaloPool } = await import('../src/modules/zalo/zalo-pool.js');
    poolGetApi = vi.spyOn(zaloPool, 'getApi').mockImplementation(() => ({}) as never);
    await app.register(jwt, { secret: randomUUID() });
    (await import('../src/modules/mcp-auth/approval-runtime.js')).mountWorkspaceApprovalRuntime(app);
    await app.register((await import('../src/modules/chatbot/engine/routes.js')).registerEngineRoutes);
    await app.register((await import('../src/modules/chatbot/catalog/routes.js')).registerCatalogRoutes);
    await app.register((await import('../src/modules/chatbot/routes.js')).registerBotRoutes);
    await app.register((await import('../src/modules/ai/ai-routes.js')).aiRoutes);
    await app.ready();
    const tokenValue = await signFixtureAccess(app, db.pool, owner, org);
    const actor = app.jwt.decode<{ id: string; orgId: string; tv: number; sid: string }>(tokenValue)!;
    const { signMcpWebProof, mcpWebProofCookie } = await import('../src/modules/mcp-auth/mcp-web-proof.js');
    webClaim = { authorization: 'Bearer ' + tokenValue,
      cookie: mcpWebProofCookie + '=' + signMcpWebProof(actor, new Date(Date.now() + 60_000)) };
  }, 240_000);

  afterAll(async () => {
    try {
      await app.close();
      poolGetApi?.mockRestore();
      await disconnect?.();
      await closeRedis?.();
    } finally {
      if (redis?.pid && redis.exitCode === null) {
        redis.kill('SIGTERM');
        await once(redis, 'exit');
      }
      if (directory) await rm(directory, { recursive: true, force: true });
      await db?.close();
      vi.unstubAllEnvs();
    }
  });

  async function token(toolGroups: string[], scope: string, accountIds: string[] = [], userId = owner,
    principalType: 'personal' | 'service' = 'personal') {
    const actor = { id: userId, orgId: org };
    const input = { label: toolGroups[0], scopes: [scope], toolGroups, zaloAccountIds: accountIds, principalType };
    const { selectionVersion } = await preview(actor, input, () => true);
    return (await issue(actor, { ...input, selectionVersion }, () => true)).secret;
  }
  async function call(secret: string, tool: string, method: HTTPMethods, route: string, payload?: object) {
    const url = '/api/v1' + route;
    const credentials = await exchange(secret, { method, url, tool, traceId: randomUUID() });
    expect(credentials?.crmToken, tool).toBeTruthy();
    return app.inject({ method, url, payload, headers: {
      'x-zalocrm-mcp-credential': credentials!.crmToken!, 'x-zalocrm-mcp-bridge': restSecrets.peer,
    } });
  }

  it('filters history before limit and aggregation and scopes both comparison runs', async () => {
    const secret = await token(['chatbot_history'], 'crm:read', [nick]);
    const runs = await call(secret, 'list_chatbot_runs', 'GET', '/chatbot/runs?limit=1');
    expect(runs.statusCode, runs.body).toBe(200);
    expect(runs.json()).toMatchObject({ items: [{ id: run, accountId: nick }], nextCursor: null });
    const stats = await call(secret, 'get_chatbot_stats', 'GET', '/chatbot/stats');
    expect(stats.json()).toMatchObject({ total: 1, silent: 1, modelCalls: 1 });
    const other = await call(secret, 'get_chatbot_run', 'GET', '/chatbot/runs/' + otherRun + '/summary');
    expect(other.statusCode).toBe(404);
    const compared = await call(secret, 'compare_chatbot_runs', 'GET', '/chatbot/runs/' + run + '/compare?otherRunId=' + otherRun);
    expect(compared.statusCode).toBe(404);
    const trace = await call(secret, 'get_chatbot_trace', 'GET', '/chatbot/runs/' + run + '/trace');
    expect(trace.json().steps.items[0]).not.toHaveProperty('request');
    expect(trace.json()).not.toHaveProperty('sources');
    const detailedTrace = await call(secret, 'get_chatbot_trace', 'GET', '/chatbot/runs/' + run + '/trace?includeIO=true');
    expect(detailedTrace.json().steps.items[0]).toMatchObject({ response: { status: 'redacted' } });
    expect(detailedTrace.body).not.toContain('fixture secret');
    const sources = await call(secret, 'get_chatbot_trace', 'GET', '/chatbot/runs/' + run + '/trace?includeSources=true&includeContent=true');
    expect(sources.json().sources.items).toEqual([
      expect.objectContaining({ documentId: document, versionId: version, text: 'Fixture visible document' }),
      { status: 'redacted' },
    ]);
  });

  it('keeps other assistants’ documents and colleagues’ sessions private', async () => {
    const knowledge = await token(['chatbot_knowledge'], 'crm:admin', [nick]);
    const listed = await call(knowledge, 'list_chatbot_documents', 'GET', '/chatbot/documents');
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toMatchObject({ items: [{ id: document }] });
    const versions = await call(knowledge, 'list_chatbot_document_versions', 'GET', '/chatbot/documents/' + otherDocument + '/versions');
    expect(versions.json()).toEqual({ items: [] });
    const sessions = await token(['chatbot_sessions'], 'crm:read');
    const own = await call(sessions, 'list_chatbot_session_messages', 'GET', '/chatbot/sessions/' + ownSession + '/messages');
    expect(own.json()).toMatchObject({ items: [{ id: ownSessionRun, input: '[redacted]', text: 'Fixture reply' }] });
    expect(own.body).not.toContain('fixture-private-mcp-response');
    expect(own.body).not.toContain('fixture-staff-secret');
    const foreign = await call(sessions, 'list_chatbot_session_messages', 'GET', '/chatbot/sessions/' + foreignSession + '/messages');
    expect(foreign.statusCode).toBe(404);
  });

  it('returns AI provider status and filters unselected nick sources before model calls', async () => {
    const settings = await token(['internal_ai_settings'], 'crm:admin');
    const providers = await call(settings, 'list_ai_providers', 'GET', '/ai/providers');
    expect(providers.statusCode, providers.body).toBe(200);
    expect(providers.json().find((item: { id: string }) => item.id === 'openai')).toEqual({
      id: 'openai', name: expect.any(String), hasKey: true,
    });
    const ai = await token(['internal_ai_conversation'], 'crm:write', [nick]);
    const out = await call(ai, 'suggest_ai_reply', 'POST', '/ai/suggest', { conversationId: otherConversation });
    expect(out.statusCode, out.body).toBe(404);
  });

  it('adds only authorized CRM appointments to a handoff and excludes unrelated contact activity', async () => {
    const member = randomUUID(), group = randomUUID(), contact = randomUUID(), child = randomUUID();
    const imported = randomUUID(), manual = randomUUID(), importedMessage = randomUUID();
    await db.pool.query('INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES($1,$2,$1,$3,now())',
      [group, org, { mcp: { access: true }, mcp_token: { create: true }, contact: { access: true } }]);
    await db.pool.query(`INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,password_changed_at,updated_at)
      VALUES($1,$2,'fixture','Handoff member','member',$3,now(),now())`, [member, org, group]);
    await db.pool.query(`INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission) VALUES($1,$2,$3,'read')`,
      [randomUUID(), nick, member]);
    await db.pool.query(`INSERT INTO contacts(id,org_id,full_name,next_appointment,updated_at)
      VALUES($1,$2,'Handoff contact',now()+interval '1 day',now())`, [contact, org]);
    await db.pool.query(`INSERT INTO contacts(id,org_id,parent_contact_id,full_name,updated_at)
      VALUES($1,$2,$3,'Linked contact outside member scope',now())`, [child, org, contact]);
    await db.pool.query(`INSERT INTO contact_access(id,org_id,contact_id,user_id,updated_at)
      VALUES($1,$2,$3,$4,now())`, [randomUUID(), org, contact, member]);
    await db.pool.query(`INSERT INTO friends(id,org_id,contact_id,zalo_account_id,zalo_uid_in_nick,last_interaction_at,updated_at)
      VALUES($1,$3,$4,$5,'handoff-native',now()-interval '5 days',now()),
      ($2,$3,$6,$5,'handoff-linked',now(),now())`, [randomUUID(), randomUUID(), org, contact, nick, child]);
    await db.pool.query(`INSERT INTO messages(id,conversation_id,sender_type,content,sent_at)
      VALUES($1,$2,'contact','Fixture imported appointment',now())`, [importedMessage, otherConversation]);
    await db.pool.query(`INSERT INTO appointments(id,org_id,contact_id,appointment_date,location,source,zalo_message_id)
      VALUES($1,$3,$4,now()+interval '1 day','Outside nick venue','zalo',$5),
      ($2,$3,$4,now()+interval '2 days','Manual CRM venue','manual',null)`, [imported, manual, org, contact, importedMessage]);
    const route = '/ai/sales-handoff-message';
    const body = { contactId: contact, targetZaloAccountId: nick, targetUserId: owner };
    const scoped = await token(['internal_ai_conversation'], 'crm:write', [nick]);
    const limited = await token(['internal_ai_conversation'], 'crm:write', [nick], member);
    const handoff = (secret: string) => call(secret, 'draft_ai_sales_handoff', 'POST', route, body);
    const ownerDraft = await handoff(scoped);
    expect(ownerDraft.statusCode, ownerDraft.body).toBe(200);
    expect(ownerDraft.json().content).toContain('Manual CRM venue');
    expect(ownerDraft.json().content).not.toContain('Outside nick venue');
    const memberDraft = await handoff(limited);
    expect(memberDraft.statusCode, memberDraft.body).toBe(200);
    expect(memberDraft.json().content).not.toContain('lịch hẹn');
    expect(memberDraft.json().content).toContain('5 ngày');
    await db.pool.query('DELETE FROM appointments WHERE id=$1', [manual]);
    expect((await handoff(scoped)).json().content).not.toContain('lịch hẹn');
    const web = await app.inject({ method: 'POST', url: '/api/v1' + route, payload: body, headers: webClaim });
    expect(web.statusCode, web.body).toBe(200);
    expect(web.json().content).toContain('Outside nick venue');
  });

  it('keeps AI-proposed tag changes in CRM and applies selected scalar fields through PAT', async () => {
    const contactId = randomUUID(), messageId = randomUUID(), thread = randomUUID();
    await db.pool.query(`INSERT INTO contacts(id,org_id,full_name,updated_at) VALUES($1,$2,'Original',now())`, [contactId, org]);
    await db.pool.query(`INSERT INTO conversations(id,org_id,zalo_account_id,contact_id,external_thread_id)
      VALUES($1,$2,$3,$4,'ai-suggestion')`, [thread, org, nick, contactId]);
    await db.pool.query(`INSERT INTO messages(id,conversation_id,sender_type,content,metadata,sent_at)
      VALUES($1,$2,'ai_assistant','Fixture suggestion',$3,now())`, [messageId, thread, {
      extracted: { fullName: 'Updated name', tags: ['fixture-ai-tag'] },
    }]);
    const automation = vi.spyOn(await import('../src/shared/ee-registry/automation.js'), 'onTagAdded');
    const secret = await token(['internal_ai_conversation'], 'crm:write', [nick]);
    const path = '/contacts/' + contactId + '/apply-ai-suggestion';
    const scalar = { field: 'fullName', value: 'Updated name' };
    try {
      const denied = await call(secret, 'apply_ai_suggestion', 'PATCH', path, {
        messageId, acceptedFields: [scalar, { field: 'tags', value: ['fixture-ai-tag'] }],
      });
      expect(denied.statusCode, denied.body).toBe(403);
      expect((await db.pool.query('SELECT full_name FROM contacts WHERE id=$1', [contactId])).rows)
        .toEqual([{ full_name: 'Original' }]);
      expect(automation).not.toHaveBeenCalled();
      const allowed = await call(secret, 'apply_ai_suggestion', 'PATCH', path, { messageId, acceptedFields: [scalar] });
      expect(allowed.statusCode, allowed.body).toBe(200);
      expect((await db.pool.query('SELECT full_name FROM contacts WHERE id=$1', [contactId])).rows)
        .toEqual([{ full_name: 'Updated name' }]);
      expect(automation).not.toHaveBeenCalled();
    } finally {
      automation.mockRestore();
    }
  });

  it('checks the publication approver’s MCP access before exposing or executing a saved draft with CRM tools', async () => {
    const approver = randomUUID(), group = randomUUID();
    const approveGrants = { chatbot_publish: { access: true }, mcp_approval: { access: true } };
    await db.pool.query('INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES($1,$2,$1,$3,now())', [group, org, approveGrants]);
    await db.pool.query(`INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,password_changed_at,updated_at)
      VALUES($1,$2,'fixture','Publication reviewer','member',$3,now(),now())`, [approver, org, group]);
    const authorized = await signFixtureAccess(app, db.pool, approver, org);
    const claim = app.jwt.decode<{ id: string; orgId: string; tv: number; sid: string }>(authorized)!;
    const { signMcpWebProof, mcpWebProofCookie } = await import('../src/modules/mcp-auth/mcp-web-proof.js');
    const headers = { authorization: 'Bearer ' + authorized,
      cookie: mcpWebProofCookie + '=' + signMcpWebProof(claim, new Date(Date.now() + 60_000)) };
    const service = await token(['chatbot_assistants_manage'], 'crm:admin', [], owner, 'service');
    const created = await call(service, 'create_chatbot_assistant', 'POST', '/chatbot/assistants', {
      name: 'Assistant requiring MCP access', provider: 'openai', model: 'gpt-4.1', toolAllowlist: ['search_contacts'],
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id;
    const proposal = await call(service, 'publish_chatbot_assistant', 'POST', '/chatbot/assistants/' + id + '/publish', {
      expectedRevision: 1, confirmPublish: true,
    });
    expect(proposal.statusCode, proposal.body).toBe(202);
    const url = '/api/v1/settings/mcp/approvals/' + proposal.json().operationId;
    expect((await app.inject({ method: 'GET', url, headers })).statusCode).toBe(404);
    await db.pool.query('UPDATE permission_groups SET grants=$1 WHERE id=$2', [{ ...approveGrants, mcp: { access: true } }, group]);
    const available = await app.inject({ method: 'GET', url, headers });
    expect(available.statusCode, available.body).toBe(200);
    expect(available.json().preview.details.tools).toEqual(['search_contacts']);
    const approved = await app.inject({ method: 'POST', url: url + '/approve', headers, payload: {
      expectedVersion: available.json().expectedVersion,
    } });
    expect(approved.json()).toMatchObject({ status: 'success' });
  });

  it('updates safe saved configuration and keeps credentials in CRM', async () => {
    const id = 'org-' + randomUUID();
    await db.pool.query(`INSERT INTO chatbot_mcp_connections(id,org_id,name,endpoint,read_only_tools,enabled)
      VALUES($1,$2,'Fixture connection','https://configured.example.invalid/mcp','{lookup}',false)`, [id, org]);
    const connection = await token(['chatbot_mcp_connections'], 'crm:admin');
    const path = '/chatbot/mcp-connections/' + id;
    const update = await call(connection, 'update_chatbot_mcp_connection', 'PATCH', path,
      { expectedRevision: 1, name: 'Renamed', readOnlyTools: ['lookup_v2'] });
    expect(update.statusCode, update.body).toBe(200);
    expect(update.json()).toMatchObject({ id, name: 'Renamed', revision: 2, readOnlyTools: ['lookup_v2'] });
    expect(update.body).not.toContain('configured.example.invalid');
    const blocked = await call(connection, 'update_chatbot_mcp_connection', 'PATCH', path,
      { expectedRevision: 2, url: 'https://different.example.invalid/mcp' });
    expect(blocked.statusCode).toBe(403);
    const listing = await call(connection, 'list_chatbot_mcp_connections', 'GET', '/chatbot/mcp-connections');
    expect(listing.json()).toMatchObject({ connections: [{ id, name: 'Renamed', revision: 2 }] });
    expect(listing.body).not.toContain('configured.example.invalid');
  });

  it('replays in the selected nick and cancels a pending operation when PAT rollout is disabled', async () => {
    const worker = await import('../src/modules/chatbot/engine/replay-operations.js');
    const model = await import('../src/modules/ai/providers/openai-compat.js');
    const response = '{"decision":"reply","text":"Xin chào bạn!"}';
    const turn = vi.spyOn(model, 'openaiTurn').mockResolvedValue({
      text: response, message: { role: 'assistant', content: response }, calls: [], model: 'gpt-4.1',
      usage: { total_tokens: 20 },
    });
    const secret = await token(['chatbot_replay'], 'crm:write', [nick]);
    const read = await token(['chatbot_history'], 'crm:read', [nick]);
    const replay = (id: string, key: string) => call(secret, 'start_chatbot_replay', 'POST',
      '/chatbot/runs/' + id + '/replay-operations', { revision: 'current', idempotencyKey: key });
    const poll = (id: string) => call(read, 'get_chatbot_replay_operation', 'GET', '/chatbot/replay-operations/' + id);
    await db.pool.query('UPDATE chatbot_runs SET input=$1 WHERE id=$2', ['Xin chào', run]);
    try {
      expect((await replay(otherRun, 'outside')).statusCode).toBe(404);
      const accepted = await replay(run, 'valid-replay');
      expect(accepted.statusCode, accepted.body).toBe(202);
      const id = accepted.json().operationId;
      expect((await replay(run, 'valid-replay')).json().operationId).toBe(id);
      expect(await worker.processReplayOperation(org)).toBe(true);
      const completed = await poll(id);
      expect(completed.json()).toMatchObject({ status: 'completed', result: { decision: 'reply', revisionId: publication } });
      expect(turn).toHaveBeenCalledTimes(1);

      const next = await replay(run, 'disabled-rollout');
      expect(next.statusCode, next.body).toBe(202);
      vi.stubEnv('MCP_PAT_ASSISTANT_ENABLED', 'false');
      expect(await worker.processReplayOperation(org)).toBe(true);
      vi.stubEnv('MCP_PAT_ASSISTANT_ENABLED', 'true');
      expect((await poll(next.json().operationId)).json()).toMatchObject({ status: 'failed', errorCode: 'MCP_CONNECTION_REVOKED' });
      expect(turn).toHaveBeenCalledTimes(1);
      const draft = await token(['chatbot_draft_trial'], 'crm:admin', [nick]);
      const message = randomUUID();
      const { pinMessages } = await import('../src/modules/chatbot/engine/inputs.js');
      await db.pool.query(`INSERT INTO messages(id,conversation_id,sender_type,content,sent_at)
        VALUES($1,$2,'contact','Xin chào',now())`, [message, conversation]);
      await db.pool.query('UPDATE chatbot_runs SET trigger_ids=$1,pins=$2 WHERE id=$3',
        [JSON.stringify([message]), JSON.stringify(pinMessages([{ id: message, content: 'Xin chào', isDeleted: false }])), run]);
      const trial = await call(draft, 'start_chatbot_draft_trial', 'POST', '/chatbot/bots/' + bot + '/draft-replay-operations',
        { originRunId: run, expectedRevision: 2, idempotencyKey: 'draft-trial' });
      expect(trial.statusCode, trial.body).toBe(202);
      expect(await worker.processReplayOperation(org)).toBe(true);
      const result = await call(draft, 'get_chatbot_draft_trial', 'GET', '/chatbot/draft-replay-operations/' + trial.json().operationId);
      expect(result.json()).toMatchObject({ status: 'completed', result: { draftRevision: 2, decision: 'reply' } });
      const trace = await call(draft, 'get_chatbot_draft_trial_trace', 'GET', '/chatbot/draft-replay-runs/' + result.json().runId + '/trace');
      expect(trace.json()).toMatchObject({ kind: 'draft_trial', draftRevision: 2 });
      expect(turn).toHaveBeenCalledTimes(2);
      for (const table of ['chatbot_drafts', 'chatbot_deliveries', 'chatbot_operations', 'chatbot_assistance'])
        expect((await db.pool.query('SELECT count(*)::int count FROM ' + table + ' WHERE org_id=$1', [org])).rows).toEqual([{ count: 0 }]);
    } finally {
      vi.stubEnv('MCP_PAT_ASSISTANT_ENABLED', 'true');
      turn.mockRestore();
    }
  });

  it('requires an exact browser approval before enabling a bot and blocks publication while live', async () => {
    const scoped = await token(['chatbot_bots_manage'], 'crm:admin', [nick]);
    const unscoped = await token(['chatbot_bots_manage'], 'crm:admin', [otherNick]);
    const publishToken = await token(['chatbot_assistants_manage'], 'crm:admin');
    const enableRoute = '/chatbot/bots/' + bot + '/enable';
    const out = await call(unscoped, 'enable_chatbot_bot', 'POST', enableRoute, { expectedRevision: 1, confirmRisk: true });
    expect(out.statusCode).toBe(403);
    const enable = await call(scoped, 'enable_chatbot_bot', 'POST', enableRoute, { expectedRevision: 1, confirmRisk: true });
    expect(enable.statusCode, enable.body).toBe(202);
    const operationUrl = '/api/v1/settings/mcp/approvals/' + enable.json().operationId;
    const before = await db.pool.query('SELECT revision,enabled FROM chatbot_bots WHERE id=$1', [bot]);
    expect(before.rows).toEqual([{ revision: 1, enabled: false }]);
    const snapshot = await app.inject({ method: 'GET', url: operationUrl, headers: webClaim });
    expect(snapshot.statusCode, snapshot.body).toBe(200);
    expect(snapshot.json().preview.details).toMatchObject({ accountIds: [nick], revision: 1, mode: 'draft' });
    const approve = await app.inject({ method: 'POST', url: operationUrl + '/approve', headers: webClaim,
      payload: { expectedVersion: snapshot.json().expectedVersion } });
    expect(approve.json()).toMatchObject({ status: 'success' });
    expect((await db.pool.query('SELECT revision,enabled FROM chatbot_bots WHERE id=$1', [bot])).rows)
      .toEqual([{ revision: 2, enabled: true }]);
    const updateActive = await call(scoped, 'update_chatbot_bot', 'PATCH', '/chatbot/bots/' + bot, {
      expectedRevision: 2, name: 'Changed live bot',
    });
    expect(updateActive.statusCode).toBe(403);
    const live = await call(publishToken, 'publish_chatbot_assistant', 'POST', '/chatbot/assistants/' + assistant + '/publish',
      { expectedRevision: 2, confirmPublish: true });
    expect(live.statusCode).toBe(403);
    const isolated = await call(publishToken, 'publish_chatbot_assistant', 'POST', '/chatbot/assistants/' + otherAssistant + '/publish',
      { expectedRevision: 1, confirmPublish: true });
    expect(isolated.statusCode, isolated.body).toBe(202);
    const isolatedUrl = '/api/v1/settings/mcp/approvals/' + isolated.json().operationId;
    const draft = await app.inject({ method: 'GET', url: isolatedUrl, headers: webClaim });
    expect(draft.json().preview.details).toMatchObject({ revision: 1, nextRevision: 2, changedFields: expect.any(Array) });
    const publish = await app.inject({ method: 'POST', url: isolatedUrl + '/approve', headers: webClaim,
      payload: { expectedVersion: draft.json().expectedVersion } });
    expect(publish.json()).toMatchObject({ status: 'success' });
    expect((await db.pool.query('SELECT count(*)::int count FROM chatbot_deliveries WHERE org_id=$1', [org])).rows)
      .toEqual([{ count: 0 }]);
  });
});
