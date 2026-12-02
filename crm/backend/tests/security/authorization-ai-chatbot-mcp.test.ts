import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../src/config/index.js';
import { resolveProviderConnection } from '../../src/modules/ai/provider-registry.js';
import { aiRoutes } from '../../src/modules/ai/ai-routes.js';
import { notesRoutes } from '../../src/modules/contacts/notes-routes.js';
import { mountMcpStdioAuthorization } from '../../src/modules/mcp-auth/routes.js';
import { issueRefreshToken } from '../../src/modules/auth/refresh-token-service.js';
import { prisma } from '../../src/shared/database/prisma-client.js';

describe('separate AI and MCP permissions', () => {
  const orgId = randomUUID(), actorId = randomUUID(), nickOwnerId = randomUUID(), groupId = randomUUID();
  const contactId = randomUUID(), secondContactId = randomUUID(), nickId = randomUUID(), conversationId = randomUUID();
  const messageId = randomUUID(), noteId = randomUUID();
  const app = Fastify();
  const crmGrants = { contact: { access: true, edit: true }, conversation: { access: true } };
  let token: string;

  beforeAll(async () => {
    await prisma.organization.create({ data: { id: orgId, name: 'AI authorization fixture' } });
    await prisma.permissionGroup.create({ data: { id: groupId, orgId, name: 'CRM member', grants: crmGrants } });
    await prisma.user.createMany({ data: [
      { id: actorId, orgId, role: 'member', fullName: 'Employee', passwordHash: 'fixture', permissionGroupId: groupId },
      { id: nickOwnerId, orgId, role: 'member', fullName: 'Nick owner', passwordHash: 'fixture' },
    ] });
    await prisma.contact.createMany({ data: [
      { id: contactId, orgId, fullName: 'Customer' },
      { id: secondContactId, orgId, fullName: 'Second customer' },
    ] });
    await prisma.contactAccess.create({ data: { orgId, contactId, userId: actorId, role: 'primary', source: 'manual' } });
    await prisma.note.create({ data: { id: noteId, orgId, contactId: secondContactId, authorUserId: nickOwnerId, body: 'Fixture note' } });
    await prisma.zaloAccount.create({ data: { id: nickId, orgId, ownerUserId: nickOwnerId, privacyMode: 'sub' } });
    await prisma.conversation.create({ data: { id: conversationId, orgId, zaloAccountId: nickId, contactId } });
    await prisma.message.create({ data: {
      id: messageId, conversationId, senderType: 'ai_assistant', sentAt: new Date(),
      metadata: { extracted: { tags: ['Qualified'], fullName: 'Confirmed name' } },
    } });
    await app.register(jwt, { secret: randomUUID() });
    await app.register(aiRoutes);
    await app.register(notesRoutes);
    mountMcpStdioAuthorization(app);
    await app.ready();
    const session = await issueRefreshToken(actorId);
    token = app.jwt.sign({ id: actorId, orgId, role: 'member', tv: session.tokenVersion, sid: session.familyId, typ: 'access' }, { expiresIn: '15m' });
  });

  afterAll(async () => {
    await app.close();
    await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.$disconnect();
  });

  const authorizeStdio = () => app.inject({
    method: 'POST', url: '/api/v1/mcp/stdio/authorize', headers: { authorization: 'Bearer ' + token },
    payload: { method: 'GET', url: '/api/v1/contacts?page=1' },
  });
  const applySuggestion = () => app.inject({
    method: 'PATCH', url: '/api/v1/contacts/' + contactId + '/apply-ai-suggestion',
    headers: { authorization: 'Bearer ' + token },
    payload: { messageId, acceptedFields: [{ field: 'fullName', value: 'Confirmed name' }, { field: 'tags', value: ['Qualified'] }] },
  });

  it('separates use, configuration, usage, tool access and record scope', async () => {
    expect((await authorizeStdio()).statusCode).toBe(403);
    expect((await applySuggestion()).statusCode).toBe(403);
    await prisma.permissionGroup.update({ where: { id: groupId }, data: { grants: { ...crmGrants, ai: { access: true } } } });
    for (const url of ['/api/v1/ai/providers', '/api/v1/ai/usage']) {
      expect((await app.inject({ url, headers: { authorization: 'Bearer ' + token } })).statusCode).toBe(403);
    }
    expect((await app.inject({
      method: 'POST', url: '/api/v1/notes/' + noteId + '/ai-parse', headers: { authorization: 'Bearer ' + token },
    })).statusCode).toBe(404);
    expect((await applySuggestion()).statusCode).toBe(403);
    expect(await prisma.aiSuggestionApplied.count({ where: { orgId } })).toBe(0);

    await prisma.zaloAccountAccess.create({ data: { zaloAccountId: nickId, userId: actorId, permission: 'read' } });
    const permitted = await applySuggestion();
    expect(permitted.statusCode, permitted.body).toBe(200);
    expect(await prisma.aiSuggestionApplied.count({ where: { orgId, contactId, messageId } })).toBe(1);
    expect(await prisma.contactTag.count({ where: { contactId, tag: { orgId, name: 'Qualified' } } })).toBe(1);
    const contact = await prisma.contact.findUnique({ where: { id: contactId } });
    expect(contact?.fullName).toBe('Confirmed name');

    await prisma.permissionGroup.update({ where: { id: groupId }, data: { grants: { ...crmGrants, ai: { access: true }, mcp: { access: true } } } });
    const allowed = await authorizeStdio();
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.headers['cache-control']).toBe('no-store');
    expect(allowed.json().credential).toBeTypeOf('string');
    await prisma.permissionGroup.update({ where: { id: groupId }, data: { grants: crmGrants } });
    expect((await authorizeStdio()).statusCode).toBe(403);
  });

  it('restricts provider endpoints and keeps runtime fallback credentials on the deployment endpoint', async () => {
    const original = config.openaiAuthToken;
    config.openaiAuthToken = 'fixture-deployment-key';
    try {
      await prisma.permissionGroup.update({
        where: { id: groupId }, data: { grants: { ...crmGrants, ai: { edit: true } } },
      });
      const denied = await app.inject({
        method: 'PUT', url: '/api/v1/ai/providers/openai',
        headers: { authorization: 'Bearer ' + token },
        payload: { baseUrl: 'https://unlisted.example.invalid', apiKey: 'fixture-org-key' },
      });
      expect(denied.statusCode).toBe(400);
      expect(await resolveProviderConnection(orgId, 'openai')).toEqual({ apiKey: 'fixture-deployment-key', baseUrl: config.openaiBaseUrl });
      const response = await app.inject({ url: '/api/v1/ai/providers', headers: { authorization: 'Bearer ' + token } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).not.toContain('fixture-deployment-key');
    } finally {
      config.openaiAuthToken = original;
    }
  });
});
