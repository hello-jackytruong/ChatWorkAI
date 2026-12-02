import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  revoke: false, recheck: vi.fn(), start: vi.fn(), run: vi.fn(), getAllFriends: vi.fn(),
  getApi: vi.fn(), recordOutcome: vi.fn(), upsertContact: vi.fn(),
}));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: Record<string, unknown>) => {
    request.user = { id: 'operator', orgId: 'org-a', role: 'owner' };
    request.mcpPatNickScope = ['nick-a'];
    request.mcpProvenance = { orgId: 'org-a', actorId: 'operator', source: 'pat' };
  },
}));
vi.mock('../src/modules/mcp-auth/workspace-policy.js', () => ({ authorizeMcpDispatch: fixture.recheck }));
vi.mock('../src/modules/mcp-auth/workspace-job-audit.js', () => ({ recordMcpJobOutcome: fixture.recordOutcome }));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: async () => true }));
vi.mock('../src/shared/database/prisma-client.js', () => ({
  prisma: {
    user: { findFirst: async () => ({ role: 'owner' }) },
    zaloAccount: { findFirst: async () => ({ id: 'nick-a', orgId: 'org-a', ownerUserId: 'operator',
      privacyMode: 'sub', archivedAt: null, status: 'connected' }) },
  },
}));
vi.mock('../src/shared/redis-client.js', () => ({ getRedis: async () => ({ status: 'ready' }) }));
vi.mock('../src/shared/zalo-operations.js', () => ({ zaloOps: { getAllFriends: fixture.getAllFriends } }));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({ zaloPool: { getInstance: fixture.getApi } }));
vi.mock('../src/modules/contacts/resolve-contact.js', () => ({ resolveOrCreateContact: fixture.upsertContact }));
vi.mock('../src/modules/zalo/zalo-sync-operations.js', () => ({
  ZaloSyncOperations: class {
    start = fixture.start;
    run = fixture.run;
  },
}));

const { zaloSyncRoutes } = await import('../src/modules/zalo/zalo-sync-routes.js');
let app: ReturnType<typeof Fastify>;
const post = (target = 'contacts') => app.inject({ method: 'POST', url: '/api/v1/zalo-accounts/nick-a/sync-operations',
  payload: { target, idempotencyKey: 'fixture', confirm: true } });

beforeEach(async () => {
  vi.resetAllMocks();
  fixture.revoke = false;
  fixture.recheck.mockImplementation(async (_provenance, _serialize, receive) => {
    if (fixture.revoke) return 'MCP_CONNECTION_REVOKED';
    receive?.(['nick-a']);
    return null;
  });
  fixture.getApi.mockReturnValue({ api: {}, epoch: 1, orgId: 'org-a', status: 'connected' });
  fixture.start.mockResolvedValue({ requestStatus: 'accepted', operation: { operationId: 'sync-job', status: 'pending' } });
  fixture.getAllFriends.mockResolvedValue([{ uid: 'fixture-user' }]);
  app = Fastify();
  await app.register(zaloSyncRoutes);
});
afterEach(() => app.close());

it('denies a revoked token before creating a sync operation', async () => {
  fixture.revoke = true;
  expect((await post()).statusCode).toBe(403);
  expect(fixture.start).not.toHaveBeenCalled();
  expect(fixture.getAllFriends).not.toHaveBeenCalled();
});

it('rechecks the token when an admitted sync starts and before the first SDK read', async () => {
  fixture.run.mockImplementationOnce(async (_scope, _opId, run) => {
    fixture.revoke = true;
    return run(async () => {});
  });
  expect((await post()).statusCode).toBe(202);
  await vi.waitFor(() => expect(fixture.recordOutcome).toHaveBeenCalledWith(
    expect.objectContaining({ source: 'pat' }), 'sync-job', 'zalo_sync_job', 'denied', 'MCP_CONNECTION_REVOKED'));
  expect(fixture.getAllFriends).not.toHaveBeenCalled();
  expect(fixture.upsertContact).not.toHaveBeenCalled();
});

it('discards SDK results when the token was revoked during the remote read', async () => {
  fixture.run.mockImplementationOnce(async (_scope, _opId, run) => run(async () => {}));
  fixture.getAllFriends.mockImplementationOnce(async () => {
    fixture.revoke = true;
    return [{ uid: 'fixture-user' }];
  });
  expect((await post()).statusCode).toBe(202);
  await vi.waitFor(() => expect(fixture.recordOutcome).toHaveBeenCalledWith(
    expect.objectContaining({ source: 'pat' }), 'sync-job', 'zalo_sync_job', 'denied', 'MCP_CONNECTION_REVOKED'));
  expect(fixture.upsertContact).not.toHaveBeenCalled();
});

it('restricts history ingestion on the shared REST route', async () => {
  const result = await post('history');
  expect(result.statusCode).toBe(403);
  expect(result.json()).toMatchObject({ code: 'ZALO_SYNC_HISTORY_WEB_ONLY', webPath: '/settings/channels/zalo' });
  expect(fixture.start).not.toHaveBeenCalled();
});
