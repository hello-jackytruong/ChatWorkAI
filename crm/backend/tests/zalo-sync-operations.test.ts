import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTenantContext } from '../src/shared/tenant/tenant-context.js';
import { ZaloSyncOperations } from '../src/modules/zalo/zalo-sync-operations.js';

const mocked = vi.hoisted(() => ({
  redis: null as Redis | null,
  contacts: vi.fn(),
  resolve: vi.fn(),
  api: vi.fn(),
  actor: vi.fn(),
  account: vi.fn(),
  accounts: vi.fn(),
  grant: vi.fn(),
}));
vi.mock('../src/shared/redis-client.js', () => ({ getRedis: async () => mocked.redis }));
vi.mock('../src/shared/database/prisma-client.js', () => {
  const prisma = {
    zaloAccount: { findFirst: mocked.account, findMany: mocked.accounts, findUnique: vi.fn().mockResolvedValue({ orgId: 'org' }) },
    user: { findFirst: mocked.actor },
    conversation: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) },
    message: { count: vi.fn().mockResolvedValue(0) },
  };
  return { prisma, tenantTransaction: async (action: (tx: typeof prisma) => unknown) => action(prisma) };
});
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: { user: unknown; headers: Record<string, string> }) => {
    req.user = { id: 'owner', orgId: req.headers['x-fixture-org'] ?? 'org', role: 'owner' };
  },
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: mocked.grant }));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({ zaloPool: { getInstance: mocked.api } }));
vi.mock('../src/shared/zalo-operations.js', () => ({ zaloOps: { getAllFriends: mocked.contacts } }));
vi.mock('../src/modules/contacts/resolve-contact.js', () => ({ resolveOrCreateContact: mocked.resolve }));
vi.mock('../src/modules/chat/message-handler.js', () => ({ handleIncomingMessage: vi.fn().mockResolvedValue(true) }));

