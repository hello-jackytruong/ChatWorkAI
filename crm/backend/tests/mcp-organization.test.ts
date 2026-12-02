import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const settings = new Map<string, string>();
  const operationResults = new Map<string, string>();
  const credentials: { orgId: string; expiresAt: Date; revokedAt: Date | null; updatedAt: Date; fingerprint: string }[] = [];
  return {
    settings, operationResults, credentials,
    actor: { id: 'staff-a', orgId: 'org-a', role: 'member', email: 'a@example.test' },
    grants: new Set<string>(),
    provision: vi.fn(async () => ({ chatId: 'private-chat-id' })),
    generateLink: vi.fn(() => 'private-link-code'),
    deliver: vi.fn(),
    notify: vi.fn(),
    lookup: vi.fn(),
    notificationType: 'password_reset',
    data: {
      user: { findFirst: vi.fn(async () => ({ id: 'staff-a', fullName: 'Nhân viên thử', phone: '0901000001' })) },
      organization: { findUnique: vi.fn(async () => ({ systemNotifyZaloAccountId: 'nick-a' })) },
      phoneSearchEvent: { create: vi.fn() },
      systemNotifyRecipient: {
        findUnique: vi.fn(async () => ({ threadIdInSenderView: 'old-private-uid' })),
        upsert: vi.fn(async () => ({ lastVerifiedAt: new Date(0), verifyCode: 'private-verify-code' })),
      },
      systemNotification: {
        findMany: vi.fn(async () => [{ id: 'notification-a', type: 'password_reset', title: 'Reset', content: 'temp-password-123', status: 'failed' }]),
        count: vi.fn(async () => 1),
        groupBy: vi.fn(async () => []),
        findFirst: vi.fn(async () => ({ id: 'notification-a', type: state.notificationType, title: 'Reset', content: 'temp-password-123', status: 'failed', targetUserId: 'staff-a' })),
      },
      appSetting: {
        findFirst: vi.fn(async ({ where }) => settings.has(where.settingKey) ? { valuePlain: settings.get(where.settingKey), updatedAt: new Date(0) } : null),
        upsert: vi.fn(async ({ create }) => { settings.set(create.settingKey, create.valuePlain); }),
      },
      publicApiCredential: {
        findFirst: vi.fn(async ({ where }: { where: { orgId: string } }) =>
          credentials.find((entry) => entry.orgId === where.orgId && !entry.revokedAt && entry.expiresAt > new Date()) ?? null),
      },
      integration: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
      syncLog: { findMany: vi.fn() },
      activityLog: { create: vi.fn() },
      telegramUserLink: { findFirst: vi.fn(async () => null) },
      zaloAccount: {
        findFirst: vi.fn(async () => ({ id: 'nick-a', status: 'connected' })),
        findMany: vi.fn(async () => [{ id: 'nick-a', displayName: 'Accessible nick' }]),
      },
      conversation: { count: vi.fn(async () => 1) },
      appointment: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
      telegramBridgeConfig: { updateMany: vi.fn() },
    },
  };
});
vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: state.data, tenantTransaction: (action: (data: typeof state.data) => unknown) => action(state.data) }));
vi.mock('../src/shared/utils/logger.js', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => { req.user = state.actor; },
  requireActiveUser: async () => {},
}));
vi.mock('../src/modules/rbac/rbac-middleware.js', () => ({
  requireGrant: (resource: string, action: string) => async (_req: any, reply: any) => {
    if (!state.grants.has(resource + ':' + action)) return reply.code(403).send({ error: 'forbidden' });
  },
}));
vi.mock('../src/modules/zalo/zalo-scope.js', () => ({
  getZaloScope: async () => ({ isOrgAdmin: false, accessibleIds: ['nick-a'] }),
  requireAccountVisible: async (_req: any, reply: any, id: string) =>
    id === 'nick-a' ? { id, orgId: 'org-a' } : (reply.code(403).send({ error: 'denied' }), null),
  requireAccountManagement: async (_req: any, reply: any, id: string) =>
    id === 'nick-a' ? { id, orgId: 'org-a' } : (reply.code(403).send({ error: 'denied' }), null),
}));
vi.mock('../src/shared/telegram-bridge-config.js', () => ({
  isTelegramBridgeConfigured: () => true,
  getNickBridgeConfig: async () => ({ orgId: 'org-a', enabled: true, telegramChatId: 'private-chat-id' }),
}));
vi.mock('../src/modules/integrations/providers/telegram-bridge/provisioner.js', () => ({
  isProvisionerConfigured: () => true, provisionNickGroup: state.provision,
}));
vi.mock('../src/modules/integrations/providers/telegram-bridge/link.js', () => ({
  generateLinkCode: state.generateLink, LINK_CODE_TTL_MINUTES: 60,
}));
vi.mock('../src/modules/integrations/sync-engine.js', () => ({ runSync: vi.fn() }));
vi.mock('../src/modules/api/webhook-service.js', () => ({ emitWebhook: state.deliver, deliverWebhook: state.deliver }));
vi.mock('../src/modules/system-notifications/system-notify-service.js', () => ({
  resolveSystemNotifyRecipient: vi.fn(), resolveUidBySenderFindUser: state.lookup, sendSystemNotificationToUser: state.notify,
}));
vi.mock('../src/modules/chatbot/schema-readiness.js', () => ({ chatbotSchemaReady: async () => false }));
vi.mock('../src/modules/contacts/contact-scope.js', () => ({
  getContactScope: async () => ({ isOrgAdmin: false, accessibleContactIds: ['contact-a'] }),
}));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({ zaloPool: { getStatus: () => 'connected' } }));
vi.mock('../src/shared/zalo-operations.js', () => ({ zaloOps: {} }));
vi.mock('../src/shared/storage/minio-client.js', () => ({ uploadBuffer: vi.fn() }));
vi.mock('../src/shared/redis-client.js', () => ({
  getRedis: async () => ({
    set: async (key: string, value: string, _unit: string, _seconds: number, mode?: string) => {
      if (mode === 'NX' && state.operationResults.has(key)) return null;
      state.operationResults.set(key, value);
      return 'OK';
    },
    get: async (key: string) => state.operationResults.get(key) ?? null,
  }),
}));

