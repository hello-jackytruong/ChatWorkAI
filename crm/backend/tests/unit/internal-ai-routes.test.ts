import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aiRoutes } from '../../src/modules/ai/ai-routes.js';
import { parseAppointmentFromText } from '../../src/modules/ai/ai-service.js';
import { shouldTriggerAi } from '../../src/modules/ai/ai-virtual-chat-service.js';
import { invalidateModelCache } from '../../src/modules/ai/providers/list-models.js';
import { DailyQuotaExceeded } from '../../src/modules/chatbot/engine/quota.js';

const f = vi.hoisted(() => ({
  prisma: {
    aiConfig: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    appSetting: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
    conversation: { findFirst: vi.fn() }, contact: { findFirst: vi.fn(), update: vi.fn() },
    message: { findFirst: vi.fn() }, zaloAccount: { findFirst: vi.fn() }, zaloAccountAccess: { findFirst: vi.fn() },
    friend: { findFirst: vi.fn() }, user: { findFirst: vi.fn() }, appointment: { findFirst: vi.fn() },
    contactAccess: { findFirst: vi.fn() }, aiSuggestion: { create: vi.fn() },
    aiSuggestionApplied: { create: vi.fn() }, activityLog: { create: vi.fn() },
  },
  grant: vi.fn(), contactVisible: vi.fn(), contactEditable: vi.fn(), zaloScope: vi.fn(),
  meter: vi.fn(), usage: vi.fn(), fetch: vi.fn(), unlock: vi.fn(), logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock('../../src/shared/database/prisma-client.js', () => ({ prisma: f.prisma, tenantTransaction: (callback: any) => callback({ ...f.prisma, $executeRaw: async () => null }) }));
vi.mock('../../src/shared/utils/logger.js', () => ({ logger: f.logger }));
vi.mock('../../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: any) => { request.user = { id: 'seller', orgId: request.headers['test-org'] ?? 'org-a', role: 'member' }; },
}));
vi.mock('../../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: f.grant }));
vi.mock('../../src/modules/contacts/contact-scope.js', async (original) => ({
  ...await original<typeof import('../../src/modules/contacts/contact-scope.js')>(), assertContactVisible: f.contactVisible,
}));
vi.mock('../../src/modules/zalo/zalo-scope.js', () => ({ getZaloScope: f.zaloScope, DISPLAYABLE_NICK_WHERE: {} }));
vi.mock('../../src/modules/privacy/session-service.js', () => ({ resolveSession: f.unlock }));
vi.mock('../../src/modules/chatbot/engine/quota.js', () => ({
  meteredSales: f.meter, readSalesUsage: f.usage,
  DailyQuotaExceeded: class extends Error { constructor() { super('AI daily quota exceeded'); } },
}));

const initialConfig = {
  provider: 'openai', model: 'gpt-4o', enabled: true, maxDaily: 50, aiAssistantEnabled: true,
  aiAssistantPromptTemplate: 'Internal prompt', aiAssistantSkipNoisePattern: 'noise',
};
const publicNick = { privacyMode: 'sub', ownerUserId: 'seller' };
const conversation = { id: 'conv', zaloAccountId: 'nick', contactId: 'contact', zaloAccount: publicNick };
let app: ReturnType<typeof Fastify>;
let configs: Map<string, typeof initialConfig>;
let key: string;

beforeEach(async () => {
  vi.resetAllMocks();
  invalidateModelCache('org-a', 'openai');
  vi.stubGlobal('fetch', f.fetch);
  key = 'fixture-provider-credential';
  configs = new Map([['org-a', { ...initialConfig }], ['org-b', { ...initialConfig, model: 'gpt-4.1', maxDaily: 100 }]]);
  f.prisma.aiConfig.findUnique.mockImplementation(async ({ where }) => configs.get(where.orgId));
  const updateConfig = (where: { orgId: string }, data: Partial<typeof initialConfig>) => {
    const row = { ...configs.get(where.orgId)!, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) };
    configs.set(where.orgId, row);
    return row;
  };
  f.prisma.aiConfig.update.mockImplementation(async ({ where, data }) => updateConfig(where, data));
  f.prisma.aiConfig.updateMany.mockImplementation(async ({ where, data }) => {
    const current = configs.get(where.orgId);
    if (current?.provider !== where.provider || current?.model !== where.model) return { count: 0 };
    updateConfig(where, data);
    return { count: 1 };
  });
  f.prisma.appSetting.findUnique.mockImplementation(async ({ where }) => where.orgId_settingKey.settingKey === 'ai_openai_api_key' && key ? { valuePlain: key } : null);
  f.prisma.appSetting.findMany.mockImplementation(async ({ where }) => where.settingKey.in.includes('ai_openai_api_key') && key ? [{ settingKey: 'ai_openai_api_key', valuePlain: key }] : []);
  f.prisma.conversation.findFirst.mockImplementation(async ({ where, include }) => {
    if (where.id !== 'conv' || where.orgId !== 'org-a') return null;
    return include ? { ...conversation, contact: { fullName: 'Customer' }, messages: [{ senderType: 'contact', senderName: 'Customer', content: 'Conversation fixture', sentAt: new Date(0) }] } : conversation;
  });
  f.prisma.message.findFirst.mockImplementation(async ({ where }) => where.id === 'msg' ? {
    conversationId: 'conv', conversation, senderType: 'ai_assistant', metadata: { extracted: { occupation: 'Engineer' } },
  } : null);
  f.prisma.contact.findFirst.mockResolvedValue({ id: 'contact', fullName: 'Customer', tags: [], metadata: {}, notes: null });
  f.prisma.user.findFirst.mockResolvedValue({ id: 'peer', fullName: 'Teammate', isActive: true });
  f.prisma.friend.findFirst.mockResolvedValue({ lastInboundAt: new Date(0), zaloAccount: { ...publicNick, ownerUserId: 'peer' } });
  f.prisma.zaloAccount.findFirst.mockResolvedValue({ id: 'shared-nick', displayName: 'Peer nick', zaloUid: '42', ...publicNick, ownerUserId: 'peer' });
  f.grant.mockResolvedValue(true);
  f.contactVisible.mockResolvedValue(true);
  f.zaloScope.mockResolvedValue({ displayableIds: ['nick', 'shared-nick'], accessibleIds: ['nick', 'shared-nick'] });
  f.prisma.zaloAccountAccess.findFirst.mockResolvedValue({ permission: 'read' });
  f.meter.mockImplementation(async (_org, _max, work) => ({ result: await work(), reservationId: 'reservation' }));
  f.usage.mockResolvedValue(3);
  f.fetch.mockImplementation(async (_url, request) => new Response(JSON.stringify(request.method === 'POST'
    ? { choices: [{ message: { content: 'Fixture model output' } }] }
    : { data: [{ id: 'gpt-4o' }, { id: 'gpt-4.1' }] }), { status: 200 }));
  app = Fastify();
  await app.register(aiRoutes);
});

afterEach(async () => {
  await app.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const ai = '/api/v1/ai';
const apply = '/api/v1/contacts/contact/apply-ai-suggestion';
const handoff = { contactId: 'contact', targetUserId: 'peer', targetZaloAccountId: 'shared-nick' };
const suggestion = { messageId: 'msg', acceptedFields: [{ field: 'occupation', value: 'Engineer' }] };

it('requires AI grants before resolving configuration or contacting a provider', async () => {
  f.grant.mockResolvedValue(false);
  for (const path of ['providers', 'providers/openai/models', 'config', 'usage', 'assistant-config']) {
    expect((await app.inject({ url: `${ai}/${path}` })).statusCode).toBe(403);
  }
  for (const path of ['config', 'assistant-config', 'providers/openai']) {
    expect((await app.inject({ method: 'PUT', url: `${ai}/${path}`, payload: {} })).statusCode).toBe(403);
  }
  expect(f.prisma.aiConfig.findUnique).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
});

it('uses separate AI status and AI usage grants without exposing administrative config', async () => {
  f.grant.mockImplementation(async (_user, resource, action) => ['ai', 'ai_usage'].includes(resource) && action === 'access');
  const config = await app.inject({ url: `${ai}/config` });
  expect(config.statusCode).toBe(200);
  expect(config.json()).toEqual({ provider: 'openai', model: 'gpt-4o', maxDaily: 50, enabled: true });
  const usage = await app.inject({ url: `${ai}/usage` });
  expect(usage.statusCode).toBe(200);
  expect(usage.json()).toEqual({ usedToday: 3, maxDaily: 50, remaining: 47, enabled: true });
  expect(f.prisma.appSetting.findMany).not.toHaveBeenCalled();
  expect((await app.inject({ url: `${ai}/assistant-config` })).statusCode).toBe(403);
  expect((await app.inject({ url: `${ai}/providers` })).statusCode).toBe(403);
  for (const headers of [{ 'x-zalocrm-mcp-credential': 'verified-fixture' }, { 'x-zalocrm-mcp-client': 'stdio' }]) {
    const result = await app.inject({ url: `${ai}/config`, headers });
    expect(result.statusCode).toBe(403);
    expect(result.json().code).toBe('RBAC_FORBIDDEN');
  }
});

it('keeps the administrative AI configuration available with the AI edit grant', async () => {
  f.grant.mockImplementation(async (_user, resource, action) => resource === 'ai' && action === 'edit');
  const response = await app.inject({ url: `${ai}/config` });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ aiAssistantPromptTemplate: 'Internal prompt', availableProviders: expect.any(Array) });
  expect(response.body).not.toContain(key);
  f.prisma.appSetting.findMany.mockClear();
  const delegated = await app.inject({ url: `${ai}/config`, headers: { 'x-zalocrm-mcp-credential': 'verified-fixture' } });
  expect(delegated.statusCode).toBe(200);
  expect(delegated.json()).toEqual({ provider: 'openai', model: 'gpt-4o', maxDaily: 50, enabled: true });
  expect(f.prisma.appSetting.findMany).not.toHaveBeenCalled();
});

it('reads usage and retains omitted fields during concurrent config edits isolated by organization', async () => {
  const statuses = await Promise.all([
    app.inject({ method: 'PUT', url: `${ai}/config`, payload: { maxDaily: 60, enabled: false } }),
    app.inject({ method: 'PUT', url: `${ai}/assistant-config`, payload: { aiAssistantSkipNoisePattern: '' } }),
  ]);
  expect(statuses.map((r) => r.statusCode)).toEqual([200, 200]);
  expect((await app.inject({ url: `${ai}/assistant-config` })).json()).toMatchObject({
    aiAssistantSkipNoisePattern: '', aiAssistantPromptTemplate: 'Internal prompt', maxDaily: 60, enabled: false,
  });
  expect((await app.inject({ url: `${ai}/usage`, headers: { 'test-org': 'org-b' } })).json()).toEqual({
    usedToday: 3, maxDaily: 100, remaining: 97, enabled: true,
  });
  expect(shouldTriggerAi('Actual sale message', '')).toBe(true);
  expect(shouldTriggerAi('Actual sale message', 'actual')).toBe(false);
  const cleared = await app.inject({ method: 'PUT', url: `${ai}/assistant-config`, payload: { aiAssistantPromptTemplate: null } });
  expect(cleared.statusCode).toBe(200);
  const reread = (await app.inject({ url: `${ai}/assistant-config` })).json();
  expect(reread.aiAssistantPromptTemplate).toBe(reread.defaultPrompt);
  expect(configs.get('org-b')?.aiAssistantPromptTemplate).toBe('Internal prompt');
});

it('rejects a model from another provider and protects a matching provider/model pair', async () => {
  expect((await app.inject({ method: 'PUT', url: `${ai}/config`, payload: { provider: 'openai', model: 'claude-test' } })).statusCode).toBe(400);
  expect((await app.inject({ method: 'PUT', url: `${ai}/config`, payload: { provider: 'stranger', model: 'anything' } })).statusCode).toBe(400);
  expect((await app.inject({ method: 'PUT', url: `${ai}/config`, payload: { model: 'gpt-4.1' } })).statusCode).toBe(200);
  expect(configs.get('org-a')).toMatchObject({ provider: 'openai', model: 'gpt-4.1' });
});

it('keeps suggest, summarize, sentiment and rich formatting on their original usage flow', async () => {
  for (const [path, task] of [['suggest', 'reply_draft'], ['summarize/conv', 'summary'], ['sentiment/conv', 'sentiment']]) {
    const payload = path === 'suggest' ? { conversationId: 'conv', messageId: 'msg' } : undefined;
    const result = await app.inject({ method: 'POST', url: `${ai}/${path}`, payload });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject(task === 'sentiment' ? { label: 'neutral', reason: 'Fixture model output' } : { content: 'Fixture model output' });
    expect(f.prisma.aiSuggestion.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ orgId: 'org-a', conversationId: 'conv', type: task, id: 'reservation' }) });
    expect(f.fetch.mock.lastCall?.[1].body).toContain('Conversation fixture');
  }
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: '{"ranges":[]}' } }] })));
  expect((await app.inject({ method: 'POST', url: `${ai}/format-rich`, payload: { text: 'A fixture' } })).json()).toEqual({ text: 'A fixture', styles: [], source: 'ai' });
  expect(f.meter).toHaveBeenCalledTimes(4);
  expect(f.meter).toHaveBeenCalledWith('org-a', 50, expect.any(Function));
});

