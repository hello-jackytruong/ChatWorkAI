import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import jwt from '@fastify/jwt';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { signFixtureAccess } from './auth-session-fixture.js';
import { createChatbotDb } from './chatbot-db-fixture.js';

const mcp = createRequire(new URL('../../mcp/package.json', import.meta.url));
const settings = '/api/v1/settings/mcp';

export async function startCustomerProfilesFixture(staticRoot?: string) {
  const db = await createChatbotDb();
  const cleanup: Array<() => Promise<unknown>> = [db.close];
  const app = Fastify();
  async function close() {
    const errors: unknown[] = [];
    for (const dispose of cleanup.reverse()) {
      try { await dispose(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Could not close customer profiles fixture');
  }
  try {
    const dir = await mkdtemp('/tmp/zcrm-customer-profiles-');
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const socket = join(dir, 'redis.sock');
    const redis = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no', '--dir', dir]);
    cleanup.push(async () => {
      if (redis.pid && redis.exitCode === null && redis.signalCode === null) {
        const exited = once(redis, 'exit');
        redis.kill('SIGTERM');
        await exited;
      }
    });
    await new Promise<void>((resolve, reject) => {
      redis.once('error', reject);
      redis.once('exit', code => reject(new Error(`Fixture Redis exited (${code})`)));
      redis.stdout.on('data', data => { if (String(data).includes('accept connections')) resolve(); });
    });

    const reservation = createServer();
    reservation.listen({ host: '127.0.0.1', port: 0 });
    await once(reservation, 'listening');
    cleanup.push(async () => {
      if (reservation.listening) await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    });
    const { port } = reservation.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    const env: Record<string, string | undefined> = {
      NODE_ENV: 'test',
      DOTENV_CONFIG_PATH: '/dev/null',
      DATABASE_URL: db.url,
      REDIS_URL: socket,
      PORT: String(port),
      APP_URL: origin,
      JWT_SECRET: randomUUID(),
      MCP_RESOURCE_URL: origin + '/mcp',
      MCP_OAUTH_ENABLED: 'false',
      MCP_PAT_ENABLED: 'true',
      MCP_PAT_ISSUE_ENABLED: 'true',
      MCP_PAT_ORGANIZATION_ENABLED: 'true',
      MCP_CRM_MANAGEMENT_ENABLED: undefined,
      MCP_CRM_MANAGEMENT_WRITES_ENABLED: undefined,
    };
    const original = new Map(Object.keys(env).map(key => [key, process.env[key]]));
    function setEnv(key: string, value: string | undefined) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanup.push(async () => { for (const [key, value] of original) setEnv(key, value); });
    for (const [key, value] of Object.entries(env)) setEnv(key, value);

    const { prisma } = await import('../src/shared/database/prisma-client.js');
    const { closeRedis } = await import('../src/shared/redis-client.js');
    cleanup.push(() => prisma.$disconnect(), closeRedis, () => app.close());
    await app.register(jwt, { secret: env.JWT_SECRET! });
    const { registerMcpWorkspaceRuntime } = await import('../src/modules/mcp-auth/routes.js');
    const { customerProfileRoutes } = await import('../src/modules/customer-profiles/customer-profile-routes.js');
    await registerMcpWorkspaceRuntime(app);
    await app.register(customerProfileRoutes);

    if (staticRoot) {
      const { contactRoutes } = await import('../src/modules/contacts/contact-routes.js');
      const { notesRoutes } = await import('../src/modules/contacts/notes-routes.js');
      const { authRoutes } = await import('../src/modules/auth/auth-routes.js');
      const { userRoutes } = await import('../src/modules/auth/user-routes.js');
      const { orgRoutes } = await import('../src/modules/auth/org-routes.js');
      const { userPreferenceRoutes } = await import('../src/modules/auth/user-preference-routes.js');
      const { timelineRoutes } = await import('../src/modules/activity/timeline-routes.js');
      await app.register(contactRoutes);
      await app.register(notesRoutes);
      await app.register(authRoutes);
      await app.register(userRoutes);
      await app.register(orgRoutes);
      await app.register(userPreferenceRoutes);
      await app.register(timelineRoutes);
      await app.register(staticFiles, { root: staticRoot });
      app.setNotFoundHandler((request, reply) => request.url.startsWith('/api/')
        ? reply.code(404).send()
        : reply.sendFile('index.html'));
    }
    await app.ready();
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    assert.equal(await app.listen({ host: '127.0.0.1', port }), origin);

    const orgId = randomUUID();
    const outsideOrgId = randomUUID();
    const ownerId = randomUUID();
    const outsideId = randomUUID();
    const memberId = randomUUID();
    const groupId = randomUUID();
    const credential = { passwordHash: 'fixture', passwordChangedAt: new Date() };
    await prisma.organization.createMany({ data: [
      { id: orgId, name: 'Hồ sơ thử nghiệm' },
      { id: outsideOrgId, name: 'Tổ chức thử nghiệm khác' },
    ] });
    await prisma.permissionGroup.create({ data: {
      id: groupId, orgId, name: 'Nhân viên thử nghiệm',
      grants: { mcp: { access: true }, mcp_token: { create: true }, contact: { access: true, create: true, edit: true } },
    } });
    await prisma.user.createMany({ data: [
      { id: ownerId, orgId, role: 'owner', fullName: 'Quản lý thử nghiệm', ...credential },
      { id: outsideId, orgId: outsideOrgId, role: 'owner', fullName: 'Quản lý tổ chức khác', ...credential },
      { id: memberId, orgId, role: 'member', fullName: 'Nhân viên thử nghiệm', ...credential, permissionGroupId: groupId },
    ] });
    const ownerToken = await signFixtureAccess(app, db.pool, ownerId, orgId);
    const outsideToken = await signFixtureAccess(app, db.pool, outsideId, outsideOrgId);
    const memberToken = await signFixtureAccess(app, db.pool, memberId, orgId);

    async function issue(token: string, toolGroups: string[], scopes: string[], toolNames?: string[]) {
      const headers = { authorization: 'Bearer ' + token };
      const payload = { label: 'Hồ sơ thử nghiệm', toolGroups, scopes, ...(toolNames && { toolNames }) };
      const preview = await app.inject({ method: 'POST', url: settings + '/tokens/preview', headers, payload });
      assert.equal(preview.statusCode, 200, preview.body);
      const issued = await app.inject({
        method: 'POST', url: settings + '/tokens', headers,
        payload: { ...payload, selectionVersion: preview.json().selectionVersion },
      });
      assert.equal(issued.statusCode, 201);
      return issued.json<{ secret: string; token: { id: string } }>();
    }

    async function connect(secret: string) {
      const { Client } = mcp('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } = mcp('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const client = new Client({ name: 'customer-profiles-fixture', version: '1.0.0' });
      cleanup.push(() => client.close());
      await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + secret } },
      }));
      return client;
    }

    return { app, db, prisma, origin, orgId, ownerId, ownerToken, outsideToken, memberToken, memberId, issue, connect, close };
  } catch (error) {
    await close();
    throw error;
  }
}