const { integrationRoutes } = await import('../src/modules/integrations/integration-routes.js');
const { webhookSettingsRoutes } = await import('../src/modules/api/webhook-settings-routes.js');
const { telegramBridgeRoutes } = await import('../src/modules/integrations/providers/telegram-bridge/telegram-bridge-routes.js');

const { notificationRoutes } = await import('../src/modules/notifications/notification-routes.js');
const { systemNotifyRoutes } = await import('../src/modules/system-notifications/system-notify-routes.js');

const mcp = { 'x-zalocrm-mcp-client': 'stdio' };
const base = '/api/v1';
function fixture() {
  const app = Fastify();
  app.register(integrationRoutes);
  app.register(webhookSettingsRoutes);
  app.register(telegramBridgeRoutes);
  app.register(systemNotifyRoutes);
  app.register(notificationRoutes);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.grants.clear();
  state.settings.clear();
  state.operationResults.clear();
  state.credentials.length = 0;
  state.notificationType = 'password_reset';
});

describe('organization MCP boundaries', () => {
  it('requires Public API permissions for credential handoff and exposes only safe scoped-key status', async () => {
    const app = fixture();
    const legacyKey = 'retired-fixture-credential';
    state.settings.set('public_api_key', legacyKey);
    const path = base + '/settings/api-key';
    const handoff = () => app.inject({ method: 'GET', url: path + '/rotation-handoff', headers: mcp });
    const read = () => app.inject({ method: 'GET', url: path, headers: mcp });

    state.grants.add('webhook:access');
    state.grants.add('webhook:create');
    expect((await handoff()).statusCode).toBe(403);
    expect((await read()).statusCode).toBe(403);

    state.grants.add('public_api:access');
    expect((await handoff()).statusCode).toBe(403);
    expect((await read()).json()).toEqual({ configured: false, updatedAt: null });

    state.grants.add('public_api:create');
    const result = await handoff();
    expect(result.statusCode).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.json()).toEqual({
      status: 'requires_web', settingsPath: '/settings/dev/api', configured: false, updatedAt: null,
    });
    expect(result.body).not.toContain(legacyKey);

    const updatedAt = new Date('2026-01-01T09:00:00Z');
    const active = { expiresAt: new Date(Date.now() + 60_000), revokedAt: null, updatedAt, fingerprint: 'fixture-fingerprint' };
    state.credentials.push(
      { ...active, orgId: 'other-org' },
      { ...active, orgId: 'org-a', expiresAt: new Date(0) },
      { ...active, orgId: 'org-a', revokedAt: new Date(0) },
    );
    expect((await read()).json()).toEqual({ configured: false, updatedAt: null });
    state.credentials.push({ ...active, orgId: 'org-a' });
    const metadata = await read();
    expect(metadata.headers['cache-control']).toBe('no-store');
    expect(metadata.json()).toEqual({ configured: true, updatedAt: updatedAt.toISOString() });
    expect((await handoff()).json()).toEqual({
      status: 'requires_web', settingsPath: '/settings/dev/api', configured: true, updatedAt: updatedAt.toISOString(),
    });
    expect(state.data.publicApiCredential.findFirst).toHaveBeenCalledWith({
      where: { orgId: 'org-a', revokedAt: null, expiresAt: { gt: expect.any(Date) } },
      orderBy: { updatedAt: 'desc' },
      select: { updatedAt: true },
    });

    const direct = await app.inject({ method: 'POST', url: path + '/generate', headers: mcp });
    expect(direct.statusCode).toBe(403);
    expect(direct.json()).toEqual({ code: 'USE_WEB_FOR_API_KEY' });
    expect(state.settings.get('public_api_key')).toBe(legacyKey);
    expect(state.data.appSetting.upsert).not.toHaveBeenCalled();
    await app.close();
  });

  it('checks the individual nick before Telegram status, handoff, or provisioning', async () => {
    const app = fixture();
    state.grants.add('settings:edit');
    state.grants.add('zalo_account:access');
    for (const [method, url] of [
      ['GET', '/telegram-bridge/nick-b/status'], ['GET', '/telegram-bridge/nick-b/link-handoff'],
      ['POST', '/telegram-bridge/provision/nick-b'],
    ] as const) {
      const denied = await app.inject({ method, url: base + url, headers: mcp });
      expect(denied.statusCode).toBe(403);
      expect(denied.body).not.toMatch(/private-chat-id|botConfigured/);
    }
    expect(state.provision).not.toHaveBeenCalled();
    const status = await app.inject({ method: 'GET', url: base + '/telegram-bridge/nick-a/status', headers: mcp });
    expect(status.json()).toMatchObject({ enabled: true });
    expect(status.body).not.toContain('private-chat-id');
    const handoff = await app.inject({ method: 'GET', url: base + '/telegram-bridge/nick-a/link-handoff', headers: mcp });
    expect(handoff.json()).toMatchObject({ status: 'requires_web' });
    expect(state.generateLink).not.toHaveBeenCalled();
    const enable = () => app.inject({
      method: 'POST', url: base + '/telegram-bridge/provision/nick-a', headers: mcp, payload: { operationId: 'bridge-1' },
    });
    expect((await enable()).json()).toEqual({ ok: true, enabled: true });
    expect((await enable()).json()).toEqual({ ok: true, enabled: true });
    expect(state.provision).toHaveBeenCalledOnce();
    await app.close();
  });

  it('projects integration state and log metadata without config or raw connector errors', async () => {
    const app = fixture();
    const integration = {
      id: 'int-a', orgId: 'org-a', type: 'zapier', name: 'Zapier', enabled: true,
      config: { webhookUrl: 'https://example.test/private-secret' },
      syncLogs: [{ id: 'log-a', status: 'failed', errorMessage: 'private-secret' }],
    };
    state.data.integration.findMany.mockResolvedValue([integration]);
    state.data.integration.findFirst.mockResolvedValue(integration);
    const read = () => app.inject({ method: 'GET', url: base + '/integrations', headers: mcp });
    expect((await read()).statusCode).toBe(403);
    state.grants.add('settings:access');
    const result = await read();
    expect(result.statusCode).toBe(200);
    expect(result.json()[0]).toMatchObject({ id: 'int-a', configured: true });
    expect(result.body).not.toContain('private-secret');
    expect(result.json()[0]).not.toHaveProperty('config');
    await app.close();
  });

  it('records a blocked test and does not repeat an outbound webhook request on the same operation', async () => {
    const app = fixture();
    state.grants.add('webhook:edit');
    state.settings.set('webhook_url', 'https://example.test/private-secret');
    state.deliver.mockResolvedValue({ status: 'blocked' });
    const test = () => app.inject({
      method: 'POST', url: base + '/settings/webhook/test', headers: mcp, payload: { operationId: 'test-1' },
    });
    expect((await test()).json()).toEqual({ status: 'blocked' });
    expect((await test()).json()).toEqual({ status: 'blocked' });
    expect(state.deliver).toHaveBeenCalledTimes(1);
    const conflict = await app.inject({
      method: 'POST', url: base + '/settings/webhook/test', headers: mcp, payload: { operationId: 'test-1', extra: true },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().code).toBe('OPERATION_ID_CONFLICT');
    await app.close();
  });
});

