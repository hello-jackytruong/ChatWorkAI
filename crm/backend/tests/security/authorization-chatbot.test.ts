import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type HTTPMethods } from 'fastify';
import jwt from '@fastify/jwt';
import { createChatbotDb } from '../chatbot-db-fixture.js';
import type { GrantsJson } from '../../src/modules/rbac/permission-types.js';

const orgId = 'chatbot-authorization-fixture';
const owner = 'owner-fixture';
const operator = 'operator-fixture';
const nick = 'nick-fixture';
const thread = 'thread-fixture';
const group = 'group-fixture';
const assistant = 'assistant-fixture';
let db: Awaited<ReturnType<typeof createChatbotDb>>;
let prisma: typeof import('../../src/shared/database/prisma-client.js').prisma;
let app: FastifyInstance;
let token: string;

beforeAll(async () => {
  db = await createChatbotDb();
  vi.stubEnv('DATABASE_URL', db.url);
  vi.stubEnv('REDIS_URL', '');
  prisma = (await import('../../src/shared/database/prisma-client.js')).prisma;
  await prisma.organization.create({ data: { id: orgId, name: 'Chatbot policy fixture' } });
  await prisma.permissionGroup.create({ data: { id: group, orgId, name: 'Operator policy' } });
  await prisma.user.createMany({ data: [
    { id: owner, orgId, fullName: 'Owner', role: 'owner', passwordHash: 'fixture' },
    { id: operator, orgId, fullName: 'Operator', permissionGroupId: group, passwordHash: 'fixture' },
  ] });
  await prisma.zaloAccount.create({ data: { id: nick, orgId, ownerUserId: owner, privacyMode: 'sub' } });
  await prisma.conversation.create({ data: { id: thread, orgId, zaloAccountId: nick, externalThreadId: 'fixture-customer' } });
  await prisma.chatbotAssistant.create({ data: { id: assistant, orgId, draft: { name: 'Fixture assistant' } } });
  await prisma.chatbotAssistantRevision.create({ data: {
    id: 'revision-fixture', orgId, assistantId: assistant, revision: 1,
    payload: { name: 'Fixture assistant', permission: 'read_docs', skillRevisionIds: [] }, createdBy: owner,
  } });
  await prisma.chatbotAssistant.update({ where: { id: assistant }, data: { publishedRevisionId: 'revision-fixture' } });
  await prisma.chatbotRun.create({ data: {
    id: 'fixture-run', orgId, principalId: owner, kind: 'customer', assistantId: assistant,
    accountId: nick, threadId: thread, mode: 'draft', permission: 'read_docs', triggerIds: [], decision: 'silent',
  } });
  app = Fastify();
  await app.register(jwt, { secret: 'chatbot-authorization-fixture-key' });
  await app.register((await import('../../src/modules/chatbot/catalog/routes.js')).registerCatalogRoutes);
  await app.register((await import('../../src/modules/chatbot/engine/routes.js')).registerEngineRoutes);
  await app.register((await import('../../src/modules/chatbot/routes.js')).registerBotRoutes);
  const { issueRefreshToken } = await import('../../src/modules/auth/refresh-token-service.js');
  const { familyId } = await issueRefreshToken(operator);
  token = app.jwt.sign({ id: operator, orgId, email: 'operator@example.invalid', role: 'member', typ: 'access', tv: 0, sid: familyId });
  await app.ready();
}, 180_000);

afterAll(async () => {
  try {
    await app?.close();
    await prisma?.$disconnect();
  } finally {
    await db?.close();
    vi.unstubAllEnvs();
  }
});

const grant = (grants: GrantsJson) => prisma.permissionGroup.update({ where: { id: group }, data: { grants } });
const request = (method: HTTPMethods, path: string, payload?: object) => app.inject({
  method, url: '/api/v1/chatbot' + path, headers: { authorization: 'Bearer ' + token }, payload,
});

describe('chatbot authorization', () => {
  it('requires dedicated module grants even when the actor edits organization settings', async () => {
    await grant({ settings: { edit: true }, conversation: { access: true } });
    for (const path of ['/assistants', '/available-assistants', '/documents', '/history/conversations', '/bots']) {
      expect((await request('GET', path)).statusCode).toBe(403);
    }
  });

  it('allows catalog and knowledge reads separately from creating, publishing and testing connections', async () => {
    await grant({ chatbot_agent: { access: true }, chatbot_knowledge: { access: true } });
    expect((await request('GET', '/assistants')).json()).toMatchObject({
      items: [expect.objectContaining({ id: assistant })],
    });
    expect((await request('GET', '/documents')).statusCode).toBe(200);
    expect((await request('POST', '/assistants', { name: 'Draft assistant' })).statusCode).toBe(403);
    expect((await request('POST', `/assistants/${assistant}/publish`, { expectedRevision: 1 })).statusCode).toBe(403);
    expect((await request('POST', '/mcp-connections/not-configured/test')).statusCode).toBe(403);
    expect(await prisma.chatbotAssistant.count({ where: { orgId } })).toBe(1);
  });

  it('scopes customer history by both conversation access and current nick access', async () => {
    await grant({ chatbot_history: { access: true } });
    const history = () => request('GET', '/history/conversations');
    expect((await history()).json().items).toEqual([]);

    await grant({ chatbot_history: { access: true }, conversation: { access: true } });
    expect((await history()).json().items).toEqual([]);
    await prisma.zaloAccountAccess.create({
      data: { id: 'nick-read-policy', zaloAccountId: nick, userId: operator, permission: 'read' },
    });
    expect((await history()).json().items).toHaveLength(1);
    await prisma.zaloAccount.update({ where: { id: nick }, data: { privacyMode: 'main' } });
    expect((await history()).json().items).toEqual([]);
    await prisma.zaloAccount.update({ where: { id: nick }, data: { privacyMode: 'sub' } });
  });

  it('requires separate approval and automation grants', async () => {
    await grant({ chatbot: { access: true, create: true, edit: true }, conversation: { access: true, edit: true } });
    expect((await request('POST', '/drafts/draft-fixture/approve', { expectedEpoch: 0, expectedRevision: 1 })).statusCode).toBe(403);
    await prisma.zaloAccountAccess.update({ where: { id: 'nick-read-policy' }, data: { permission: 'admin' } });
    const bot = { name: 'Bot fixture', accountIds: [nick], assistantId: assistant };
    expect((await request('POST', '/bots', { ...bot, mode: 'auto' })).statusCode).toBe(403);
    expect(await prisma.chatbotBot.count({ where: { orgId } })).toBe(0);
    expect((await request('POST', '/bots', { ...bot, mode: 'draft' })).json()).toMatchObject({
      bot: { mode: 'draft', enabled: false },
    });
  });
});
