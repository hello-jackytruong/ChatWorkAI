import { randomUUID } from 'node:crypto';
import multipart from '@fastify/multipart';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { normalizeWriteInput, writeDisposition, writeHash } from '../src/modules/mcp-auth/write-operation-policy.js';
import { createChatbotDb } from './chatbot-db-fixture.js';

const api = '/api/v1';
const chat = api + '/conversations/:id';
const settings = api + '/settings/mcp/approvals';
const savedReports = api + '/saved-reports/';
const consumedNonces = new Set<string>();
vi.mock('../src/shared/redis-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/shared/redis-client.js')>(),
  getRedis: async () => ({ set: async (nonce: string) => consumedNonces.has(nonce) ? null : (consumedNonces.add(nonce), 'OK') }),
}));

it('runs supported direct writes and blocks unsafe outgoing and destructive variants', () => {
  for (const path of ['/messages', '/sticker', '/link', '/attachments', '/card']) {
    expect(writeDisposition('POST', chat + path)).toBe('direct');
  }
  expect(writeDisposition('DELETE', api + '/media/trash/empty')).toBe('direct');
  for (const path of ['/forward', '/send-block', '/reactions', '/typing', '/touch-profile', '/messages/:id/undo']) {
    expect(writeDisposition('POST', chat + path)).toBe('deny');
  }
  expect(writeDisposition('POST', api + '/chat/send-handoff')).toBe('direct');
  for (const path of ['/media/:id/send', '/media/album/send',
    '/leads/stuck/send-template', '/chatbot/drafts/:id/approve', '/zalo-accounts/bulk-action',
    '/users/bulk-assign', '/zalo-accounts/:id/groups/:id/disperse']) {
    expect(writeDisposition('POST', api + path)).toBe('deny');
  }
  expect(writeDisposition('DELETE', api + '/contacts/:id')).toBe('deny');
  expect(writeDisposition('POST', api + '/contacts/:id/notes')).toBe('allow');
  expect(writeDisposition('GET', chat + '/messages')).toBe('allow');
});

it('runs saved report deletion only for PAT provenance', () => {
  expect(writeDisposition('DELETE', savedReports + ':id', 'pat')).toBe('direct');
  for (const source of [undefined, 'oauth', 'stdio', 'worker', 'internal']) {
    expect(writeDisposition('DELETE', savedReports + ':id', source)).toBe('deny');
  }
  for (const payload of [undefined, {}]) expect(normalizeWriteInput(savedReports + ':id', payload)).toEqual({ payload: {} });
  for (const payload of [null, [], { confirm: true }, { reportId: 'other' }]) {
    expect(normalizeWriteInput(savedReports + ':id', payload)).toBeUndefined();
  }
});

