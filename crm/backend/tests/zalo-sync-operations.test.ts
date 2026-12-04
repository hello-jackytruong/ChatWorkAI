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
  historyRuns: new Map<string, { actorId: string; accountId: string; orgId: string; key: string; operation: any }>(),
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
vi.mock('../src/modules/zalo/zalo-history-repository.js', () => ({
  readHistoryRun: async (scope: { actorId: string; accountId: string; orgId: string }, filter: { operationId?: string; key?: string; actorOnly?: boolean }) => {
    if (filter.operationId) {
      const row = mocked.historyRuns.get(filter.operationId);
      return row && row.accountId === scope.accountId && row.orgId === scope.orgId && (!filter.actorOnly || row.actorId === scope.actorId) ? row.operation : null;
    }
    return [...mocked.historyRuns.values()].find(row => row.key === filter.key && row.actorId === scope.actorId && row.accountId === scope.accountId && row.orgId === scope.orgId)?.operation ?? null;
  },
  saveHistoryRun: async (scope: { actorId: string; accountId: string; orgId: string }, key: string, operation: { operationId: string }) => {
    mocked.historyRuns.set(operation.operationId, { ...scope, key, operation });
    return 1;
  },
  updateHistoryRun: vi.fn(), claimHistoryWriter: vi.fn(), historyGroupCursor: vi.fn(), saveHistoryGroupCursor: vi.fn(),
}));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({ zaloPool: { getInstance: mocked.api } }));
vi.mock('../src/shared/zalo-operations.js', () => ({ zaloOps: { getAllFriends: mocked.contacts } }));
vi.mock('../src/modules/contacts/resolve-contact.js', () => ({ resolveOrCreateContact: mocked.resolve }));
vi.mock('../src/modules/chat/message-handler.js', () => ({ handleIncomingMessage: vi.fn().mockResolvedValue(true) }));

