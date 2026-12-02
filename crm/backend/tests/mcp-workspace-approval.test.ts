import { createHash, randomUUID } from 'node:crypto';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { approvalDisposition, normalizeApprovalInput } from '../src/modules/mcp-auth/approval-operation-policy.js';
import type { CredentialIdentity } from '../src/modules/mcp-auth/credential.js';
import type { McpProvenance } from '../src/modules/mcp-auth/workspace-policy.js';
import type { PrincipalClaim } from '../src/modules/auth/current-principal.js';
import type { WorkspaceApprovalDispatch } from '../src/modules/mcp-auth/workspace-approvals.js';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { injectFixtureStdio, signFixtureAccess } from './auth-session-fixture.js';

const api = '/api/v1';
const chat = api + '/conversations/:id';
const settings = api + '/settings/mcp/approvals';
const savedReports = api + '/saved-reports/';
const consumedNonces = new Set<string>();
vi.mock('../src/shared/redis-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/shared/redis-client.js')>(),
  getRedis: async () => ({ set: async (nonce: string) => consumedNonces.has(nonce) ? null : (consumedNonces.add(nonce), 'OK') }),
}));

const sendCard = vi.hoisted(() => vi.fn());
vi.mock('../src/shared/zalo-operations.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/shared/zalo-operations.js')>();
  return { ...actual, zaloOps: { ...actual.zaloOps, sendCard } };
});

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

it('reviews saved report deletion only for PAT provenance', () => {
  expect(approvalDisposition('DELETE', savedReports + ':id', 'pat')).toBe('approval');
  for (const source of [undefined, 'oauth', 'stdio', 'worker', 'internal']) {
    expect(approvalDisposition('DELETE', savedReports + ':id', source)).toBe('deny');
  }
  for (const payload of [undefined, {}]) expect(normalizeApprovalInput(savedReports + ':id', payload)).toEqual({ payload: {} });
  for (const payload of [null, [], { confirm: true }, { reportId: 'other' }]) {
    expect(normalizeApprovalInput(savedReports + ':id', payload)).toBeUndefined();
  }
});