describe.runIf(process.env.CHATBOT_REDIS_TEST === '1')('Zalo sync admissions and status with a local Redis fixture', () => {
  let dir: string;
  let process: ChildProcess;
  let app: FastifyInstance;
  const active = (id: string) => ({ id, orgId: 'org', ownerUserId: 'owner', status: 'connected', archivedAt: null });
  const path = (id: string) => '/api/v1/zalo-accounts/' + id + '/sync-operations';
  const submit = (id: string, target: 'history' | 'contacts', key: string) => app.inject({
    method: 'POST', url: path(id), payload: { target, idempotencyKey: key, confirm: true },
  });
  beforeAll(async () => {
    dir = await mkdtemp('/tmp/zcrm-sync-redis-');
    const socket = join(dir, 'redis.sock');
    process = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no']);
    await new Promise<void>((resolve, reject) => {
      process.once('error', reject);
      process.once('exit', code => reject(new Error('Redis fixture exited ' + code)));
      process.stdout?.on('data', data => {
        if (String(data).toLowerCase().includes('ready to accept connections')) resolve();
      });
    });
    mocked.redis = new Redis(socket, { lazyConnect: true, retryStrategy: () => null });
    await mocked.redis.connect();
    app = Fastify();
    await app.register((await import('../src/modules/zalo/zalo-sync-routes.js')).zaloSyncRoutes);
  }, 15_000);
  afterAll(async () => {
    await app?.close();
    await mocked.redis?.quit();
    if (process?.exitCode === null) {
      process.kill('SIGTERM');
      await once(process, 'exit');
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    await mocked.redis?.flushdb();
    mocked.grant.mockResolvedValue(true);
    mocked.actor.mockResolvedValue({ role: 'owner' });
    mocked.account.mockImplementation(async ({ where }) => where.orgId === 'org' && ['nick', 'another'].includes(where.id) ? active(where.id) : null);
    mocked.accounts.mockResolvedValue([active('nick'), active('another')]);
    mocked.resolve.mockResolvedValue({ created: true });
  });

  it('acknowledges history during a paused SDK call, dedupes requests and reports incomplete work', async () => {
    const paused = Promise.withResolvers<Record<string, unknown>>();
    const getGroups = vi.fn().mockReturnValue(paused.promise);
    const listener = new EventEmitter();
    const requestOldMessages = vi.fn(() => { throw new Error('fixture packet failure'); });
    Object.assign(listener, { requestOldMessages });
    const api = { getAllFriends: vi.fn().mockResolvedValue([{ uid: 'peer' }]), getAllGroups: getGroups, listener };
    mocked.api.mockReturnValue({ api, status: 'connected', orgId: 'org', epoch: 1 });
    const first = await submit('nick', 'history', 'intent');
    expect(first.statusCode, first.body).toBe(202);
    const { operationId } = first.json().operation;
    try {
      await vi.waitFor(() => expect(getGroups).toHaveBeenCalledOnce());
      const repeat = await submit('nick', 'history', 'other-intent');
      expect(repeat.json()).toMatchObject({ requestStatus: 'existing', operation: { operationId, status: 'pending' } });
      expect((await submit('nick', 'contacts', 'intent')).json()).toMatchObject({ code: 'ZALO_SYNC_KEY_CONFLICT' });
      expect((await app.inject({ method: 'POST', url: '/api/v1/zalo-accounts/nick/sync-history' })).statusCode).toBe(409);
      const busy = await submit('nick', 'contacts', 'contact-intent');
      expect(busy.json()).toMatchObject({ requestStatus: 'busy', operation: { operationId, target: 'history' } });
      expect((await app.inject({ url: path('nick') + '?target=history' })).json().operation.status).toBe('pending');
      expect((await app.inject({ url: path('another') + '/' + operationId })).statusCode).toBe(404);
      expect((await app.inject({ url: path('nick') + '/' + operationId, headers: { 'x-fixture-org': 'foreign' } })).statusCode).toBe(404);
    } finally {
      paused.resolve({});
    }
    await vi.waitFor(async () => expect((await app.inject({ url: path('nick') + '/' + operationId })).json()).toMatchObject({
      operation: { operationId, status: 'partial', result: { friendsSynced: 1, errors: 1 } },
    }));
    expect((await submit('nick', 'history', 'intent')).json()).toMatchObject({
      requestStatus: 'existing', operation: { operationId, status: 'partial' },
    });
    expect(getGroups).toHaveBeenCalledOnce();
    expect(requestOldMessages).toHaveBeenCalledOnce();
    expect(mocked.contacts).not.toHaveBeenCalled();
  });

  it('requires a live account and rechecks authorization after acknowledging an operation', async () => {
    const api = {};
    mocked.api.mockReturnValue({ api, status: 'disconnected', orgId: 'org', epoch: 1 });
    expect((await submit('nick', 'contacts', 'offline')).json()).toMatchObject({ code: 'ZALO_SYNC_NOT_CONNECTED' });
    expect((await app.inject({ url: path('nick') })).json()).toEqual({ operation: null });
    expect((await submit('unknown', 'contacts', 'foreign')).statusCode).toBe(404);
    mocked.api.mockReturnValue({ api, status: 'connected', orgId: 'org', epoch: 2 });
    mocked.actor.mockImplementation(async () => getTenantContext()?.userId === 'owner' ? null : { role: 'owner' });
    const accepted = await submit('nick', 'contacts', 'revoked');
    expect(accepted.statusCode, accepted.body).toBe(202);
    const { operationId } = accepted.json().operation;
    await vi.waitFor(async () => expect((await app.inject({ url: path('nick') + '/' + operationId })).json()).toMatchObject({
      operation: { status: 'failed', code: 'ZALO_SYNC_SCOPE_REVOKED' },
    }));
    expect(mocked.contacts).not.toHaveBeenCalled();
  });

  it('reports completed contacts for another nick and retains the synchronous browser payload', async () => {
    mocked.api.mockReturnValue({ api: {}, status: 'connected', orgId: 'org', epoch: 1 });
    mocked.contacts.mockResolvedValue({ first: { uid: 'peer' } });
    const accepted = await submit('another', 'contacts', 'contacts');
    expect(accepted.statusCode, accepted.body).toBe(202);
    const { operationId } = accepted.json().operation;
    await vi.waitFor(async () => expect((await app.inject({ url: path('another') + '/' + operationId })).json()).toMatchObject({
      operation: { operationId, status: 'completed', result: { created: 1, updated: 0, total: 1 } },
    }));
    const browser = await app.inject({ method: 'POST', url: '/api/v1/zalo-accounts/nick/sync-contacts' });
    expect(browser.json()).toEqual({ success: true, created: 1, updated: 0, linked: 0, total: 1 });
  });

  it('returns interrupted when an accepted worker disappears and never retries the same key', async () => {
    const scope = { accountId: 'nick', orgId: 'org' };
    const operations = new ZaloSyncOperations(mocked.redis!, 50);
    const start = await operations.start(scope, 'owner', 'history', 'lost', true);
    expect(start?.requestStatus).toBe('accepted');
    const operationId = start!.operation.operationId;
    await vi.waitFor(async () => expect(await operations.read(scope, { operationId })).toMatchObject({
      operationId, status: 'interrupted', code: 'ZALO_SYNC_LEASE_EXPIRED',
    }));
    const work = vi.fn();
    await expect(operations.run(scope, operationId, work)).rejects.toThrow('ZALO_SYNC_LEASE_EXPIRED');
    expect(work).not.toHaveBeenCalled();
    expect(await operations.start(scope, 'owner', 'history', 'lost', true)).toMatchObject({
      requestStatus: 'existing', operation: { operationId, status: 'interrupted' },
    });
  });
});