describe.runIf(process.env.CHATBOT_REDIS_TEST === '1')('Zalo sync admissions and status with a local Redis fixture', () => {
  let dir: string;
  let process: ChildProcess;
  let app: FastifyInstance;
  const active = (id: string) => ({ id, orgId: 'org', ownerUserId: 'owner', status: 'connected', archivedAt: null, privacyMode: 'sub' });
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
    mocked.historyRuns.clear();
    await mocked.redis?.flushdb();
    mocked.grant.mockResolvedValue(true);
    mocked.actor.mockResolvedValue({ role: 'owner' });
    mocked.account.mockImplementation(async ({ where }) => where.orgId === 'org' && ['nick', 'another'].includes(where.id) ? active(where.id) : null);
    mocked.accounts.mockResolvedValue([active('nick'), active('another')]);
    mocked.resolve.mockResolvedValue({ created: true });
  });

  it('isolates maintenance from the public history lookup while sharing its account lease', async () => {
    const account = { orgId: 'org', accountId: 'nick' };
    const store = new ZaloSyncOperations(mocked.redis!);
    const otherProcess = new ZaloSyncOperations(mocked.redis!);
    const started = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const work = store.maintain(account, async () => {
      started.resolve();
      await paused.promise;
      return 7;
    });
    try {
      await started.promise;
      expect(await otherProcess.read(account, { target: 'history' })).toBeNull();
      expect(await otherProcess.start(account, 'owner', 'history', 'new', true)).toBeNull();
      expect(await otherProcess.maintain(account, async () => 99)).toBeNull();
    } finally { paused.resolve(); }
    expect(await work).toEqual({ value: 7 });
    expect((await otherProcess.start(account, 'owner', 'history', 'new', true))?.requestStatus).toBe('accepted');
  });

  it('fences backup staging against cancellation and scopes phone jobs to the consenting actor', async () => {
    const account = { orgId: 'org', accountId: 'nick' };
    const store = new ZaloSyncOperations(mocked.redis!);
    const stageKey = 'fixture:phone-stage';
    const first = (await store.start(account, 'owner', 'phone-probe', 'initial', true))!.operation;
    expect(await store.read(account, { target: 'phone-probe', actorId: 'other' })).toBeNull();
    expect(await store.read(account, { target: 'phone-probe', actorId: 'owner' })).toEqual(first);
    expect(await store.changePhoneStage(account, first.operationId, stageKey, Buffer.from('encrypted fixture'), 60)).toBe(1);
    expect((await store.start(account, 'other', 'phone-probe', 'second-actor', true))?.requestStatus).toBe('busy');
    expect(await store.cancel(account, first.operationId, first, stageKey)).toBeTruthy();
    expect(await mocked.redis!.exists(stageKey)).toBe(0);
    expect(await store.changePhoneStage(account, first.operationId, stageKey, Buffer.from('stale fixture'), 60)).toBe(0);
    const second = (await store.start(account, 'other', 'phone-probe', 'new', true))!.operation;
    await store.changePhoneStage(account, second.operationId, stageKey, Buffer.from('new fixture'), 60);
    expect(await store.changePhoneStage(account, first.operationId, stageKey)).toBe(0);
    expect(await mocked.redis!.exists(stageKey)).toBe(1);
  });

  it('keeps a phone probe private and refuses a same-organization administrator who is not the nick owner', async () => {
    vi.stubEnv('ZALO_PHONE_PROBE_ACCOUNT_ID', 'nick');
    vi.stubEnv('ZALO_PHONE_PROBE_HOSTS', 'download.zalo.me');
    const account = { orgId: 'org', accountId: 'nick' };
    const store = new ZaloSyncOperations(mocked.redis!);
    const job = await store.start(account, 'owner', 'phone-probe', 'probe', true);
    const operationId = job!.operation.operationId;
    try {
      expect((await app.inject({ url: path('nick') })).json()).toEqual({ operation: null });
      expect((await app.inject({ url: path('nick') + '/' + operationId })).statusCode).toBe(404);
      const target = '/api/v1/zalo-accounts/nick/phone-history-probe';
      const testAccount = { ...active('nick'), privacyMode: 'sub' };
      mocked.account.mockResolvedValueOnce({ ...testAccount, ownerUserId: 'other-owner' });
      expect((await app.inject({ url: target })).json()).toEqual({ enabled: false });
      mocked.account.mockResolvedValueOnce(testAccount);
      expect((await app.inject({ url: target })).json()).toMatchObject({ enabled: true, operation: { operationId } });
    } finally { vi.unstubAllEnvs(); }
  });

  it('enables phone sync on every owned nick even with old account and feature flags present', async () => {
    vi.stubEnv('ZALO_PHONE_PROBE_ACCOUNT_ID', 'nick');
    vi.stubEnv('ZALO_PHONE_SYNC_ENABLED', '0');
    try {
      for (const id of ['nick', 'another']) {
        const response = await app.inject({ url: '/api/v1/zalo-accounts/' + id + '/phone-history-probe' });
        expect(response.json()).toEqual({ enabled: true, retained: false, operation: null });
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('cancels an active run without allowing the unblocked runner to overwrite it', async () => {
    const account = { orgId: 'org', accountId: 'nick' };
    const store = new ZaloSyncOperations(mocked.redis!);
    const started = Promise.withResolvers<void>();
    const continueRun = Promise.withResolvers<void>();
    const admission = await store.start(account, 'owner', 'history', 'cancel-me', true);
    const id = admission!.operation.operationId;
    const runner = store.run(account, id, async checkpoint => {
      started.resolve();
      await continueRun.promise;
      await checkpoint();
      return { status: 'completed' };
    });
    try {
      await started.promise;
      const running = await store.read(account, { operationId: id });
      await expect(store.cancel(account, id, running!)).resolves.toMatchObject({ code: 'ZALO_SYNC_CANCELLED' });
    } finally { continueRun.resolve(); }
    await expect(runner).resolves.toBeNull();
    await expect(store.read(account, { operationId: id })).resolves.toMatchObject({ code: 'ZALO_SYNC_CANCELLED' });
  });

  it('does not acknowledge a pre-existing Redis admission until its durable receipt is recorded', async () => {
    const account = { orgId: 'org', accountId: 'nick' };
    const store = new ZaloSyncOperations(mocked.redis!);
    mocked.api.mockReturnValue({ api: {}, status: 'connected', orgId: 'org', epoch: 1 });
    const reserved = await store.start(account, 'owner', 'history', 'waiting-for-receipt', true);
    const beforeCommit = await submit('nick', 'history', 'waiting-for-receipt');
    expect(beforeCommit.statusCode).toBe(503);
    expect(beforeCommit.json()).toMatchObject({ code: 'ZALO_SYNC_RECEIPT_PENDING' });

    const id = reserved!.operation.operationId;
    mocked.historyRuns.set(id, { ...account, actorId: 'owner', key: 'waiting-for-receipt', operation: reserved!.operation });
    const afterCommit = await submit('nick', 'history', 'waiting-for-receipt');
    expect(afterCommit.statusCode).toBe(202);
    expect(afterCommit.json()).toMatchObject({ requestStatus: 'existing', operation: { operationId: id } });
  });
  it('runs both sources under the same requested operation and keeps their results separate', async () => {
    vi.stubEnv('ZALO_PHONE_PROBE_ACCOUNT_ID', 'nick');
    vi.stubEnv('ZALO_PHONE_PROBE_HOSTS', '');
    vi.stubEnv('ZALO_PHONE_PROBE_DISCOVER_HOST', '1');
    const listener = new EventEmitter();
    const requestOldMessages = vi.fn(() => queueMicrotask(() => listener.emit('old_messages', [], 0, false)));
    Object.assign(listener, { requestOldMessages });
    const getAllGroups = vi.fn().mockResolvedValue({ gridVerMap: {} });
    const api = {
      listener, getAllGroups, getAllFriends: vi.fn().mockResolvedValue([]),
      requestSyncFromPhone: async ({ publicKeyBase64 }: { publicKeyBase64: string }) => {
        queueMicrotask(() => {
          listener.emit('sync_event', { type: 'user_confirm', data: { public_key: publicKeyBase64, user_action: 1 } });
          listener.emit('sync_event', { type: 'syncmsg_info', data: { public_key: publicKeyBase64,
            url: 'https://trans-bin.zaloapp.com/fixture', file_size: 32, from_seq_id: 0, is_full_transfer: 1,
            encrypted_key: 'fixture', checksum_code: 'fixture' } });
        });
        return { success: true };
      },
      cancelPullMobile: vi.fn().mockResolvedValue({}),
    };
    mocked.api.mockReturnValue({ api, status: 'connected', orgId: 'org', epoch: 1 });
    const path = '/api/v1/zalo-accounts/nick/phone-history-probe';
    try {
      const response = await app.inject({ method: 'POST', url: path,
        payload: { syncAll: true, confirm: true, idempotencyKey: 'both-sources' } });
      expect(response.statusCode, response.body).toBe(202);
      await vi.waitFor(async () => {
        const status = (await app.inject({ url: path })).json().operation;
        expect(status).toMatchObject({ status: 'partial', sources: {
          phone: { code: 'ZALO_PHONE_BACKUP_HOST_OBSERVED' },
          history: { result: { dmPagesRequested: 1, messagesBackfilled: 0 } },
        } });
      });
      expect(getAllGroups).toHaveBeenCalledOnce();
      expect(requestOldMessages).toHaveBeenCalledOnce();
    } finally { vi.unstubAllEnvs(); }
  });

  it('publishes live progress before completion', async () => {
    const store = new ZaloSyncOperations(mocked.redis!);
    const account = { orgId: 'org', accountId: 'nick' };
    const job = await store.start(account, 'owner', 'history', 'live-progress', true);
    const id = job!.operation.operationId;
    const paused = Promise.withResolvers<void>();
    const run = store.run(account, id, async (_check, progress) => {
      await progress({ messagesBackfilled: 14 });
      await paused.promise;
      return { status: 'completed', result: { messagesBackfilled: 15 } };
    });
    try {
      await vi.waitFor(async () => expect(await store.read(account, { operationId: id }))
        .toMatchObject({ status: 'pending', result: { messagesBackfilled: 14 } }));
    } finally { paused.resolve(); await run; }
    await expect(store.read(account, { operationId: id }))
      .resolves.toMatchObject({ status: 'completed', result: { messagesBackfilled: 15 } });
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
      const repeat = await submit('nick', 'history', 'intent');
      expect(repeat.json()).toMatchObject({ requestStatus: 'existing', operation: { operationId, status: 'pending' } });
      const other = await submit('nick', 'history', 'other-intent');
      expect(other.json()).toMatchObject({ requestStatus: 'busy', operation: { operationId, status: 'pending' } });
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