describe.runIf(process.env.CHATBOT_DB_TEST === '1' || process.env.MCP_OAUTH_E2E === '1')('durable MCP workspace approvals', () => {
  const orgId = randomUUID(), actorId = randomUUID(), sameOrgOwner = randomUUID();
  const otherOrg = randomUUID(), otherOrgOwner = randomUUID(), noApproval = randomUUID();
  const accountId = randomUUID(), conversationId = randomUUID();
  const url = api + '/conversations/' + conversationId + '/messages';
  const connectionId = randomUUID();
  const provenance: McpProvenance = { orgId, actorId, source: 'oauth', connectionId, generation: 0, tv: 0, tool: 'send_message' };
  const app = Fastify();
  const reportApp = Fastify();
  let database: Awaited<ReturnType<typeof createChatbotDb>>;
  let db: typeof import('../src/shared/database/prisma-client.js').prisma;
  let actorAuth: string, wrongActorAuth: string, otherOrgAuth: string, noApprovalAuth: string;
  let dispatch: typeof import('../src/modules/mcp-auth/workspace-approvals.js').guardWorkspaceApproval;
  let runEffect: (input: WorkspaceApprovalDispatch) => Promise<{ statusCode: number }>;
  let runtimeDispatch: (input: WorkspaceApprovalDispatch) => Promise<{ statusCode: number }>;
  let updatePolicy: typeof import('../src/modules/mcp-auth/workspace-policy.js').updateMcpWorkspacePolicy;
  let lookup: typeof import('../src/modules/mcp-auth/workspace-approvals.js').readWorkspaceApprovalStatus;
  let beforeSdk: (() => Promise<void>) | undefined;
  let duringReportDispatch: (() => Promise<void>) | undefined;
  let signedCredential: (method: 'DELETE' | 'GET' | 'POST', url: string, tool: string,
    tokenId?: string, authorization?: string) => Record<string, string>;
  const sdk = vi.fn();
  const fixtureProvenance = new Map<string, McpProvenance>();
  const proofCookies = new Map<string, string>();

  beforeAll(async () => {
    database = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', database.url);
    vi.stubEnv('APP_URL', 'https://crm.fixture.invalid');
    vi.stubEnv('MCP_OAUTH_ENABLED', 'true');
    vi.stubEnv('MCP_PAT_ENABLED', 'true');
    vi.stubEnv('MCP_PAT_ISSUE_ENABLED', 'true');
    vi.stubEnv('MCP_APPROVALS_ENABLED', 'true');
    vi.stubEnv('MCP_REPORTS_ENABLED', 'true');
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
      [groupId, orgId, JSON.stringify({ mcp: { access: true }, conversation: { access: true, edit: true },
        engagement_score: { access: true }, mcp_token: { create: true } })]);
    await database.pool.query(`INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,password_changed_at,updated_at)
      VALUES ($1,$5,'test',$1,'owner',NULL,now(),now()),($2,$5,'test',$2,'admin',NULL,now(),now()),
      ($3,$6,'test',$3,'owner',NULL,now(),now()),($4,$5,'test',$4,'member',$7,now(),now())`,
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
    const [{ mountWorkspaceApprovalRuntime }, { mountMcpWorkspaceTokens }, { mountMcpStdioAuthorization },
      { savedReportRoutes }, { issueCredential, restSecrets }, { chatOperationsRoutes }, { chatRoutes }] = await Promise.all([
      import('../src/modules/mcp-auth/approval-runtime.js'), import('../src/modules/mcp-auth/workspace-token-routes.js'),
      import('../src/modules/mcp-auth/routes.js'), import('../src/modules/analytics/saved-report-routes.js'),
      import('../src/modules/mcp-auth/credential.js'), import('../src/modules/chat/chat-operations-routes.js'),
      import('../src/modules/chat/chat-routes.js'),
    ]);
    await reportApp.register(jwt, { secret: 'mcp-approval-test' });
    reportApp.addHook('onRoute', route => {
      if (route.method !== 'DELETE' || route.url !== savedReports + ':id') return;
      const preHandlers = Array.isArray(route.preHandler) ? route.preHandler : route.preHandler ? [route.preHandler] : [];
      route.preHandler = [...preHandlers, async request => {
        if (request.mcpApprovalBeforeEffect) await duringReportDispatch?.();
      }];
    });
    mountMcpStdioAuthorization(reportApp);
    mountWorkspaceApprovalRuntime(reportApp);
    mountMcpWorkspaceTokens(reportApp, { patEnabled: () => true, issuanceEnabled: () => true });
    await reportApp.register(savedReportRoutes);
    await reportApp.register(chatOperationsRoutes);
    await reportApp.register(chatRoutes);
    await reportApp.ready();
    signedCredential = (method, url, tool, tokenId, authorization = actorAuth) => {
      const { id, orgId, role, email, tv } = app.jwt.decode<CredentialIdentity>(authorization.slice('Bearer '.length))!;
      return {
        'x-zalocrm-mcp-bridge': restSecrets.peer,
        'x-zalocrm-mcp-credential': issueCredential(restSecrets.key, { id, orgId, role, email, tv }, { method, url },
          tokenId ? 'pat' : 'human', tokenId ?? 'fixture', {
            connectionId: tokenId ?? connectionId, generation: 0,
            scope: method === 'GET' ? 'crm:read' : 'crm:write', tool,
          }),
      };
    };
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
    await reportApp.close();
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

  async function createReport(owner = actorId, tenant = orgId) {
    const id = randomUUID();
    await database.pool.query(`INSERT INTO saved_reports(id,org_id,name,type,created_by)
      VALUES ($1,$2,'Fixture report','conversion_funnel',$3)`, [id, tenant, owner]);
    return id;
  }

  const reportPreview = (id: string, authorization = actorAuth) =>
    reportApp.inject({ method: 'GET', url: settings + '/' + id, headers: webHeaders(authorization) });
  const approveReport = (id: string, expectedVersion: string) =>
    reportApp.inject({ method: 'POST', url: settings + '/' + id + '/approve', payload: { expectedVersion }, headers: webHeaders(actorAuth) });
  async function issueToken(group = 'reports_delete', zaloAccountIds: string[] = [], authorization = actorAuth) {
    const url = api + '/settings/mcp/tokens';
    const payload = { label: 'Approval fixture', toolGroups: [group], scopes: ['crm:write'], zaloAccountIds };
    const preview = await reportApp.inject({ method: 'POST', url: url + '/preview', headers: { authorization }, payload });
    expect(preview.statusCode, preview.body).toBe(200);
    const issued = await reportApp.inject({ method: 'POST', url, headers: { authorization },
      payload: { ...payload, selectionVersion: preview.json().selectionVersion } });
    expect(issued.statusCode, issued.body).toBe(201);
    return issued.json().token.id as string;
  }
  const proposeReport = (reportId: string, tokenId: string, idempotencyKey: string, payload?: Record<string, unknown>) => {
    const url = savedReports + reportId;
    return reportApp.inject({ method: 'DELETE', url, payload,
      headers: { ...signedCredential('DELETE', url, 'delete_saved_report', tokenId), 'idempotency-key': idempotencyKey } });
  };

  it('previews one saved report and commits only one competing deletion', async () => {
    const tokenId = await issueToken();
    const reportId = await createReport();
    const otherOwner = await createReport(sameOrgOwner);
    const foreign = await createReport(otherOrgOwner, otherOrg);
    const key = randomUUID();
    const url = savedReports + reportId;
    expect((await reportApp.inject({ method: 'DELETE', url, headers: signedCredential('DELETE', url, 'delete_saved_report') })).statusCode).toBe(403);
    expect((await injectFixtureStdio(reportApp, actorAuth.slice('Bearer '.length), 'DELETE', url)).statusCode).toBe(403);
    expect((await proposeReport(foreign, tokenId, randomUUID())).statusCode).toBe(403);
    expect((await proposeReport(reportId, tokenId, key, { confirm: true })).statusCode).toBe(400);
    expect((await proposeReport(reportId, tokenId, key, { reportId: otherOwner })).statusCode).toBe(400);
    const queryUrl = url + '?reportId=' + otherOwner;
    expect((await reportApp.inject({ method: 'DELETE', url: queryUrl,
      headers: signedCredential('DELETE', queryUrl, 'delete_saved_report', tokenId) })).statusCode).toBe(400);
    const first = await proposeReport(reportId, tokenId, key);
    expect(first.statusCode, first.body).toBe(202);
    const firstId = first.json().operationId;
    expect((await proposeReport(reportId, tokenId, key)).json().operationId).toBe(firstId);
    const secondKey = randomUUID();
    const second = await proposeReport(reportId, tokenId, secondKey);
    expect(second.statusCode, second.body).toBe(202);
    const secondId = second.json().operationId;
    expect(secondId).not.toBe(firstId);
    expect((await reportPreview(firstId, wrongActorAuth)).statusCode).toBe(404);
    const one = (await reportPreview(firstId)).json();
    const two = (await reportPreview(secondId)).json();
    expect(one).toMatchObject({ canDecide: true, preview: { effect: 'delete_saved_report', recipient: 'Fixture report',
      details: { ownerId: actorId, owner: actorId, version: expect.any(String) } } });
    expect(one.preview.details).not.toHaveProperty('config');
    const statuses = await Promise.all([approveReport(firstId, one.expectedVersion), approveReport(secondId, two.expectedVersion)]);
    expect(statuses.filter(result => result.json().status === 'success')).toHaveLength(1);
    const winner = statuses.find(result => result.json().status === 'success')!.json().operationId;
    const statusUrl = api + '/mcp/approvals/' + winner;
    const status = await reportApp.inject({ method: 'GET', url: statusUrl,
      headers: signedCredential('GET', statusUrl, 'get_mcp_approval_status', tokenId) });
    expect(status.json()).toMatchObject({ status: 'success' });
    expect((await reportPreview(winner)).json()).toMatchObject({ status: 'success', preview: null });
    expect((await proposeReport(reportId, tokenId, winner === firstId ? key : secondKey)).json())
      .toMatchObject({ operationId: winner, status: 'success' });
    expect((await database.pool.query('SELECT id FROM saved_reports WHERE id=ANY($1)', [[reportId, otherOwner, foreign]]))
      .rows.map(row => row.id).sort()).toEqual([otherOwner, foreign].sort());
    expect((await reportApp.inject({ method: 'DELETE', url: savedReports + otherOwner, headers: { authorization: actorAuth } })).statusCode).toBe(200);
  });

  it('scopes a member PAT to reports the same member can delete in CRM', async () => {
    const tokenId = await issueToken('reports_delete', [], noApprovalAuth);
    const ownReport = await createReport(noApproval);
    const otherReport = await createReport();
    const browserDelete = (id: string) => reportApp.inject({ method: 'DELETE', url: savedReports + id, headers: { authorization: noApprovalAuth } });
    const propose = (id: string) => {
      const url = savedReports + id;
      return reportApp.inject({ method: 'DELETE', url, headers: signedCredential('DELETE', url, 'delete_saved_report', tokenId, noApprovalAuth) });
    };
    expect((await browserDelete(otherReport)).statusCode).toBe(404);
    expect((await propose(otherReport)).statusCode).toBe(403);
    const staged = await propose(ownReport);
    expect(staged.statusCode, staged.body).toBe(202);
    const { operationId } = staged.json();
    const approval = await reportPreview(operationId, noApprovalAuth);
    expect(approval.json()).toMatchObject({ canDecide: false, preview: { details: { ownerId: noApproval } } });
    const approveUrl = settings + '/' + operationId + '/approve';
    expect((await reportApp.inject({ method: 'POST', url: approveUrl, headers: webHeaders(noApprovalAuth),
      payload: { expectedVersion: approval.json().expectedVersion } })).statusCode).toBe(403);
    expect((await browserDelete(ownReport)).statusCode).toBe(200);
  });

  it('retains a saved report when its content or owner changes or the PAT is revoked before the effect', async () => {
    for (const change of ['report content', 'report owner', 'connection revocation']) {
      const tokenId = await issueToken();
      const reportId = await createReport();
      const { operationId } = (await proposeReport(reportId, tokenId, randomUUID())).json();
      const details = (await reportPreview(operationId)).json();
      expect(details.canDecide).toBe(true);
      let reachedDispatch = false;
      duringReportDispatch = async () => {
        reachedDispatch = true;
        if (change === 'report content') {
          await database.pool.query('UPDATE saved_reports SET config=$2 WHERE id=$1', [reportId, { changed: true }]);
        } else if (change === 'report owner') {
          await database.pool.query('UPDATE saved_reports SET created_by=$2 WHERE id=$1', [reportId, sameOrgOwner]);
        } else {
          const revoked = await reportApp.inject({ method: 'POST', url: api + '/settings/mcp/tokens/' + tokenId + '/revoke',
            headers: { authorization: actorAuth } });
          expect(revoked.statusCode, revoked.body).toBe(200);
        }
      };
      try {
        expect((await approveReport(operationId, details.expectedVersion)).json()).toMatchObject({ status: 'denied',
          reason: change === 'connection revocation' ? 'authorization_changed' : 'resource_changed' });
      } finally {
        duringReportDispatch = undefined;
      }
      expect(reachedDispatch).toBe(true);
      expect((await database.pool.query('SELECT id FROM saved_reports WHERE id=$1', [reportId])).rowCount).toBe(1);
    }
  });

  it('denies a pending report deletion when the Inbox expansion is disabled', async () => {
    const tokenId = await issueToken();
    const reportId = await createReport();
    const proposal = await proposeReport(reportId, tokenId, randomUUID());
    expect(proposal.statusCode, proposal.body).toBe(202);
    const { operationId } = proposal.json();
    const details = (await reportPreview(operationId)).json();
    expect(details.canDecide).toBe(true);
    vi.stubEnv('MCP_PAT_INBOX_ENABLED', 'false');
    try {
      expect((await approveReport(operationId, details.expectedVersion)).json()).toMatchObject({
        status: 'denied', reason: 'authorization_changed',
      });
      expect((await database.pool.query('SELECT id FROM saved_reports WHERE id=$1', [reportId])).rowCount).toBe(1);
    } finally {
      vi.stubEnv('MCP_PAT_INBOX_ENABLED', 'true');
    }
  });

  it('requires a same-nick Zalo friend UID and confirms a PAT contact card through the CRM route', async () => {
    const otherNick = randomUUID(), otherConversation = randomUUID(), contact = randomUUID(), friend = randomUUID();
    const ownUid = '500010001', otherUid = '500010002';
    const tokenId = await issueToken('inbox_send_card', [accountId]);
    await database.pool.query('INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES ($1,$2,$3)', [otherNick, orgId, actorId]);
    await database.pool.query(`INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id,"threadType")
      VALUES ($1,$2,$3,'500010003','user')`, [otherConversation, orgId, otherNick]);
    await database.pool.query('INSERT INTO contacts(id,org_id,updated_at) VALUES ($1,$2,now())', [contact, orgId]);
    await database.pool.query(`INSERT INTO friends(id,org_id,contact_id,zalo_account_id,zalo_uid_in_nick,zalo_display_name,relationship_kind,updated_at)
      VALUES ($1,$3,$4,$5,$7,'Same nick friend','friend',now()),($2,$3,$4,$6,$8,'Other nick friend','friend',now())`,
    [friend, randomUUID(), orgId, contact, accountId, otherNick, ownUid, otherUid]);
    sendCard.mockReset().mockImplementation(async (_nick, _thread, _type, _uid, assertCurrent) => {
      await assertCurrent();
      return { msgId: 'fixture-card-message' };
    });
    const propose = (id: string, contactId: string, key = randomUUID()) => {
      const url = api + '/conversations/' + id + '/card';
      return reportApp.inject({ method: 'POST', url, payload: { contactId },
        headers: { ...signedCredential('POST', url, 'send_contact_card', tokenId), 'idempotency-key': key } });
    };
    expect((await propose(conversationId, friend)).statusCode).toBe(400);
    expect((await propose(conversationId, contact)).statusCode).toBe(400);
    expect((await propose(conversationId, otherUid)).statusCode).toBe(403);
    expect((await propose(otherConversation, otherUid)).statusCode).toBe(403);
    const key = randomUUID();
    const staged = await propose(conversationId, ownUid, key);
    expect(staged.statusCode, staged.body).toBe(202);
    const { operationId } = staged.json();
    expect((await propose(conversationId, ownUid, key)).json().operationId).toBe(operationId);
    expect(sendCard).not.toHaveBeenCalled();
    const approval = (await reportPreview(operationId)).json();
    expect(approval).toMatchObject({ canDecide: true, preview: { effect: 'send_contact_card', details: { sharedContact: 'Same nick friend' } } });
    expect((await approveReport(operationId, approval.expectedVersion)).json()).toMatchObject({ status: 'success' });
    expect((await approveReport(operationId, approval.expectedVersion)).json()).toMatchObject({ status: 'success' });
    expect(sendCard).toHaveBeenCalledExactlyOnceWith(accountId, 'remote-group', 1, ownUid, expect.any(Function));
  });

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

  it('stages a PAT handoff only from the selected nick even when the actor owns both nicks', async () => {
    sdk.mockReset();
    const excludedNick = randomUUID(), recipientNick = randomUUID(), contact = randomUUID(), recipient = randomUUID();
    await database.pool.query(`INSERT INTO users (id,org_id,password_hash,full_name,role,password_changed_at,updated_at)
      VALUES ($1,$2,'fixture','Scoped teammate','member',now(),now())`, [recipient, orgId]);
    await database.pool.query(`INSERT INTO zalo_accounts(id,org_id,owner_user_id,zalo_uid,phone,display_name)
      VALUES ($1,$2,$3,'19002',NULL,'Other sender nick'), ($4,$2,$5,'19003','0987612345','Scoped teammate nick')`,
      [excludedNick, orgId, actorId, recipientNick, recipient]);
    await database.pool.query('INSERT INTO contacts(id,org_id,phone_normalized,updated_at) VALUES ($1,$2,$3,now())',
      [contact, orgId, '84987612345']);
    for (const sender of [accountId, excludedNick]) {
      await database.pool.query(`INSERT INTO friends(id,org_id,contact_id,zalo_account_id,zalo_uid_in_nick,zalo_display_name,relationship_kind,updated_at)
        VALUES ($1,$2,$3,$4,'19003','Scoped teammate','friend',now())`, [randomUUID(), orgId, contact, sender]);
    }
    const tokenId = await issueToken('inbox-handoff', [accountId]);
    const url = api + '/chat/send-handoff';
    const stageHandoff = (senderZaloAccountId: string) => reportApp.inject({ method: 'POST', url,
      payload: { senderZaloAccountId, targetUserId: recipient, content: 'Isolated fixture handoff' },
      headers: { ...signedCredential('POST', url, 'send_crm_handoff_notice', tokenId), 'idempotency-key': randomUUID() },
    });
    expect((await stageHandoff(excludedNick)).statusCode).toBe(403);
    const allowed = await stageHandoff(accountId);
    expect(allowed.statusCode, allowed.body).toBe(202);
    const staged = (await reportPreview(allowed.json().operationId)).json();
    expect(staged).toMatchObject({ preview: { effect: 'send_handoff', text: 'Isolated fixture handoff' } });
    expect(sdk).not.toHaveBeenCalled();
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