it('redacts credential notifications and rejects credential replay while deduplicating ordinary test sends', async () => {
  const app = fixture();
  state.grants.add('settings:access');
  state.grants.add('settings:edit');
  state.notify.mockResolvedValue({ id: 'send-a', status: 'sent', channel: 'zalo', content: 'private-test-content' });
  const logs = await app.inject({ method: 'GET', url: base + '/system-notifications/logs?limit=5&offset=1', headers: mcp });
  expect(logs.json()).toMatchObject({ total: 1, limit: 5, offset: 1 });
  expect(logs.body).not.toContain('temp-password-123');

  const retry = await app.inject({
    method: 'POST', url: base + '/system-notifications/logs/notification-a/retry', headers: mcp, payload: { operationId: 'r1' },
  });
  expect(retry.statusCode).toBe(409);
  expect(state.notify).not.toHaveBeenCalled();
  const send = () => app.inject({
    method: 'POST', url: base + '/system-notifications/test', headers: mcp,
    payload: { targetUserId: 'staff-a', operationId: 'test-1' },
  });
  const first = await send();
  expect(first.json()).toMatchObject({ ok: true, notification: { id: 'send-a', status: 'sent', channel: 'zalo' } });
  expect(first.body).not.toContain('private-test-content');
  expect((await send()).body).toBe(first.body);
  expect(state.notify).toHaveBeenCalledTimes(1);
  await app.close();
});

