import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { createOAuthProvider } from '../src/modules/mcp-auth/provider.js';
import type { OAuthConnectionSource, createWorkspaceConnections } from '../src/modules/mcp-auth/workspace-connections.js';

const fixtureRedis = vi.hoisted(() => ({ client: null as Redis | null }));
vi.mock('../src/shared/redis-client.js', async (importOriginal) => ({
  ...await importOriginal<object>(),
  getRedis: async () => fixtureRedis.client,
}));

describe.runIf(process.env.MCP_OAUTH_E2E === '1')('workspace human OAuth connection lifecycle', () => {
  const fixture = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
  const resource = 'https://fixture.example.test/mcp';
  const redirect = 'http://127.0.0.1:7253/callback';
  const human = { id: randomUUID(), orgId: randomUUID(), email: 'owner@oauth.example.test', role: 'owner', tv: 1 };
  const other = { ...human, id: randomUUID(), orgId: randomUUID(), email: 'other@oauth.example.test' };
  const coworker = { ...human, id: randomUUID(), email: 'member@oauth.example.test', role: 'member' };
  const users = [human, other, coworker];
  const workerSecret = randomBytes(32).toString('hex');
  const owner = { orgId: human.orgId, userId: human.id };
  const work = { orgId: human.orgId };
  const findIdentity = vi.fn(async (id: string) => users.find((user) => user.id === id) ?? null);
  let redis: Redis;
  let redisProcess: ReturnType<typeof spawn>;
  let temp: string;
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let database: typeof import('../src/shared/database/prisma-client.js').prisma;
  let issuer: string;
  let handler: RequestListener;
  const server = createServer((req, res) => handler(req, res));
  let setup: Parameters<typeof createOAuthProvider>[0];
  let connections: ReturnType<typeof createWorkspaceConnections>;
  let source: OAuthConnectionSource | undefined;
  let paused = false;
  let canUse = true;
  const isEnabled = vi.fn(async () => !paused);
  const canUseMcp = vi.fn(async () => canUse);

  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    const module = await import('../src/modules/mcp-auth/workspace-connections.js');
    ({ prisma: database } = await import('../src/shared/database/prisma-client.js'));
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    await database.organization.createMany({ data: [
      { id: human.orgId, name: 'Workspace one' }, { id: other.orgId, name: 'Workspace two' },
    ] });
    for (const { id, orgId, email, role, tv } of users) {
      await withTenant(orgId, async () => database.user.create({
        data: { id, orgId, email, role, fullName: email, passwordHash: 'fixture', jwtTokenVersion: tv },
      }));
    }
    temp = await mkdtemp(join(tmpdir(), 'zalocrm-connection-test-'));
    const socket = join(temp, 'redis.sock');
    redisProcess = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no']);
    await new Promise<void>((resolve, reject) => {
      redisProcess.once('error', reject);
      redisProcess.once('exit', (code) => reject(new Error('Fixture Redis exited: ' + code)));
      redisProcess.stdout?.on('data', (data) => { if (String(data).includes('accept connections')) resolve(); });
    });
    redis = new Redis(socket, { lazyConnect: true, retryStrategy: () => null });
    await redis.connect();
    fixtureRedis.client = redis;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    issuer = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    setup = {
      issuer, resource, redis, prefix: 'connections:' + randomUUID() + ':',
      jwks: { keys: [{ ...fixture, kid: 'fixture' }] }, cookieKey: randomBytes(32).toString('hex'),
      authenticate: async (email) => users.find((user) => user.email === email)!,
      findIdentity,
      clients: [{
        client_id: 'fixture', application_type: 'native', token_endpoint_auth_method: 'none',
        redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      }, {
        client_id: 'worker', client_secret: workerSecret, token_endpoint_auth_method: 'client_secret_basic',
        redirect_uris: [], grant_types: ['client_credentials'], response_types: [],
        worker: { userId: other.id, orgId: other.orgId, scopes: ['crm:read'] },
      }],
    };
    connections = module.createWorkspaceConnections({
      findIdentity,
      isEnabled,
      canUseMcp,
      getSource: (value) => value === issuer ? source : undefined,
    });
  }, 180_000);

  afterAll(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    try { await redis?.quit(); }
    finally {
      if (redisProcess?.pid && redisProcess.exitCode === null) {
        const stopped = once(redisProcess, 'exit');
        redisProcess.kill('SIGTERM');
        await stopped;
      }
      if (temp) await rm(temp, { recursive: true, force: true });
      await database?.$disconnect();
      await db?.close();
      vi.unstubAllEnvs();
    }
  });

  function useProvider(managed = true) {
    const service = createOAuthProvider({ ...setup, ...(managed && { connections }) });
    handler = service.handle;
    source = service.oauthStore;
    return service;
  }

  async function consent(email: string, resourceScope = 'crm:read', offline = true) {
    const verifier = randomBytes(32).toString('base64url');
    const location = (res: Response) => {
      expect([302, 303]).toContain(res.status);
      return res.headers.get('location')!;
    };
    const cookieJar = new Map<string, string>();
    async function request(path: string, form?: Record<string, string>) {
      const res = await fetch(new URL(path, issuer), {
        redirect: 'manual',
        headers: { Cookie: [...cookieJar.values()].join('; '), ...(form && { Origin: issuer }) },
        ...(form && { method: 'POST', body: new URLSearchParams(form) }),
      });
      for (const raw of res.headers.getSetCookie()) {
        const [pair] = raw.split(';');
        cookieJar.set(pair.split('=')[0], pair);
      }
      return res;
    }
    async function submit(path: string, form: Record<string, string>) {
      const csrf = (await (await request(path)).text()).match(/name="csrf" value="([^"]+)"/)?.[1];
      expect(csrf).toBeTruthy();
      return request(path, { ...form, csrf: csrf! });
    }
    const authorize = await request('/auth?' + new URLSearchParams({
      client_id: 'fixture', redirect_uri: redirect, response_type: 'code', resource,
      scope: ['openid', ...(offline ? ['offline_access'] : []), resourceScope].join(' '), prompt: 'consent',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }));
    const login = await submit(location(authorize), { action: 'login', identifier: email, password: 'fixture' });
    expect(login.status).toBe(200);
    const confirmation = location(await request(login.headers.get('refresh')!.slice(7)));
    const allowed = await submit(confirmation, { action: 'allow' });
    return {
      allowed,
      request,
      async code() {
        expect(allowed.status).toBe(200);
        const callback = new URL(location(await request(allowed.headers.get('refresh')!.slice(7))));
        const code = callback.searchParams.get('code');
        expect(code).toBeTruthy();
        return { grant_type: 'authorization_code', code: code!, redirect_uri: redirect, code_verifier: verifier };
      },
    };
  }

  function requestToken(form: Record<string, string>) {
    return fetch(issuer + '/token', { method: 'POST', body: new URLSearchParams({ client_id: 'fixture', ...form }) });
  }

  async function issue(form: Record<string, string>) {
    const response = await requestToken(form);
    expect(response.status).toBe(200);
    return await response.json() as { access_token: string; refresh_token: string };
  }

  it('projects consent, rotates on the same lineage, distinguishes grants, and bounds management by owner and organization', async () => {
    const service = useProvider();
    const pending = await consent(human.email);
    const consented = (await connections.list(owner)).items[0]!;
    expect(consented).toMatchObject({ status: 'consented', consentedAt: expect.any(Date), connectedAt: null, expiresAt: expect.any(Date) });
    const issued = await issue(await pending.code());
    const initial = await service.exchange(issued.access_token);
    expect(initial).toMatchObject({ connectionId: consented.id, generation: 0 });
    expect(await connections.detail(owner, consented.id)).toMatchObject({
      id: consented.id, source: 'oauth', userId: human.id, status: 'active', scopes: ['crm:read'], connectedAt: expect.any(Date),
    });
    const initiallyUsed = (await connections.detail(owner, consented.id))!.lastUsedAt;
    expect(initiallyUsed).toBeInstanceOf(Date);
    await service.exchange(issued.access_token);
    expect((await connections.detail(owner, consented.id))!.lastUsedAt).toEqual(initiallyUsed);
    const refreshed = await issue({ grant_type: 'refresh_token', refresh_token: issued.refresh_token });
    expect(await service.exchange(refreshed.access_token)).toMatchObject({ connectionId: consented.id, generation: 0 });
    const otherGrant = await issue(await (await consent(human.email, 'crm:read crm:write')).code());
    const sibling = (await service.exchange(otherGrant.access_token))!;
    expect(sibling.connectionId).not.toEqual(consented.id);
    findIdentity.mockClear();
    canUseMcp.mockClear();
    isEnabled.mockClear();
    expect((await connections.list(owner)).items).toHaveLength(2);
    expect(findIdentity).toHaveBeenCalledExactlyOnceWith(human.id);
    expect(canUseMcp).toHaveBeenCalledExactlyOnceWith(human);
    expect(isEnabled).toHaveBeenCalledExactlyOnceWith(human.orgId);
    const foreign = await issue(await (await consent(other.email)).code());
    const foreignLineage = (await service.exchange(foreign.access_token))!;
    const workflow = await fetch(issuer + '/token', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from('worker:' + workerSecret).toString('base64') },
      body: new URLSearchParams({ grant_type: 'client_credentials', resource, scope: 'crm:read' }),
    });
    expect(workflow.status).toBe(200);
    const workflowIdentity = await service.exchange((await workflow.json()).access_token);
    expect(workflowIdentity).toMatchObject({ actor: 'worker', identity: { orgId: other.orgId } });
    expect(workflowIdentity).not.toHaveProperty('connectionId');
    expect((await connections.list({ orgId: other.orgId })).items.map((item) => item.id)).toEqual([foreignLineage.connectionId]);
    const firstPage = await connections.list({ ...work, limit: 1, clientId: 'fixture', status: 'active' });
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.nextCursor).toBeTruthy();
    const secondPage = await connections.list({ ...work, limit: 1, cursor: firstPage.nextCursor! });
    expect(secondPage.items[0]?.id).not.toEqual(firstPage.items[0]?.id);
    expect((await connections.list({ ...owner, connectionId: consented.id })).items.map((item) => item.id)).toEqual([consented.id]);
    expect(await connections.detail(work, foreignLineage.connectionId!)).toBeNull();
    expect(await connections.detail({ orgId: human.orgId, userId: coworker.id }, consented.id)).toBeNull();
    expect(await connections.revoke({ orgId: human.orgId, userId: coworker.id, actorId: coworker.id }, consented.id)).toBeNull();
    expect(await connections.revoke({ orgId: other.orgId, actorId: other.id }, consented.id)).toBeNull();
    canUse = false;
    expect(await connections.detail(owner, consented.id)).toMatchObject({ status: 'access_lost' });
    canUse = true;
    paused = true;
    try {
      expect((await consent(human.email)).allowed.status).toBe(403);
      expect(await connections.detail(owner, consented.id)).toMatchObject({ status: 'paused' });
      await issue({ grant_type: 'refresh_token', refresh_token: refreshed.refresh_token });
    } finally { paused = false; }
    const inspect = vi.spyOn(source!, 'inspectGrant').mockRejectedValueOnce(new Error('Fixture Redis unavailable'));
    try { expect(await connections.detail(owner, consented.id)).toMatchObject({ status: 'unknown' }); }
    finally { inspect.mockRestore(); }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 24 * 60 * 60_000);
    try { expect(await connections.detail(owner, consented.id)).toMatchObject({ status: 'expired' }); }
    finally { clock.mockRestore(); }
    const serialized = JSON.stringify(await connections.list(work));
    for (const sensitive of ['grantId', 'issuer', 'generation', issued.access_token, issued.refresh_token]) {
      expect(serialized).not.toContain(sensitive);
    }
    canUse = false;
    try {
      expect(await connections.revoke({ ...owner, actorId: human.id }, consented.id)).toMatchObject({ status: 'revoked' });
    } finally { canUse = true; }
    expect(await service.exchange(refreshed.access_token)).toBeNull();
    expect(await service.exchange(otherGrant.access_token)).toMatchObject({ connectionId: sibling.connectionId });
    expect(await service.exchange(foreign.access_token)).toMatchObject({ connectionId: foreignLineage.connectionId });
  });

  it('imports a legacy refresh-only grant, survives provider restart and keeps a durable deny through stale inventory and failed cleanup', async () => {
    const legacy = useProvider(false);
    const issued = await issue(await (await consent(coworker.email)).code());
    const access = await legacy.provider.AccessToken.find(issued.access_token);
    const grantId = access!.grantId!;
    await access!.destroy();
    const service = useProvider();
    const workspace = { orgId: coworker.orgId, userId: coworker.id };
    expect((await connections.list(workspace)).items).toEqual([]);
    for (let cursor = '0', first = true; first || cursor !== '0'; first = false) {
      cursor = await service.reconcileConnections(cursor);
    }
    const imported = (await connections.list(workspace)).items[0]!;
    expect(imported).toMatchObject({ status: 'active', consentedAt: null, connectedAt: null });
    const stale = await source!.inspectGrant(grantId);
    expect(stale).toMatchObject({ status: 'active' });
    const cleanup = vi.spyOn(source!, 'revokeGrant').mockRejectedValueOnce(new Error('Fixture Redis unavailable'));
    const reissued = await issue({ grant_type: 'refresh_token', refresh_token: issued.refresh_token });
    expect(await connections.detail(workspace, imported.id)).toMatchObject({ consentedAt: null, connectedAt: null });
    expect(await connections.revoke({ ...workspace, actorId: coworker.id }, imported.id)).toMatchObject({
      id: imported.id, status: 'revoked', cleanupPending: true,
    });
    expect(await connections.observe(stale!.observation!)).toBeNull();
    expect(await service.exchange(reissued.access_token)).toBeNull();
    expect((await requestToken({ grant_type: 'refresh_token', refresh_token: reissued.refresh_token })).status).toBe(400);
    expect(await connections.validateLineage({ ...workspace, connectionId: imported.id, generation: 0 })).toBe(false);
    cleanup.mockRestore();
    const restarted = useProvider();
    await connections.retryCleanup(issuer);
    expect(await restarted.provider.Grant.find(grantId)).toBeUndefined();
    expect(await connections.revoke({ ...workspace, actorId: coworker.id }, imported.id)).toMatchObject({
      id: imported.id, status: 'revoked', cleanupPending: false,
    });
    const reconnect = await issue(await (await consent(coworker.email)).code());
    expect((await restarted.exchange(reconnect.access_token))?.connectionId).not.toEqual(imported.id);
    const audit = await db.pool.query(
      'SELECT operation, source, reason, details FROM mcp_audit_events WHERE connection_id = $1 ORDER BY created_at, id',
      [imported.id],
    );
    expect(audit.rows).toEqual([
      { operation: 'oauth_backfill', source: 'oauth', reason: 'legacy_grant', details: {} },
      { operation: 'oauth_revoke', source: 'settings', reason: null, details: { changedFields: ['revokedAt'] } },
    ]);
  });

  it.each(['authorization_code', 'refresh_token'])('rejects a %s issuance overtaken by committed revocation', async (grantType) => {
    const service = useProvider();
    const accepted = await consent(human.email);
    let form: Record<string, string> = await accepted.code();
    let target = (await connections.list({ ...owner, status: 'consented' })).items[0]!.id;
    if (grantType === 'refresh_token') {
      const active = await issue(form);
      target = (await service.exchange(active.access_token))!.connectionId!;
      form = { grant_type: 'refresh_token', refresh_token: active.refresh_token };
    }
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const observe = connections.observe;
    const pause = vi.spyOn(connections, 'observe').mockImplementation(async (observation) => {
      if (observation.stage === 'issued') {
        reached.resolve();
        await release.promise;
      }
      return observe(observation);
    });
    const issuing = requestToken(form);
    try {
      await Promise.race([reached.promise, issuing.then(() => { throw new Error('Token issuance did not reach the revocation barrier'); })]);
      expect(await connections.revoke({ ...owner, actorId: human.id }, target)).toMatchObject({ status: 'revoked' });
    } finally {
      release.resolve();
      pause.mockRestore();
    }
    const rejected = await issuing;
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('keeps the standard refresh revocation endpoint and persists its deny', async () => {
    const service = useProvider();
    const issued = await issue(await (await consent(other.email)).code());
    const active = (await service.exchange(issued.access_token))!;
    const response = await fetch(issuer + '/token/revocation', {
      method: 'POST', body: new URLSearchParams({ client_id: 'fixture', token: issued.refresh_token }),
    });
    expect(response.status).toBe(200);
    const workspace = { orgId: other.orgId, userId: other.id };
    expect(await connections.detail(workspace, active.connectionId!)).toMatchObject({ status: 'revoked', cleanupPending: false });
    expect(await connections.validateLineage({ ...workspace, connectionId: active.connectionId!, generation: 0 })).toBe(false);
    expect(await service.exchange(issued.access_token)).toBeNull();
  });

  it('denies the durable lineage when issuer logout revokes a session-bound grant', async () => {
    const service = useProvider();
    const authorized = await consent(human.email, 'crm:read', false);
    const issued = await issue(await authorized.code());
    expect(issued).not.toHaveProperty('refresh_token');
    const active = (await service.exchange(issued.access_token))!;
    expect(active.connectionId).toBeTruthy();
    const logout = await authorized.request(service.provider.pathFor('end_session'));
    const xsrf = (await logout.text()).match(/name="xsrf" value="([^"]+)"/)?.[1];
    expect(logout.status).toBe(200);
    expect(xsrf).toBeTruthy();
    const confirmed = await authorized.request(service.provider.pathFor('end_session_confirm'), { xsrf: xsrf!, logout: 'yes' });
    expect(confirmed.status).toBe(303);
    expect(await connections.detail(owner, active.connectionId!)).toMatchObject({ status: 'revoked' });
    expect(await connections.validateLineage({ ...owner, connectionId: active.connectionId!, generation: 0 })).toBe(false);
    expect(await service.exchange(issued.access_token)).toBeNull();
  });

  it('rejects a previously signed REST credential before a CRM write after revocation', async () => {
    const service = useProvider();
    const { createRestExchange } = await import('../src/modules/mcp-auth/routes.js');
    const { authMiddleware } = await import('../src/modules/auth/auth-middleware.js');
    const { restSecrets } = await import('../src/modules/mcp-auth/credential.js');
    const method = 'POST';
    const url = '/api/v1/contacts/fixture-contact/notes';
    const issued = await issue(await (await consent(human.email, 'crm:read crm:write')).code());
    const exchange = createRestExchange(service.exchange);
    const current = await exchange(issued.access_token, { method, url });
    const retained = await exchange(issued.access_token, { method, url });
    expect(current).toMatchObject({ connectionId: expect.any(String), crmToken: expect.any(String) });
    expect(retained).toMatchObject({ connectionId: current?.connectionId, crmToken: expect.any(String) });
    const credential = (token: string) => ({
      'x-zalocrm-mcp-bridge': restSecrets.peer,
      'x-zalocrm-mcp-credential': token,
    });
    const app = Fastify();
    const saveNote = vi.fn(() => ({ created: true }));
    app.post('/api/v1/contacts/:id/notes', { preHandler: authMiddleware }, saveNote);
    vi.stubEnv('MCP_OAUTH_ENABLED', 'true');
    try {
      expect((await app.inject({ method, url, headers: credential(current!.crmToken!) })).statusCode).toBe(200);
      await connections.revoke({ ...owner, actorId: human.id }, retained!.connectionId!);
      const rejected = await app.inject({ method, url, headers: credential(retained!.crmToken!) });
      expect(rejected.statusCode).toBe(403);
      expect(rejected.json()).toMatchObject({ code: 'MCP_CONNECTION_REVOKED' });
      expect(saveNote).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });
});