it('denies scoped, forged and private conversation sources before provider and quota', async () => {
  f.zaloScope.mockResolvedValueOnce({ displayableIds: [] });
  expect((await app.inject({ method: 'POST', url: `${ai}/suggest`, payload: { conversationId: 'conv' } })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: `${ai}/suggest`, payload: { conversationId: 'conv', messageId: 'wrong-id' } })).statusCode).toBe(404);
  f.prisma.conversation.findFirst.mockResolvedValueOnce({ ...conversation, zaloAccount: { privacyMode: 'main', ownerUserId: 'seller' } });
  const result = await app.inject({ method: 'POST', url: `${ai}/summarize/conv` });
  expect(result.statusCode).toBe(403);
  expect(result.json().code).toBe('PRIVACY_LOCKED');
  expect(f.meter).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
});

it.each([
  ['suggest', { conversationId: 'conv' }],
  ['summarize/conv', undefined],
  ['sentiment/conv', undefined],
])('denies %s when department scope includes the nick but its read ACL is missing', async (path, payload) => {
  f.zaloScope.mockResolvedValue({ displayableIds: ['nick'], accessibleIds: ['nick'] });
  f.prisma.conversation.findFirst.mockResolvedValueOnce({ ...conversation, zaloAccount: { ...publicNick, ownerUserId: 'peer' } });
  f.prisma.zaloAccount.findFirst.mockResolvedValueOnce({ ownerUserId: 'peer' });
  f.prisma.zaloAccountAccess.findFirst.mockResolvedValue(null);
  const result = await app.inject({ method: 'POST', url: `${ai}/${path}`, payload });
  expect(result.statusCode).toBe(403);
  expect(result.json().code).toBe('AI_SOURCE_FORBIDDEN');
  expect(f.meter).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.prisma.aiSuggestion.create).not.toHaveBeenCalled();
});

