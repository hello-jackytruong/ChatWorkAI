import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import fastifyFormbody from '@fastify/formbody';
import jwt from 'jsonwebtoken';
import { createOAuthProvider } from '../src/modules/mcp-auth/provider.js';

const testContext = vi.hoisted(() => ({ redis: null as Redis | null, findUser: vi.fn() }));
vi.mock('../src/shared/database/prisma-client.js', () => ({
  prisma: { user: { findUnique: testContext.findUser } }, tenantTransaction: vi.fn(),
}));
vi.mock('../src/shared/redis-client.js', () => ({ getRedis: async () => testContext.redis }));

import { authMiddleware } from '../src/modules/auth/auth-middleware.js';
import { createRestExchange, mountMcpRoutes } from '../src/modules/mcp-auth/routes.js';
import { restSecrets } from '../src/modules/mcp-auth/credential.js';

const redisAvailable = spawnSync('redis-server', ['--version'], { stdio: 'ignore' }).status === 0;
if (!redisAvailable && process.env.MCP_OAUTH_E2E === '1') throw new Error('Integration test requires redis-server in PATH');
describe.skipIf(!redisAvailable)('MCP OAuth integration with Redis', () => {
  let redis: Redis;
  let redisProcess: ReturnType<typeof spawn>;
  let temp: string;
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
  const human = { id: 'employee-1', email: 'sale@example.test', orgId: 'org-a', role: 'sale', tv: 1 };
  const worker = { id: 'workflow-1', email: 'worker@example.test', orgId: 'org-b', role: 'sale', tv: 2 };
  const workerSecret = randomBytes(32).toString('hex');
  const callback = 'http://127.0.0.1:7253/callback';

  beforeAll(async () => {
    temp = await mkdtemp(join(tmpdir(), 'zalocrm-oauth-test-'));
    const socket = join(temp, 'redis.sock');
    redisProcess = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no'], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      redisProcess.once('error', reject);
      redisProcess.once('exit', (code) => reject(new Error('Test Redis exited: ' + code)));
      redisProcess.stdout?.on('data', (data) => { if (String(data).includes('accept connections')) resolve(); });
    });
    redis = new Redis(socket, { lazyConnect: true, retryStrategy: () => null });
    await redis.connect();
    testContext.redis = redis;
  });

  afterAll(async () => {
    try { await redis?.quit(); }
    finally {
      if (redisProcess?.pid && redisProcess.exitCode === null) {
        const finished = once(redisProcess, 'exit');
        redisProcess.kill('SIGTERM');
        await finished;
      }
      if (temp) await rm(temp, { recursive: true, force: true });
    }
  });

  it('runs PKCE login and refresh, scopes worker tokens, rejects wrong resource and invalidates revoked CRM identities', async () => {
    let handler: RequestListener | undefined;
    const server = createServer((req, res) => handler?.(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const issuer = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const resource = 'https://mcp.example.test/mcp';
      const identity = new Map([[human.id, human], [worker.id, worker]]);
      const cimdId = 'https://host.example.test/oauth/client.json';
      const cimdCallback = 'https://host.example.test/oauth/callback';
      const cimdJwksUri = 'https://host.example.test/oauth/jwks.json';
      const cimdKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const settings: Parameters<typeof createOAuthProvider>[0] = {
        issuer, resource, redis, prefix: 'test:' + randomUUID() + ':',
        cookieKey: randomBytes(32).toString('hex'),
        jwks: { keys: [{ ...key, kid: 'fixture' }] },
        cimdClients: [{ clientId: cimdId, redirectUris: [cimdCallback], name: 'CIMD fixture', jwksUri: cimdJwksUri }],
        fetch: async (url) => {
          if (String(url) === cimdJwksUri) {
            return Response.json({ keys: [{ ...cimdKeys.publicKey.export({ format: 'jwk' }), kid: 'cimd-key', alg: 'RS256', use: 'sig' }] });
          }
          expect(String(url)).toBe(cimdId);
          return Response.json({
            client_id: cimdId, redirect_uris: [cimdCallback],
            token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
            jwks_uri: cimdJwksUri, token_endpoint_auth_signing_alg: 'RS256',
            grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
            response_types: ['code'],
          });
        },
        clients: [
          { client_id: 'human', application_type: 'native', token_endpoint_auth_method: 'none',
            redirect_uris: [callback], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
          { client_id: 'worker', client_secret: workerSecret, token_endpoint_auth_method: 'client_secret_basic',
            redirect_uris: [], grant_types: ['client_credentials'], response_types: [],
            worker: { userId: worker.id, orgId: worker.orgId, scopes: ['crm:read'] } },
        ],
        authenticate: async (name, password) => {
          if (name === human.email && password === 'test-password') return identity.get(human.id)!;
          throw Object.assign(new Error('Invalid credentials'), { statusCode: 401 });
        },
        findIdentity: async (id) => identity.get(id) ?? null,
      };
      const service = createOAuthProvider(settings);
      handler = service.handle;
      const metadata = await fetch(issuer + '/.well-known/oauth-authorization-server').then(res => res.json());
      expect(metadata.issuer).toBe(issuer);
      expect(metadata.authorization_response_iss_parameter_supported).toBe(true);
      expect(metadata.dpop_signing_alg_values_supported).toBeUndefined();
      expect(metadata.client_id_metadata_document_supported).toBe(true);
      expect(metadata.code_challenge_methods_supported).toEqual(['S256']);
      expect(metadata.scopes_supported).toContain('offline_access');
      const verifier = randomBytes(32).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const authorization = new URL(metadata.authorization_endpoint);
      authorization.search = new URLSearchParams({
        client_id: 'human', redirect_uri: callback, response_type: 'code', resource,
        scope: 'openid offline_access crm:read crm:write', code_challenge: challenge, code_challenge_method: 'S256',
        state: 'human-fixture-state', prompt: 'consent',
      }).toString();
      const incorrect = new URL(authorization);
      incorrect.searchParams.set('redirect_uri', 'https://other.example.test/callback');
      expect((await fetch(incorrect, { redirect: 'manual' })).status).toBe(400);
      const cookies = new Map<string, string>();
      const request = async (url: string | URL, form?: Record<string, string>, origin = issuer) => {
        const response = await fetch(new URL(url, issuer), {
          redirect: 'manual',
          headers: { Cookie: Array.from(cookies.values()).join('; '), ...(form && { Origin: origin }) },
          ...(form && { method: 'POST', body: new URLSearchParams(form) }),
        });
        for (const raw of response.headers.getSetCookie()) {
          const cookie = raw.split(';')[0];
          const name = cookie.split('=')[0];
          if (cookie === name + '=') cookies.delete(name);
          else cookies.set(name, cookie);
        }
        return response;
      };
      const location = (response: Response) => {
        expect([302, 303]).toContain(response.status);
        return response.headers.get('location')!;
      };
      async function submit(path: string, form: Record<string, string>) {
        const page = await request(path);
        expect(page.status).toBe(200);
        expect(page.headers.get('referrer-policy')).toBe('same-origin');
        expect(page.headers.get('content-security-policy')).toContain("form-action 'self'");
        const csrf = (await page.text()).match(/name="csrf" value="([^"]+)"/)?.[1];
        expect(csrf).toBeTruthy();
        expect((await request(path, { ...form, csrf: csrf! }, 'https://untrusted.example.test')).status).toBe(403);
        const submitted = await request(path, { ...form, csrf: csrf! });
        // End the form submission before the provider redirects to an external callback.
        expect(submitted.status).toBe(200);
        const resume = submitted.headers.get('refresh')?.match(/^0; url=(.+)$/)?.[1];
        expect(resume).toBeTruthy();
        const target = new URL(resume!, issuer);
        expect(target.origin).toBe(issuer);
        expect(target.pathname).toMatch(/^\/auth\/[\w-]+$/);
        expect(await submitted.text()).toContain('href="' + resume + '"');
        return target.href;
      }
      const cimdAuth = new URL(authorization);
      cimdAuth.searchParams.set('client_id', cimdId);
      cimdAuth.searchParams.set('redirect_uri', cimdCallback);
      cimdAuth.searchParams.set('scope', 'crm:read');
      cimdAuth.searchParams.delete('prompt');
      const declinedLogin = location(await request(cimdAuth));
      const declinedResume = await submit(declinedLogin, { action: 'deny' });
      const declined = new URL(location(await request(declinedResume)));
      expect(declined.origin + declined.pathname).toBe(cimdCallback);
      expect(declined.searchParams.get('error')).toBe('access_denied');
      expect(declined.searchParams.get('state')).toBe('human-fixture-state');
      const cimdLogin = location(await request(cimdAuth));
      const cimdResume = await submit(cimdLogin, { action: 'login', identifier: human.email, password: 'test-password' });
      const cimdConsent = location(await request(cimdResume));
      const cimdConsentResume = await submit(cimdConsent, { action: 'allow' });
      const cimdRedirect = new URL(location(await request(cimdConsentResume)));
      expect(cimdRedirect.origin + cimdRedirect.pathname).toBe(cimdCallback);
      expect(cimdRedirect.searchParams.get('state')).toBe('human-fixture-state');
      expect(cimdRedirect.searchParams.get('iss')).toBe(issuer);
      const cimdCode = cimdRedirect.searchParams.get('code');
      expect(cimdCode).toBeTruthy();
      const signCimdAssertion = () => jwt.sign({}, cimdKeys.privateKey, { algorithm: 'RS256', keyid: 'cimd-key',
        jwtid: randomUUID(), audience: issuer, issuer: cimdId, subject: cimdId, expiresIn: 60 });
      const cimdToken = await fetch(metadata.token_endpoint, {
        method: 'POST', body: new URLSearchParams({
          client_id: cimdId, redirect_uri: cimdCallback, resource, code: cimdCode!,
          grant_type: 'authorization_code', code_verifier: verifier,
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: signCimdAssertion(),
        }),
      }).then(res => res.json());
      expect(cimdToken).toHaveProperty('access_token');
      expect(cimdToken).toHaveProperty('refresh_token');
      expect(await service.exchange(cimdToken.access_token)).toMatchObject({ identity: human, scopes: ['crm:read'], clientId: cimdId });
      const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 360_000);
      try {
        expect(await service.exchange(cimdToken.access_token)).toBeNull();
        const refreshed = await fetch(metadata.token_endpoint, {
          method: 'POST', body: new URLSearchParams({
            client_id: cimdId, resource, grant_type: 'refresh_token', refresh_token: cimdToken.refresh_token,
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: signCimdAssertion(),
          }),
        });
        expect(refreshed.status).toBe(200);
        const tokens = await refreshed.json();
        expect(tokens.refresh_token).not.toBe(cimdToken.refresh_token);
        expect(await service.exchange(tokens.access_token)).toMatchObject({ identity: human, scopes: ['crm:read'] });
      } finally {
        later.mockRestore();
      }
      const staleConsent = await request(cimdConsent, { action: 'allow' });
      expect(staleConsent.status).toBe(410);
      expect(await staleConsent.text()).toContain('Quay lại ứng dụng');
      cookies.clear();
      const login = location(await request(authorization));
      const loginPage = await request(login);
      const loginHtml = await loginPage.text();
      expect(loginHtml).toContain('Đăng nhập ZaloCRM');
      const css = loginHtml.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
      expect(css).toContain('@media');
      expect(loginPage.headers.get('content-security-policy')).toContain('sha256-' + createHash('sha256').update(css).digest('base64'));
      const csrf = loginHtml.match(/name="csrf" value="([^"]+)"/)?.[1] ?? '';
      const badLogin = await request(login, { action: 'login', identifier: human.email, password: 'wrong', csrf });
      expect(badLogin.status).toBe(401);
      expect(await badLogin.text()).toContain('role="alert"');
      expect((await request(login, { action: 'login', csrf: 'invalid' })).status).toBe(403);
      const resumeLogin = await submit(login, { action: 'login', identifier: human.email, password: 'test-password' });
      const consent = location(await request(resumeLogin));
      const resumeConsent = await submit(consent, { action: 'allow' });
      const granted = new URL(location(await request(resumeConsent)));
      expect(granted.searchParams.get('state')).toBe('human-fixture-state');
      expect(granted.searchParams.get('iss')).toBe(issuer);
      const code = granted.searchParams.get('code')!;
      expect(code).toBeTruthy();

      const token = (form: Record<string, string>, authorization?: string) => fetch(metadata.token_endpoint, {
        method: 'POST', body: new URLSearchParams(form), headers: authorization ? { Authorization: authorization } : {},
      });
      const tokenForm = { client_id: 'human', grant_type: 'authorization_code', redirect_uri: callback, code, code_verifier: verifier, resource };
      const invalid = await token({ ...tokenForm, code_verifier: 'x'.repeat(43) });
      expect(invalid.status).toBe(400);
      const issued = await token(tokenForm).then(res => res.json());
      expect(issued).toHaveProperty('access_token');
      expect(issued.expires_in).toBe(300);
      expect(issued).toHaveProperty('refresh_token');
      expect(await service.exchange(issued.refresh_token)).toBeNull();
      expect(await service.exchange('crm.header.signature')).toBeNull();
      expect(await service.exchange(issued.access_token)).toMatchObject({ identity: human, scopes: ['crm:read', 'crm:write'], actor: 'human' });

      const refresh = { client_id: 'human', grant_type: 'refresh_token', refresh_token: issued.refresh_token, resource };
      identity.set(human.id, { ...human, tv: human.tv + 1 });
      expect(await service.exchange(issued.access_token)).toBeNull();
      expect((await token(refresh)).status).toBe(400);
      const signInAgain = location(await request(authorization));
      const resumedAfterReset = await submit(signInAgain, { action: 'login', identifier: human.email, password: 'test-password' });
      const consentAfterReset = location(await request(resumedAfterReset));
      const resumedConsentAfterReset = await submit(consentAfterReset, { action: 'allow' });
      const codeAfterReset = new URL(location(await request(resumedConsentAfterReset))).searchParams.get('code');
      const reconnected = await token({ ...tokenForm, code: codeAfterReset! }).then(res => res.json());
      expect(await service.exchange(reconnected.access_token)).toMatchObject({ identity: { ...human, tv: human.tv + 1 } });
      identity.set(human.id, human);

      const authorizationHeader = 'Basic ' + Buffer.from('worker:' + workerSecret).toString('base64');
      const workflowForm = { grant_type: 'client_credentials', scope: 'crm:read', resource };
      expect((await token({ ...workflowForm, resource: 'https://wrong.example.test/mcp' }, authorizationHeader)).status).toBe(400);
      expect((await token({ ...workflowForm, scope: 'crm:write' }, authorizationHeader)).status).toBe(400);
      const workflow = await token(workflowForm, authorizationHeader).then(res => res.json());
      expect(workflow).toHaveProperty('access_token');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 360_000);
      try { expect(await service.exchange(workflow.access_token)).toBeNull(); }
      finally { clock.mockRestore(); }
      expect(await service.exchange(workflow.access_token)).toMatchObject({ identity: worker, scopes: ['crm:read'], actor: 'worker' });
      if (process.env.MCP_OAUTH_E2E === '1') {
        const { createMcpHttpHandler } = await import('../../mcp/src/http.ts');
        vi.stubEnv('MCP_OAUTH_ENABLED', 'true');
        const backend = Fastify();
        await backend.register(fastifyFormbody);
        const getContact = vi.fn((org: string) => ({ contacts: [{ id: org === worker.orgId ? 'contact-b' : 'contact-a' }] }));
        testContext.findUser.mockImplementation(async ({ where }: { where: { id: string } }) => {
          const user = identity.get(where.id);
          return user && { jwtTokenVersion: user.tv, isActive: true, orgId: user.orgId, role: user.role };
        });
        backend.get('/api/v1/contacts', { preHandler: authMiddleware }, (req) => getContact(req.user.orgId));
        backend.post<{ Params: { contactId: string } }>('/api/v1/contacts/:contactId/notes', { preHandler: authMiddleware }, (req, reply) => {
          if (req.user.role !== 'manager') return reply.code(403).send({ code: 'insufficient_permission' });
          if (req.user.orgId !== 'org-a' || req.params.contactId !== 'contact-a') return reply.code(404).send({ code: 'not_found' });
          return { saved: true, org: req.user.orgId };
        });
        let gateway: RequestListener;
        mountMcpRoutes(backend, new URL(resource), (req, res) => gateway(req, res), service.handle);
        const backendUrl = await backend.listen({ port: 0, host: '127.0.0.1' });
        const audits: unknown[] = [];
        const exchange = createRestExchange(service.exchange);
        gateway = createMcpHttpHandler({
          resource, issuer, crmUrl: backendUrl, bridgeSecret: restSecrets.peer,
          exchange, audit: (event) => audits.push(event),
        });
        try {
          const gatewayUrl = backendUrl + '/mcp';
          const rpc = (accessToken: string, name: string, args: object = {}) => fetch(gatewayUrl, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
          });
          const issuerRequest = (path: string, form?: URLSearchParams) => new Promise<{ status: number; body: any }>((resolve, reject) => {
            const req = httpRequest(backendUrl + path, {
              method: form ? 'POST' : 'GET',
              headers: { Host: new URL(issuer).host, ...(form && { 'Content-Type': 'application/x-www-form-urlencoded' }) },
            }, (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk) => chunks.push(chunk));
              res.on('end', () => {
                try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) }); }
                catch (error) { reject(error); }
              });
              res.on('error', reject);
            });
            req.on('error', reject);
            req.end(form?.toString());
          });
          const discovery = await issuerRequest('/.well-known/oauth-authorization-server');
          expect(discovery.status).toBe(200);
          expect(discovery.body.issuer).toBe(issuer);
          const invalidTokenRequest = await issuerRequest('/token', new URLSearchParams({
            client_id: 'human', grant_type: 'refresh_token', refresh_token: 'unknown',
          }));
          expect(invalidTokenRequest.status).toBe(400);
          expect(invalidTokenRequest.body.error).toBe('invalid_grant');
          expect((await backend.inject({ method: 'POST', url: '/internal/mcp/exchange' })).statusCode).toBe(404);
          await expect(exchange(workflow.access_token, { method: 'GET', url: '/api/v1/users' })).rejects.toThrow('Unsupported MCP REST operation');
          const [operatorRead, workflowRead] = await Promise.all([
            rpc(cimdToken.access_token, 'search_contacts').then(res => res.json()),
            rpc(workflow.access_token, 'search_contacts').then(res => res.json()),
          ]);
          expect(operatorRead.result.structuredContent.contacts).toEqual([{ id: 'contact-a' }]);
          expect(workflowRead.result.structuredContent.contacts).toEqual([{ id: 'contact-b' }]);
          const note = { contactId: 'contact-b', body: 'Fixture note' };
          const denied = await rpc(workflow.access_token, 'add_contact_note', note);
          expect(denied.status).toBe(403);
          expect(denied.headers.get('www-authenticate')).toContain('insufficient_scope');
          const restricted = await rpc(issued.access_token, 'add_contact_note', note).then(res => res.json());
          expect(restricted.result.content[0].text).toContain('HTTP 403');
          identity.set(human.id, { ...human, role: 'manager' });
          const otherOrg = await rpc(issued.access_token, 'add_contact_note', note).then(res => res.json());
          expect(otherOrg.result.content[0].text).toContain('HTTP 404');
          const manager = await rpc(issued.access_token, 'add_contact_note', { ...note, contactId: 'contact-a' }).then(res => res.json());
          expect(manager.result.structuredContent).toEqual({ saved: true, org: 'org-a' });
          identity.set(human.id, human);
          expect((await rpc('crm.jwt.signature', 'search_contacts')).status).toBe(401);
          expect(audits).toContainEqual(expect.objectContaining({
            actor: 'worker', clientId: 'worker', orgId: worker.orgId, tool: 'add_contact_note', outcome: 'denied',
          }));
          expect(getContact.mock.calls).toHaveLength(2);
        } finally {
          await backend.close();
          vi.unstubAllEnvs();
        }
      }
      const simultaneous = await Promise.all([token(refresh), token(refresh)]);
      expect(simultaneous.map(response => response.status).sort()).toEqual([200, 400]);
      const restarted = createOAuthProvider(settings);
      expect(await restarted.exchange(workflow.access_token)).toMatchObject({ identity: worker });
      identity.set(worker.id, { ...worker, orgId: 'other' });
      try {
        expect(await restarted.exchange(workflow.access_token)).toBeNull();
      } finally {
        identity.set(worker.id, worker);
      }
      const revocation = await fetch(metadata.revocation_endpoint, {
        method: 'POST', body: new URLSearchParams({ client_id: 'worker', token: workflow.access_token }),
        headers: { Authorization: authorizationHeader },
      });
      expect(revocation.status).toBe(200);
      expect(await restarted.exchange(workflow.access_token)).toBeNull();

      expect((await token(tokenForm)).status).toBe(400);
      expect(await restarted.exchange(issued.access_token)).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});