describe.runIf(process.env.CHATBOT_DB_TEST === '1' || process.env.MCP_OAUTH_E2E === '1')('direct MCP writes', () => {
  const app = Fastify();
  const orgId = randomUUID(), actorId = randomUUID(), accountId = randomUUID(), conversationId = randomUUID();
  const connectionId = randomUUID(), otherActor = randomUUID(), otherConnection = randomUUID();
  const url = api + '/conversations/' + conversationId + '/messages';
  const attachmentUrl = api + '/conversations/' + conversationId + '/attachments';
  const sdk = vi.fn();
  let beforeEffect: (() => Promise<void>) | undefined;
  let database: Awaited<ReturnType<typeof createChatbotDb>>;
  let disconnect: () => Promise<void>;
  let headers: (path: string, opts?: { otherActor?: boolean; legacy?: boolean; key?: string; tool?: string; method?: string; pat?: string }) => Record<string, string>;
  let updatePolicy: typeof import('../src/modules/mcp-auth/workspace-policy.js').updateMcpWorkspacePolicy;

  beforeAll(async () => {
    database = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', database.url);
    vi.stubEnv('MCP_OAUTH_ENABLED', 'true');
    vi.stubEnv('MCP_PAT_ENABLED', 'true');
    vi.stubEnv('MCP_REPORTS_ENABLED', 'true');
    vi.stubEnv('MCP_APPROVALS_ENABLED', 'false'); // Prior deployment configurations have no effect.
    const group = randomUUID();
    await database.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES ($1,$1,now())', [orgId]);
    await database.pool.query('INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES($1,$2,$1,$3,now())',
      [group, orgId, { mcp: { access: true }, conversation: { access: true, edit: true } }]);
    await database.pool.query(`INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,password_changed_at,updated_at)
      VALUES ($1,$3,'test',$1,'owner',NULL,now(),now()),($2,$3,'test',$2,'member',$4,now(),now())`,
    [actorId, otherActor, orgId, group]);
    await database.pool.query('INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES ($1,$2,$3)', [accountId, orgId, actorId]);
    await database.pool.query(`INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id,group_name,"threadType")
      VALUES ($1,$2,$3,'remote-group','Fixture recipient','group')`, [conversationId, orgId, accountId]);
    for (const [id, userId] of [[connectionId, actorId], [otherConnection, otherActor]]) {
      await database.pool.query(`INSERT INTO mcp_oauth_connections(id,org_id,user_id,issuer,grant_id,client_id,scopes,status,updated_at)
        VALUES ($1,$2,$3,'https://fixture.invalid',$1,'fixture',ARRAY['crm:read','crm:write'],'active',now())`, [id, orgId, userId]);
    }
    const [{ mountWorkspaceWriteRuntime }, { authMiddleware }, { issueCredential, restSecrets }, { prisma }, policy] = await Promise.all([
      import('../src/modules/mcp-auth/write-runtime.js'), import('../src/modules/auth/auth-middleware.js'),
      import('../src/modules/mcp-auth/credential.js'), import('../src/shared/database/prisma-client.js'),
      import('../src/modules/mcp-auth/workspace-policy.js'),
    ]);
    disconnect = () => prisma.$disconnect();
    updatePolicy = policy.updateMcpWorkspacePolicy;
    headers = (path, opts = {}) => ({
      'x-zalocrm-mcp-bridge': restSecrets.peer,
      'x-zalocrm-mcp-credential': issueCredential(restSecrets.key, {
        id: opts.otherActor ? otherActor : actorId, orgId, role: opts.otherActor ? 'member' : 'owner', email: 'fixture@test.invalid', tv: 0,
      }, { method: opts.method ?? 'POST', url: path }, opts.pat ? 'pat' : 'human', opts.pat ?? 'fixture', {
        connectionId: opts.pat ?? (opts.otherActor ? otherConnection : connectionId), generation: 0, scope: 'crm:write', tool: opts.tool ?? 'send_message',
        ...(opts.legacy && { approvalId: randomUUID() }),
      }),
      ...(opts.key && { 'idempotency-key': opts.key }),
    });
    await app.register(multipart);
    mountWorkspaceWriteRuntime(app);
    for (const path of ['/messages', '/attachments']) {
      app.post(chat + path, { preHandler: authMiddleware }, async request => {
        const effect = await request.mcpWriteBeforeEffect!({ accountId, threadId: 'remote-group', threadType: 1 });
        await beforeEffect?.();
        await effect.assertCurrent();
        await sdk(request.mcpWriteAttachment ?? request.body);
        await effect.complete('success');
        return { ok: true };
      });
    }
    await app.register((await import('../src/modules/media/media-routes.js')).mediaRoutes);
    await app.register((await import('../src/modules/analytics/saved-report-routes.js')).savedReportRoutes);
    app.post(chat + '/forward', { preHandler: authMiddleware }, async () => { throw new Error('unexpected effect'); });
    await app.ready();
  }, 150_000);

  afterAll(async () => {
    await app.close();
    await disconnect?.();
    await database?.close();
    vi.unstubAllEnvs();
  });

  function send(content: string, echoId = randomUUID(), opts?: Parameters<typeof headers>[1]) {
    return app.inject({ method: 'POST', url, headers: headers(url, opts), payload: { content, echoId } });
  }

  it('returns native success on the first invocation and keeps send idempotent with concurrent retries', async () => {
    sdk.mockClear();
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    beforeEffect = async () => { entered(); await wait; };
    const key = randomUUID();
    const outcome = send('One intended message', key);
    try {
      await Promise.race([ready, outcome.then(r => { throw new Error(r.body); })]);
      const concurrent = await send('One intended message', key);
      expect(concurrent.statusCode, concurrent.body).toBe(409);
      expect(concurrent.json()).toMatchObject({ code: 'MCP_WRITE_IN_PROGRESS' });
      const changed = await send('Altered message', key);
      expect(changed.statusCode, changed.body).toBe(409);
      expect(changed.json()).toMatchObject({ code: 'MCP_WRITE_INPUT_CHANGED' });
    } finally {
      release();
      beforeEffect = undefined;
    }
    const response = await outcome;
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    const id = response.headers['x-mcp-operation-id'];
    expect(sdk).toHaveBeenCalledExactlyOnceWith({ content: 'One intended message', echoId: id });
    expect((await send('One intended message', key)).json()).toEqual({
      success: true, status: 'success', duplicate: true, operationId: id,
    });
    expect(sdk).toHaveBeenCalledTimes(1);
    expect((await database.pool.query('SELECT payload, preview FROM mcp_workspace_approvals WHERE id=$1', [id])).rows)
      .toEqual([{ payload: null, preview: null }]);
  });

  it('does not retry a write after the provider outcome becomes uncertain', async () => {
    sdk.mockClear().mockRejectedValueOnce(new Error('SDK transport disconnected'));
    const key = randomUUID();
    const result = await send('Unknown external effect', key);
    expect(result.statusCode, result.body).toBe(409);
    expect(result.json()).toMatchObject({ code: 'MCP_WRITE_OUTCOME_UNKNOWN', operationId: expect.any(String) });
    expect((await send('Unknown external effect', key)).json()).toEqual(result.json());
    expect(sdk).toHaveBeenCalledTimes(1);
  });

  it('does not send with an out-of-scope nick, an obsolete signed credential, or a blocked write', async () => {
    sdk.mockClear();
    expect((await send('Outside nick', randomUUID(), { otherActor: true })).statusCode).toBe(403);
    expect((await send('Obsolete credential', randomUUID(), { legacy: true })).statusCode).toBe(401);
    const forward = url.replace('/messages', '/forward');
    expect((await app.inject({ method: 'POST', url: forward, headers: headers(forward), payload: {} })).statusCode).toBe(403);
    expect(sdk).not.toHaveBeenCalled();
  });

  it('rechecks a paused workspace before any provider call', async () => {
    sdk.mockClear();
    beforeEffect = async () => { await updatePolicy({ id: actorId, orgId }, false, 0); };
    try {
      const result = await send('Pause before Zalo SDK');
      expect(result.statusCode, result.body).toBe(403);
      expect(sdk).not.toHaveBeenCalled();
    } finally {
      beforeEffect = undefined;
      await updatePolicy({ id: actorId, orgId }, true, 1);
    }
    expect((await send('Workspace enabled again')).statusCode).toBe(200);
  });

  it('accepts validated multipart data once and rejects unsupported input', async () => {
    sdk.mockClear();
    const data = Buffer.from('%PDF-1.4\nfixture');
    const boundary = 'mcp-test-boundary';
    const file = (name: string, type: string) => Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
      data, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const key = randomUUID();
    const upload = (name: string, type: string) => app.inject({
      method: 'POST', url: attachmentUrl, payload: file(name, type),
      headers: { ...headers(attachmentUrl, { key, tool: 'send_attachments' }), 'content-type': 'multipart/form-data; boundary=' + boundary },
    });
    expect((await upload('fixture.exe', 'application/octet-stream')).statusCode).toBe(400);
    const native = await upload('fixture.pdf', 'application/pdf');
    expect(native.statusCode, native.body).toBe(200);
    expect((await upload('fixture.pdf', 'application/pdf')).json()).toMatchObject({ duplicate: true });
    expect(sdk).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filename: 'fixture.pdf', data: data.toString('base64') }));
  });

  it('limits direct deletion in media trash and leaves new files intact on an idempotent retry', async () => {
    const visible = randomUUID(), privateAsset = randomUUID(), later = randomUUID();
    const add = (id: string, isPrivate: boolean) => database.pool.query(
      `INSERT INTO media_assets(id,org_id,kind,name,owner_user_id,source_is_private_nick,archived_at,updated_at)
       VALUES ($1,$2,'file',$1,$3,$4,now(),now())`, [id, orgId, actorId, isPrivate]);
    await add(visible, false);
    await add(privateAsset, true);
    const url = api + '/media/trash/empty';
    const key = randomUUID();
    const empty = () => app.inject({ method: 'DELETE', url, headers: headers(url, { method: 'DELETE', key, tool: 'empty_crm_media_trash' }) });
    const initial = await empty();
    expect(initial.statusCode, initial.body).toBe(200);
    expect(initial.json()).toEqual({ ok: true, deleted: 1, hasMore: false });
    await add(later, false);
    expect((await empty()).json()).toMatchObject({ duplicate: true });
    expect((await database.pool.query('SELECT id FROM media_assets WHERE org_id=$1 ORDER BY id', [orgId])).rows.map(row => row.id))
      .toEqual([privateAsset, later].sort());
  });

  it('deletes a saved report directly with an authorized PAT and rejects OAuth deletion', async () => {
    const { previewMcpToken, issueMcpToken } = await import('../src/modules/mcp-auth/workspace-tokens.js');
    const actor = { id: actorId, orgId };
    const selection = { label: 'Direct report deletion', principalType: 'personal' as const, scopes: ['crm:write'], toolGroups: ['reports_delete'], zaloAccountIds: [] };
    const { selectionVersion } = await previewMcpToken(actor, selection, () => true);
    const { token } = await issueMcpToken(actor, { ...selection, selectionVersion }, () => true);
    const id = randomUUID();
    await database.pool.query(`INSERT INTO saved_reports(id,org_id,name,type,created_by)
      VALUES ($1,$2,'Fixture report','conversion_funnel',$3)`, [id, orgId, actorId]);
    const url = savedReports + id;
    const options = { method: 'DELETE', key: randomUUID(), tool: 'delete_saved_report' };
    expect((await app.inject({ method: 'DELETE', url, headers: headers(url, options) })).statusCode).toBe(403);
    const remove = () => app.inject({ method: 'DELETE', url, headers: headers(url, { ...options, pat: token.id }) });
    const deleted = await remove();
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json()).toEqual({ success: true });
    expect((await remove()).json()).toMatchObject({ duplicate: true });
    expect((await database.pool.query('SELECT id FROM saved_reports WHERE id=$1', [id])).rowCount).toBe(0);
  });

  it('retires old approvals without reviving their payload or losing completed correlation keys', async () => {
    const orgReceipts = [randomUUID(), randomUUID()];
    const migration = await import('node:fs/promises').then(fs => fs.readFile(
      new URL('../prisma/migrations/20261203000500_retire_mcp_approvals/migration.sql', import.meta.url), 'utf8'));
    const oldContent = 'Historical write';
    const correlation = randomUUID();
    const oldHash = writeHash(['POST', url, 'send_message', { content: oldContent }]);
    const binding = writeHash(['oauth', connectionId, 0, null, 0, 'fixture', false]);
    for (const [index, id] of orgReceipts.entries()) {
      await database.pool.query(`INSERT INTO mcp_workspace_approvals(id,org_id,actor_id,source,binding_key,correlation_key,input_hash,
        provenance,method,url,operation,tool,scope,resource_version,target_id,preview,payload,status,expires_at,updated_at)
        VALUES($1,$2,$3,'oauth',$4,$5,$6,'{"fixture":true}','POST',$7,$8,'send_message','crm:write','fixture',$9,
          '{"fixture":true}','{"content":"old"}',$10,now()+interval '1 minute',now())`, [
        id, orgId, actorId, binding, writeHash(index ? oldHash : correlation), oldHash,
        url, chat + '/messages', conversationId, index ? 'success' : 'approval_required',
      ]);
    }
    const client = await database.pool.connect();
    try {
      await client.query(`CREATE ROLE mcp_retirement_fixture;
        GRANT SELECT,UPDATE ON mcp_workspace_approvals TO mcp_retirement_fixture;
        ALTER TABLE mcp_workspace_approvals ENABLE ROW LEVEL SECURITY;
        ALTER TABLE mcp_workspace_approvals FORCE ROW LEVEL SECURITY;
        SET ROLE mcp_retirement_fixture`);
      await client.query(migration);
    } finally {
      await client.query('ROLLBACK; RESET ROLE');
      client.release();
    }
    sdk.mockClear();
    expect((await send(oldContent, correlation)).json()).toEqual({ code: 'MCP_WRITE_PREVIOUS_REQUEST_CLOSED', operationId: orgReceipts[0] });
    const oldUnkeyed = await app.inject({ method: 'POST', url, headers: headers(url), payload: { content: oldContent } });
    expect(oldUnkeyed.json()).toEqual({ success: true, status: 'success', duplicate: true, operationId: orgReceipts[1] });
    expect((await app.inject({ url: api + '/mcp/approvals/' + orgReceipts[0] })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: settings + '/' + orgReceipts[0] + '/approve' })).statusCode).toBe(404);
    expect((await database.pool.query('SELECT status,payload,preview FROM mcp_workspace_approvals WHERE id=$1', [orgReceipts[0]])).rows)
      .toEqual([{ status: 'expired', payload: null, preview: null }]);
    expect((await database.pool.query('SELECT status FROM mcp_workspace_approvals WHERE id=$1', [orgReceipts[1]])).rows)
      .toEqual([{ status: 'success' }]);
    expect(sdk).not.toHaveBeenCalled();
  });
});