it('keeps handoff a template and denies out-of-scope contact, nick and forged recipients', async () => {
  const run = (payload = handoff) => app.inject({ method: 'POST', url: `${ai}/sales-handoff-message`, payload });
  expect((await run()).json()).toMatchObject({ source: 'template', targetZaloUid: '42', content: expect.stringContaining('Customer') });
  f.contactVisible.mockResolvedValueOnce(false);
  expect((await run()).statusCode).toBe(404);
  f.zaloScope.mockResolvedValueOnce({ displayableIds: ['nick'], accessibleIds: ['nick'] });
  expect((await run()).statusCode).toBe(403);
  f.prisma.friend.findFirst.mockResolvedValueOnce(null);
  expect((await run()).statusCode).toBe(404);
  expect(f.meter).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
});

it('applies only a real AI suggestion for the contact, with edit access and unlocked source', async () => {
  const run = (payload = suggestion) => app.inject({ method: 'PATCH', url: apply, payload });
  f.grant.mockResolvedValueOnce(false);
  expect((await run()).statusCode).toBe(403);
  f.prisma.contact.findFirst.mockResolvedValueOnce(null);
  expect((await run()).statusCode).toBe(404);
  expect((await run({ ...suggestion, messageId: 'mismatched' })).statusCode).toBe(404);
  f.prisma.message.findFirst.mockResolvedValueOnce({ conversation: { ...conversation, contactId: 'another-contact' }, senderType: 'ai_assistant' });
  expect((await run()).statusCode).toBe(404);
  f.prisma.message.findFirst.mockResolvedValueOnce({ conversation: { ...conversation, zaloAccount: { privacyMode: 'main', ownerUserId: 'seller' } }, senderType: 'ai_assistant', metadata: { extracted: { occupation: 'Engineer' } } });
  expect((await run()).json().code).toBe('PRIVACY_LOCKED');
  expect((await run({ ...suggestion, acceptedFields: [{ field: 'occupation', value: 'Forged value' }] })).statusCode).toBe(400);
  expect(f.prisma.contact.update).not.toHaveBeenCalled();
  expect((await run()).json()).toEqual({ ok: true, applied: ['occupation'] });
  expect(f.prisma.contact.update).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'contact', orgId: 'org-a' }), data: { occupation: 'Engineer' } });
  expect(f.prisma.aiSuggestionApplied.create).toHaveBeenCalledTimes(1);
});

