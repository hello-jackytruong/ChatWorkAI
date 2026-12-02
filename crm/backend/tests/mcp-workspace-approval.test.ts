import { createHash, randomUUID } from 'node:crypto';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { approvalDisposition } from '../src/modules/mcp-auth/approval-operation-policy.js';
import type { McpProvenance } from '../src/modules/mcp-auth/workspace-policy.js';
import type { PrincipalClaim } from '../src/modules/auth/current-principal.js';
import type { WorkspaceApprovalDispatch } from '../src/modules/mcp-auth/workspace-approvals.js';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { signFixtureAccess } from './auth-session-fixture.js';

const api = '/api/v1';
const chat = api + '/conversations/:id';
const settings = api + '/settings/mcp/approvals';

it('routes reviewed single effects through approval and blocks unsafe outgoing and destructive variants', () => {
  for (const path of ['/messages', '/sticker', '/link', '/attachments', '/card']) {
    expect(approvalDisposition('POST', chat + path)).toBe('approval');
  }
  expect(approvalDisposition('DELETE', api + '/media/trash/empty')).toBe('approval');
  for (const path of ['/forward', '/send-block', '/reactions', '/typing', '/touch-profile', '/messages/:id/undo']) {
    expect(approvalDisposition('POST', chat + path)).toBe('deny');
  }
  expect(approvalDisposition('POST', api + '/chat/send-handoff')).toBe('approval');
  for (const path of ['/media/:id/send', '/media/album/send',
    '/leads/stuck/send-template', '/chatbot/drafts/:id/approve', '/zalo-accounts/bulk-action',
    '/users/bulk-assign', '/zalo-accounts/:id/groups/:id/disperse']) {
    expect(approvalDisposition('POST', api + path)).toBe('deny');
  }
  expect(approvalDisposition('DELETE', api + '/contacts/:id')).toBe('deny');
  expect(approvalDisposition('POST', api + '/contacts/:id/notes')).toBe('allow');
  expect(approvalDisposition('GET', chat + '/messages')).toBe('allow');
});

