import { spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import fastifyJwt from '@fastify/jwt';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { signFixtureAccess } from './auth-session-fixture.js';
import { createChatbotDb } from './chatbot-db-fixture.js';

it.runIf(process.env.MCP_OAUTH_E2E === '1' && process.env.CHATBOT_DB_TEST === '1')(
  'keeps workspace management available when Redis starts late and recovers OAuth without a restart', async () => {
    const db = await createChatbotDb();
    const app = Fastify();
    const tmp = await mkdtemp('/tmp/zcrm-mcp-readiness-');
    const socket = join(tmp, 'redis.sock');
    let redis: ChildProcess | undefined;
    let closeRedis: (() => Promise<void>) | undefined;
    let disconnectDb: (() => Promise<void>) | undefined;
    try {
      const issuer = 'http://127.0.0.1';
      vi.stubEnv('DATABASE_URL', db.url);
      vi.stubEnv('REDIS_URL', socket);
      vi.stubEnv('MCP_OAUTH_ENABLED', 'true');
      vi.stubEnv('MCP_OAUTH_ISSUER', issuer);
      vi.stubEnv('MCP_RESOURCE_URL', issuer + '/mcp');
      vi.stubEnv('MCP_OAUTH_COOKIE_KEY', randomBytes(32).toString('hex'));
      vi.stubEnv('MCP_OAUTH_CIMD_CLIENTS_JSON', '[]');
      const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
      vi.stubEnv('MCP_OAUTH_JWKS_JSON', JSON.stringify({ keys: [{ ...key, kid: 'fixture' }] }));
      vi.stubEnv('MCP_OAUTH_CLIENTS_JSON', JSON.stringify([{
        client_id: 'fixture', application_type: 'native', token_endpoint_auth_method: 'none',
        redirect_uris: [issuer + '/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      }]));
      const { prisma } = await import('../src/shared/database/prisma-client.js');
      disconnectDb = () => prisma.$disconnect();
      ({ closeRedis } = await import('../src/shared/redis-client.js'));
      const { registerMcpWorkspaceRuntime } = await import('../src/modules/mcp-auth/routes.js');
      await app.register(fastifyJwt, { secret: randomBytes(32).toString('hex') });
      await registerMcpWorkspaceRuntime(app);
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      const orgId = randomUUID();
      const owner = randomUUID();
      await db.pool.query('INSERT INTO organizations (id,name,updated_at) VALUES ($1,$1,now())', [orgId]);
      await db.pool.query(`INSERT INTO users (id,org_id,password_hash,full_name,role,updated_at)
        VALUES ($1,$2,'fixture',$1,'owner',now())`, [owner, orgId]);
      const token = await signFixtureAccess(app, db.pool, owner, orgId);
      const headers = { authorization: 'Bearer ' + token };
      const capabilities = () => app.inject({ method: 'GET', url: '/api/v1/settings/mcp/capabilities', headers });
      const discover = () => fetch(base + '/.well-known/oauth-protected-resource/mcp');
      expect((await capabilities()).json()).toMatchObject({ canManage: true, transportStatus: 'unavailable' });
      expect((await discover()).status).toBe(503);
      const paused = await app.inject({ method: 'PATCH', url: '/api/v1/settings/mcp/policy', headers,
        payload: { enabled: false, expectedVersion: 0 } });
      expect(paused.statusCode).toBe(200);

      const child = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no', '--dir', tmp]);
      redis = child;
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => reject(new Error(`Fixture Redis exited (${code})`)));
        child.stdout.on('data', data => { if (String(data).includes('accept connections')) resolve(); });
      });
      await vi.waitFor(async () => {
        const discovery = await discover();
        expect(discovery.status).toBe(200);
        expect(await discovery.json()).toMatchObject({ resource: issuer + '/mcp', authorization_servers: [issuer] });
      }, { timeout: 12_000, interval: 200 });
      expect((await capabilities()).json()).toMatchObject({ workspaceEnabled: false, transportStatus: 'available' });
    } finally {
      await app.close();
      await closeRedis?.();
      if (redis?.pid && redis.exitCode === null && redis.signalCode === null) {
        const exited = once(redis, 'exit');
        redis.kill('SIGTERM');
        await exited;
      }
      await disconnectDb?.();
      await db.close();
      await rm(tmp, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  }, 60_000,
);