it('blocks unsafe provider endpoints, strips upstream errors and marks provider fetches as no-redirect', async () => {
  expect((await app.inject({ method: 'PUT', url: `${ai}/providers/openai`, payload: { baseUrl: 'https://127.0.0.1', apiKey: 'blocked' } })).statusCode).toBe(400);
  expect(f.prisma.appSetting.upsert).not.toHaveBeenCalled();
  f.fetch.mockResolvedValueOnce(new Response('upstream exposed ' + key, { status: 502 }));
  const modelList = await app.inject({ url: `${ai}/providers/openai/models` });
  expect(modelList.json()).toMatchObject({ models: [], code: 'AI_PROVIDER_UNAVAILABLE' });
  expect(modelList.body).not.toContain(key);
  expect(JSON.stringify(f.logger.warn.mock.calls)).not.toContain(key);
  expect(f.fetch.mock.lastCall?.[1].redirect).toBe('error');
});

it('maps exhausted quota and disabled/missing provider without calling the model', async () => {
  const suggest = () => app.inject({ method: 'POST', url: `${ai}/suggest`, payload: { conversationId: 'conv' } });
  f.meter.mockRejectedValueOnce(new DailyQuotaExceeded(50, 50));
  expect((await suggest()).json().code).toBe('AI_QUOTA_EXCEEDED');
  configs.get('org-a')!.enabled = false;
  expect((await suggest()).json().code).toBe('AI_DISABLED');
  configs.get('org-a')!.enabled = true;
  key = '';
  expect((await suggest()).json().code).toBe('AI_PROVIDER_UNCONFIGURED');
  const list = (await app.inject({ url: `${ai}/providers` })).json();
  expect(list.find((provider: { id: string }) => provider.id === 'openai')).toMatchObject({ hasKey: false, keyMask: '' });
  expect(f.fetch).not.toHaveBeenCalled();
});