describe.runIf(process.env.CHATBOT_DB_TEST === '1' || process.env.MCP_OAUTH_E2E === '1')('durable MCP workspace approvals', () => {
  const orgId = randomUUID(), actorId = randomUUID(), sameOrgOwner = randomUUID();
  const otherOrg = randomUUID(), otherOrgOwner = randomUUID(), noApproval = randomUUID();
  const accountId = randomUUID(), conversationId = randomUUID();
  const url = api + '/conversations/' + conversationId + '/messages';
  const connectionId = randomUUID();
  const provenance: McpProvenance = { orgId, actorId, source: 'oauth', connectionId, generation: 0, tv: 0, tool: 'send_message' };
  const app = Fastify();
  let database: Awaited<ReturnType<typeof createChatbotDb>>;
  let db: typeof import('../src/shared/database/prisma-client.js').prisma;
  let actorAuth: string, wrongActorAuth: string, otherOrgAuth: string, noApprovalAuth: string;
  let dispatch: typeof import('../src/modules/mcp-auth/workspace-approvals.js').guardWorkspaceApproval;
  let runEffect: (input: WorkspaceApprovalDispatch) => Promise<{ statusCode: number }>;
  let runtimeDispatch: (input: WorkspaceApprovalDispatch) => Promise<{ statusCode: number }>;
  let updatePolicy: typeof import('../src/modules/mcp-auth/workspace-policy.js').updateMcpWorkspacePolicy;
  let lookup: typeof import('../src/modules/mcp-auth/workspace-approvals.js').readWorkspaceApprovalStatus;
  let beforeSdk: (() => Promise<void>) | undefined;
  const sdk = vi.fn();
  const fixtureProvenance = new Map<string, McpProvenance>();
  const proofCookies = new Map<string, string>();

  beforeAll(async () => {
    database = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', database.url);
    vi.stubEnv('APP_URL', 'https://crm.fixture.invalid');
    const modules = await Promise.all([
      import('../src/modules/mcp-auth/workspace-approvals.js'),
      import('../src/modules/mcp-auth/workspace-approval-routes.js'),
      import('../src/modules/mcp-auth/workspace-policy.js'),
      import('../src/shared/database/prisma-client.js'),
      import('../src/modules/mcp-auth/mcp-web-proof.js'),
    ]);
    dispatch = modules[0].guardWorkspaceApproval;
    lookup = modules[0].readWorkspaceApprovalStatus;
    updatePolicy = modules[2].updateMcpWorkspacePolicy;
    db = modules[3].prisma;
    const groupId = randomUUID();
    await database.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES ($1,$1,now()),($2,$2,now())', [orgId, otherOrg]);
    await database.pool.query('INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES ($1,$2,$1,$3,now())',
      [groupId, orgId, JSON.stringify({ mcp: { access: true }, conversation: { access: true, edit: true } })]);
    await database.pool.query(`INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,updated_at)
      VALUES ($1,$5,'test',$1,'owner',NULL,now()),($2,$5,'test',$2,'admin',NULL,now()),
      ($3,$6,'test',$3,'owner',NULL,now()),($4,$5,'test',$4,'member',$7,now())`,
    [actorId, sameOrgOwner, otherOrgOwner, noApproval, orgId, otherOrg, groupId]);
    await database.pool.query('INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES ($1,$2,$3)', [accountId, orgId, actorId]);
    await database.pool.query(`INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id,group_name,"threadType")
      VALUES ($1,$2,$3,'remote-group','Fixture recipient','group')`, [conversationId, orgId, accountId]);
    for (const id of [connectionId, randomUUID()]) {
      await database.pool.query(`INSERT INTO mcp_oauth_connections(id,org_id,user_id,issuer,grant_id,client_id,scopes,status,updated_at)
        VALUES ($1,$2,$3,'https://fixture.invalid',$1,'fixture',ARRAY['crm:read','crm:write'],'active',now())`, [id, orgId, actorId]);
      fixtureProvenance.set(id, { ...provenance, connectionId: id });
    }
    await database.pool.query(`INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission)
      VALUES ($1,$2,$3,'chat')`, [randomUUID(), accountId, noApproval]);
    await app.register(jwt, { secret: 'mcp-approval-test' });
    await app.register(multipart);
    const dependencies = {
      authorize: (value: McpProvenance) => modules[2].authorizeMcpDispatch(value),
      dispatch: (input: WorkspaceApprovalDispatch) => runtimeDispatch(input),
    };
    const preHandler = async (request: FastifyRequest, reply: FastifyReply) => {
      const key = request.headers['x-fixture-key'];
      if (typeof key !== 'string' || !fixtureProvenance.has(key)) return reply.code(401).send();
      request.mcpProvenance = fixtureProvenance.get(key);
      await dispatch(request, reply, dependencies);
    };
    const consume = async (request: FastifyRequest) => {
      const effect = await request.mcpApprovalBeforeEffect?.({ accountId, threadId: 'remote-group', threadType: 1 });
      await beforeSdk?.();
      await effect?.assertCurrent();
      await sdk(request.mcpApprovalAttachment ?? request.body);
      await effect?.complete('success');
      return { ok: true };
    };
    app.post(chat.replace(':id', ':conversationId') + '/messages', { preHandler }, consume);
    app.post(chat + '/attachments', { preHandler }, consume);
    app.post(chat + '/card', { preHandler }, consume);
    app.post(api + '/chat/send-handoff', { preHandler }, async request => {
      const threadId = request.mcpApprovalHandoff?.threadId;
      const effect = threadId && await request.mcpApprovalBeforeEffect?.({ accountId, threadId, threadType: 0 });
      await sdk(threadId);
      if (effect) await effect.complete('success');
      return { ok: true };
    });
    app.delete(api + '/media/trash/empty', { preHandler }, async request => {
      await request.mcpApprovalBeforeEffect?.(undefined, async (tx, ids) => {
        await tx.mediaAsset.deleteMany({ where: { orgId, id: { in: ids } } });
      });
      return { ok: true };
    });
    modules[1].registerWorkspaceApprovalRoutes(app, dependencies);
    await app.ready();
    actorAuth = 'Bearer ' + await signFixtureAccess(app, database.pool, actorId, orgId);
    wrongActorAuth = 'Bearer ' + await signFixtureAccess(app, database.pool, sameOrgOwner, orgId);
    otherOrgAuth = 'Bearer ' + await signFixtureAccess(app, database.pool, otherOrgOwner, otherOrg);
    noApprovalAuth = 'Bearer ' + await signFixtureAccess(app, database.pool, noApproval, orgId);
    for (const authorization of [actorAuth, wrongActorAuth, otherOrgAuth, noApprovalAuth]) {
      const claim = app.jwt.decode<PrincipalClaim>(authorization.slice('Bearer '.length))!;
      const proof = modules[4].signMcpWebProof(claim, new Date(Date.now() + 15 * 60_000));
      proofCookies.set(authorization, 'zcrm_mcp_web_proof=' + proof);
    }
    runEffect = async input => {
      const marker = randomUUID();
      fixtureProvenance.set(marker, { ...input.provenance, approvalId: input.id });
      try {
        return await app.inject({ method: input.method, url: input.url, payload: input.payload, headers: { 'x-fixture-key': marker } });
      } finally {
        fixtureProvenance.delete(marker);
      }
    };
    runtimeDispatch = runEffect;
  }, 150000);

  afterAll(async () => {
    await app.close();
    await db?.$disconnect();
    await database?.close();
    vi.unstubAllEnvs();
  });

  async function stage(content: string, echoId: string = randomUUID(), key = connectionId) {
    return app.inject({ method: 'POST', url, headers: { 'x-fixture-key': key },
      payload: { content, confirm: true, echoId } });
  }

  const webHeaders = (authorization: string) => ({ authorization, cookie: proofCookies.get(authorization)! });
  const preview = (id: string, authorization = actorAuth) =>
    app.inject({ method: 'GET', url: settings + '/' + id, headers: webHeaders(authorization) });
  const approve = (id: string, expectedVersion: string, authorization = actorAuth) =>
    app.inject({ method: 'POST', url: settings + '/' + id + '/approve', payload: { expectedVersion }, headers: webHeaders(authorization) });

  it('keeps intent separate from authority, binds repeat requests, and claims an effect once across concurrent approvals', async () => {
    sdk.mockReset();
    const echoId = randomUUID();
    const response = await stage('A private fixture message', echoId);
    expect(response.statusCode).toBe(202);
    const { approvalId, operationId, approvalUrl } = response.json();
    expect(response.json()).toMatchObject({ status: 'approval_required' });
    expect(operationId).toBe(approvalId);
    expect(approvalUrl).toBe('https://crm.fixture.invalid/settings/dev/mcp?tab=approvals&approvalId=' + approvalId);
    expect(sdk).not.toHaveBeenCalled();
    expect((await stage('A private fixture message', echoId)).json().approvalId).toBe(approvalId);
    expect((await stage('Changed text', echoId)).statusCode).toBe(409);
    expect((await stage('A private fixture message', echoId, [...fixtureProvenance.keys()][1])).json().approvalId).not.toBe(approvalId);
    expect((await preview(approvalId, wrongActorAuth)).statusCode).toBe(404);
    expect((await preview(approvalId, otherOrgAuth)).statusCode).toBe(404);
    expect((await preview(approvalId, noApprovalAuth)).statusCode).toBe(404);
    const details = (await preview(approvalId)).json();
    expect(details).toMatchObject({ canDecide: true, preview: { recipient: 'Fixture recipient', text: 'A private fixture message' } });
    const bareSession = await app.inject({ method: 'POST', url: settings + '/' + approvalId + '/approve',
      payload: { expectedVersion: details.expectedVersion }, headers: { authorization: actorAuth } });
    expect(bareSession.statusCode).toBe(403);
    const otherSessionCookie = await app.inject({ method: 'GET', url: settings + '/' + approvalId,
      headers: { authorization: actorAuth, cookie: proofCookies.get(wrongActorAuth)! } });
    expect(otherSessionCookie.statusCode).toBe(403);
    expect((await approve(approvalId, 'attacker-guess')).statusCode).toBe(409);
    const results = await Promise.all([approve(approvalId, details.expectedVersion), approve(approvalId, details.expectedVersion)]);
    expect(results.map(result => result.statusCode)).toEqual([200, 200]);
    expect(sdk).toHaveBeenCalledExactlyOnceWith({ content: 'A private fixture message', echoId: approvalId });
    expect((await preview(approvalId)).json()).toMatchObject({ status: 'success', preview: null });
    expect(await lookup(provenance, approvalId)).toMatchObject({ approvalId, status: 'success' });
    expect(await lookup(provenance, approvalId)).not.toHaveProperty('preview');
    await expect(lookup({ ...provenance, generation: 1 }, approvalId)).rejects.toMatchObject({ statusCode: 404 });
    const stored = await database.pool.query('SELECT payload,preview FROM mcp_workspace_approvals WHERE id=$1', [approvalId]);
    expect(stored.rows).toEqual([{ payload: null, preview: null }]);
    expect((await stage('A private fixture message', echoId)).json()).toMatchObject({ approvalId, status: 'success' });
  });

  it('marks an expired approval and a changed recipient without calling the SDK', async () => {
    sdk.mockReset();
    const one = (await stage('Expired')).json().approvalId;
    const original = (await preview(one)).json().expectedVersion;
    await database.pool.query("UPDATE mcp_workspace_approvals SET expires_at=now()-interval '1 minute' WHERE id=$1", [one]);
    expect((await approve(one, original)).json()).toMatchObject({ status: 'expired', preview: null });

    const two = (await stage('Changed resource')).json().approvalId;
    const version = (await preview(two)).json().expectedVersion;
    await database.pool.query("UPDATE conversations SET group_name='Changed recipient' WHERE id=$1", [conversationId]);
    expect((await approve(two, version)).json()).toMatchObject({ status: 'denied', reason: 'resource_changed' });
    expect(sdk).not.toHaveBeenCalled();
  });

  it('rechecks pause between the web claim and the endpoint effect', async () => {
    sdk.mockReset();
    const id = (await stage('Pause before SDK')).json().approvalId;
    const version = (await preview(id)).json().expectedVersion;
    beforeSdk = async () => {
      await updatePolicy({ orgId, id: actorId }, false, 0);
    };
    try {
      expect((await approve(id, version)).json()).toMatchObject({ status: 'denied' });
      expect(sdk).not.toHaveBeenCalled();
    } finally {
      await updatePolicy({ orgId, id: actorId }, true, 1);
      beforeSdk = undefined;
    }
  });

  it('reports an SDK timeout as unknown and keeps retry and later approval inert', async () => {
    sdk.mockReset().mockRejectedValueOnce(new Error('fixture SDK response lost after receiving the message'));
    const echoId = randomUUID();
    const { approvalId } = (await stage('Ambiguous delivery', echoId)).json();
    const { expectedVersion } = (await preview(approvalId)).json();
    expect((await approve(approvalId, expectedVersion)).json()).toMatchObject({ status: 'unknown', preview: null });
    expect((await approve(approvalId, expectedVersion)).json()).toMatchObject({ status: 'unknown' });
    expect((await stage('Ambiguous delivery', echoId)).json()).toMatchObject({ approvalId, status: 'unknown' });
    expect(sdk).toHaveBeenCalledTimes(1);
  });

  it('stages private bounded file bytes, displays only metadata, and sends precisely the approved file once', async () => {
    sdk.mockReset();
    const pdf = '%PDF-1.7\nIsolated fixture\n%%EOF';
    async function stageFile(name: string, contents: string) {
      const form = new FormData();
      form.append('file', new Blob([contents], { type: 'application/pdf' }), name);
      form.append('caption', 'Fixture caption');
      const attachment = new Response(form);
      return app.inject({
        method: 'POST', url: api + '/conversations/' + conversationId + '/attachments',
        headers: { 'x-fixture-key': connectionId, 'content-type': attachment.headers.get('content-type')! },
        payload: Buffer.from(await attachment.arrayBuffer()),
      });
    }
    expect((await stageFile('bad.pdf', 'not a PDF')).statusCode).toBe(400);
    const staged = await stageFile('guide.pdf', pdf);
    expect(staged.statusCode).toBe(202);
    const { approvalId } = staged.json();
    const details = (await preview(approvalId)).json();
    const metadata = { filename: 'guide.pdf', size: Buffer.byteLength(pdf), mimeType: 'application/pdf',
      sha256: createHash('sha256').update(pdf).digest('hex') };
    expect(details.preview).toMatchObject({ effect: 'send_attachment', text: 'Fixture caption', details: metadata });
    expect(details.preview.details).not.toHaveProperty('data');
    expect(sdk).not.toHaveBeenCalled();
    expect((await approve(approvalId, details.expectedVersion)).json()).toMatchObject({ status: 'success', preview: null });
    expect(sdk).toHaveBeenCalledExactlyOnceWith({ ...metadata, caption: 'Fixture caption', data: Buffer.from(pdf).toString('base64') });
  });

  it('refuses stale bulk deletion and commits only the reviewed bounded trash selection', async () => {
    const first = randomUUID(), second = randomUUID(), outside = randomUUID();
    await database.pool.query(`INSERT INTO media_assets(id,org_id,kind,name,owner_user_id,archived_at,updated_at)
      VALUES ($1,$4,'file','Fixture first',$6,now(),now()),($2,$4,'file','Fixture second',$6,now(),now()),
        ($3,$5,'file','Other tenant',$7,now(),now())`, [first, second, outside, orgId, otherOrg, actorId, otherOrgOwner]);
    const propose = () => app.inject({ method: 'DELETE', url: api + '/media/trash/empty',
      headers: { 'x-fixture-key': connectionId, 'idempotency-key': randomUUID() } });
    const { approvalId } = (await propose()).json();
    const old = (await preview(approvalId)).json();
    expect(old.preview.details.count).toBe(2);
    expect(old.preview.details.assetIds).toEqual(expect.arrayContaining([first, second]));
    await database.pool.query('UPDATE media_assets SET archived_at=NULL,updated_at=now() WHERE id=$1', [second]);
    expect((await approve(approvalId, old.expectedVersion)).json()).toMatchObject({ status: 'denied', reason: 'resource_changed' });
    const nextId = (await propose()).json().approvalId;
    const next = (await preview(nextId)).json();
    expect(next.preview.details).toMatchObject({ count: 1, assetIds: [first] });
    expect((await approve(nextId, next.expectedVersion)).json()).toMatchObject({ status: 'success' });
    const remaining = await database.pool.query('SELECT id FROM media_assets WHERE id=ANY($1::text[]) ORDER BY id', [[first, second, outside]]);
    expect(remaining.rows.map(row => row.id)).toEqual([second, outside].sort());
  });

  it('pins handoffs and cards to an existing same-nick friend and refuses recipient changes', async () => {
    sdk.mockReset();
    const contact = randomUUID(), friend = randomUUID(), recipientNick = randomUUID();
    await database.pool.query('INSERT INTO zalo_accounts(id,org_id,owner_user_id,zalo_uid,phone,display_name) VALUES ($1,$2,$3,$4,$5,$6)',
      [recipientNick, orgId, sameOrgOwner, '1001', '0987654321', 'Fixture teammate nick']);
    await database.pool.query('INSERT INTO contacts(id,org_id,phone_normalized,updated_at) VALUES ($1,$2,$3,now())',
      [contact, orgId, '84987654321']);
    await database.pool.query(`INSERT INTO friends(id,org_id,contact_id,zalo_account_id,zalo_uid_in_nick,zalo_display_name,relationship_kind,updated_at)
      VALUES ($1,$2,$3,$4,'123456789','Fixture friend','friend',now())`, [friend, orgId, contact, accountId]);
    const request = (path: string, payload: Record<string, string>) =>
      app.inject({ method: 'POST', url: path, payload, headers: { 'x-fixture-key': connectionId } });
    const handoff = await request(api + '/chat/send-handoff', {
      senderZaloAccountId: accountId, targetUserId: sameOrgOwner, content: 'Fixture handoff',
    });
    expect(handoff.statusCode).toBe(202);
    const handoffId = handoff.json().approvalId;
    const handoffPreview = (await preview(handoffId)).json();
    expect(handoffPreview.preview).toMatchObject({ effect: 'send_handoff', text: 'Fixture handoff',
      details: { recipientNick: 'Fixture teammate nick' } });
    expect((await approve(handoffId, handoffPreview.expectedVersion)).json()).toMatchObject({ status: 'success' });
    expect(sdk).toHaveBeenCalledExactlyOnceWith('123456789');

    const card = await request(api + '/conversations/' + conversationId + '/card', { contactId: '123456789' });
    expect(card.statusCode).toBe(202);
    const cardId = card.json().approvalId;
    const cardPreview = (await preview(cardId)).json();
    expect(cardPreview.preview).toMatchObject({ effect: 'send_contact_card', details: { sharedContact: 'Fixture friend' } });
    await database.pool.query("UPDATE friends SET relationship_kind='stranger',removed_at=now() WHERE id=$1", [friend]);
    expect((await approve(cardId, cardPreview.expectedVersion)).json()).toMatchObject({ status: 'denied', reason: 'resource_changed' });
    expect(sdk).toHaveBeenCalledTimes(1);
  });

  it('allows an independently granted CRM actor to approve a workflow with both actors scoped to the nick', async () => {
    sdk.mockReset();
    const worker = randomUUID();
    fixtureProvenance.set(worker, { orgId, actorId, source: 'worker', clientId: 'fixture-workflow', tv: 0, tool: 'send_message' });
    const { approvalId } = (await stage('Workflow intent', randomUUID(), worker)).json();
    expect((await preview(approvalId, wrongActorAuth)).statusCode).toBe(404);
    await database.pool.query(`INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission)
      VALUES ($1,$2,$3,'chat')`, [randomUUID(), accountId, sameOrgOwner]);
    expect((await preview(approvalId, noApprovalAuth)).statusCode).toBe(404);
    const seen = (await preview(approvalId, wrongActorAuth)).json();
    expect(seen.canDecide).toBe(true);
    expect((await approve(approvalId, seen.expectedVersion, wrongActorAuth)).json()).toMatchObject({
      status: 'success', approvedBy: sameOrgOwner,
    });
    expect(sdk).toHaveBeenCalledTimes(1);
  });

  it('erases rejected intent and rejects a revoked connection before dispatch', async () => {
    sdk.mockReset();
    const id = (await stage('Reject fixture')).json().approvalId;
    const rejected = await app.inject({ method: 'POST', url: settings + '/' + id + '/reject', headers: webHeaders(actorAuth) });
    expect(rejected.json()).toMatchObject({ status: 'rejected', preview: null });
    const alternate = [...fixtureProvenance.keys()][1];
    const revoke = (await stage('Revoke fixture', randomUUID(), alternate)).json().approvalId;
    const before = (await preview(revoke)).json();
    await database.pool.query('UPDATE mcp_oauth_connections SET revoked_at=now(), generation=generation+1 WHERE id=$1', [alternate]);
    expect((await approve(revoke, before.expectedVersion)).json()).toMatchObject({ status: 'denied', reason: 'authorization_changed' });
    expect(sdk).not.toHaveBeenCalled();
  });
});