it('lists computed personal notifications in the caller nick and contact scope', async () => {
  const app = fixture();
  const own = await app.inject({ method: 'GET', url: base + '/notifications', headers: mcp });
  expect(own.statusCode, own.body).toBe(200);
  expect(own.json().notifications.map((item: { id: string }) => item.id)).toEqual(['unreplied']);
  expect(state.data.conversation.count).toHaveBeenCalledWith({
    where: expect.objectContaining({ orgId: 'org-a', zaloAccountId: { in: ['nick-a'] } }),
  });
  expect(state.data.appointment.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ orgId: 'org-a', contactId: { in: ['contact-a'] } }),
  }));
  const orgNotifications = await app.inject({ method: 'GET', url: base + '/system-notifications/logs', headers: mcp });
  expect(orgNotifications.statusCode).toBe(403);
  await app.close();
});

it('verifies a recipient once, and returns liveness without private Zalo IDs or verification codes', async () => {
  const app = fixture();
  state.lookup.mockResolvedValue({ uid: 'private-uid', result: 'found', nameMatched: true, zaloName: 'Nhân viên thử' });
  const check = () => app.inject({
    method: 'POST', url: base + '/system-notifications/recipients/staff-a/check-live', headers: mcp,
    payload: { operationId: 'recipient-check' },
  });
  expect((await check()).statusCode).toBe(403);
  expect(state.lookup).not.toHaveBeenCalled();
  state.grants.add('settings:edit');
  const first = await check();
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({ ok: true, found: true, verdict: 'updated' });
  expect(first.body).not.toMatch(/private-uid|private-verify-code/);
  expect((await check()).body).toEqual(first.body);
  expect(state.lookup).toHaveBeenCalledOnce();
  await app.close();
});