it('rejects a concurrent provider/model update when a newer pair is saved during validation', async () => {
  f.fetch.mockImplementationOnce(async () => {
    configs.set('org-a', { ...configs.get('org-a')!, model: 'gpt-4o-mini' });
    return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }] }));
  });
  const result = await app.inject({ method: 'PUT', url: `${ai}/config`, payload: { model: 'gpt-4.1' } });
  expect(result.statusCode).toBe(409);
  expect(result.json().code).toBe('AI_CONFIG_CONFLICT');
  expect(configs.get('org-a')?.model).toBe('gpt-4o-mini');
});

it('refuses to carry a stored credential over to a new endpoint', async () => {
  vi.stubEnv('AI_CUSTOM_PROVIDER_ORIGINS', 'https://new-provider.example.test');
  const update = (payload: object) => app.inject({ method: 'PUT', url: `${ai}/providers/openai`, payload });
  const refused = await update({ baseUrl: 'https://new-provider.example.test' });
  expect(refused.statusCode).toBe(400);
  expect(refused.json().code).toBe('AI_ENDPOINT_KEY_REQUIRED');
  expect(f.prisma.appSetting.upsert).not.toHaveBeenCalled();
  expect((await update({ baseUrl: 'https://new-provider.example.test', apiKey: null })).json().code).toBe('AI_ENDPOINT_KEY_REQUIRED');
  const cleared = await update({ baseUrl: null, apiKey: null });
  expect(cleared.statusCode).toBe(200);
  expect(f.prisma.appSetting.deleteMany).toHaveBeenCalledWith({ where: { orgId: 'org-a', settingKey: 'ai_openai_api_key' } });
  expect(f.prisma.appSetting.deleteMany).toHaveBeenCalledWith({ where: { orgId: 'org-a', settingKey: 'ai_openai_base_url' } });
  expect(f.fetch).not.toHaveBeenCalled();
});

it('filters provider credentials from model results and raw error bodies', async () => {
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }, { id: key }] })));
  const list = await app.inject({ url: `${ai}/providers/openai/models` });
  expect(list.json()).toEqual({ models: [{ title: 'gpt-4.1', value: 'gpt-4.1' }] });
  f.fetch.mockResolvedValueOnce(new Response(`upstream 404; ${key}`, { status: 502 }));
  const suggest = () => app.inject({ method: 'POST', url: `${ai}/suggest`, payload: { conversationId: 'conv' } });
  const error = await suggest();
  expect(error.statusCode).toBe(502);
  expect(error.json().code).toBe('AI_PROVIDER_UNAVAILABLE');
  expect(error.body).not.toContain(key);
  expect(f.prisma.aiSuggestion.create).not.toHaveBeenCalled();
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: `Returned ${key}` } }] })));
  const output = await suggest();
  expect(output.json().content).toBe('Returned [redacted]');
  expect(JSON.stringify(f.prisma.aiSuggestion.create.mock.calls)).not.toContain(key);
});


it('uses the appointment rule-based fallback for a disallowed legacy provider endpoint', async () => {
  f.prisma.appSetting.findMany.mockResolvedValueOnce([
    { settingKey: 'ai_openai_api_key', valuePlain: key },
    { settingKey: 'ai_openai_base_url', valuePlain: 'http://127.0.0.1:9817' },
  ]);
  await expect(parseAppointmentFromText({
    orgId: 'org-a', text: 'Ngày mai lúc 09:30 gặp khách', now: new Date('2026-12-02T12:00:00Z'),
  })).resolves.toMatchObject({ date: '2026-12-03', time: '09:30', hasIntent: true, source: 'fallback' });
  expect(f.meter).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
});

it('surfaces unexpected appointment provider configuration lookup errors', async () => {
  const error = new Error('fixture storage failure');
  f.prisma.appSetting.findMany.mockRejectedValueOnce(error);
  await expect(parseAppointmentFromText({ orgId: 'org-a', text: 'Ngày mai lúc 09:30 gặp khách' })).rejects.toBe(error);
  expect(f.meter).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
});
