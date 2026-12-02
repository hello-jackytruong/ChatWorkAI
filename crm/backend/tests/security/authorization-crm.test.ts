import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { contactRoutes } from '../../src/modules/contacts/contact-routes.js';
import { searchRoutes } from '../../src/modules/search/search-routes.js';
import { customerListEntryRoutes } from '../../src/modules/lists/list-entry-routes.js';
import { issueRefreshToken } from '../../src/modules/auth/refresh-token-service.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { contactWriteWhere } from '../../src/modules/contacts/contact-scope.js';
import { checkZaloAccess } from '../../src/modules/zalo/zalo-access-middleware.js';
import { prisma } from '../../src/shared/database/prisma-client.js';

describe('CRM record permissions', () => {
  const orgId = randomUUID(), otherOrg = randomUUID(), adminId = randomUUID(), memberId = randomUUID();
  const nickId = randomUUID(), contactId = randomUUID();
  beforeAll(async () => {
    await prisma.organization.createMany({ data: [{ id: orgId, name: 'Sales' }, { id: otherOrg, name: 'Other' }] });
    await prisma.user.createMany({ data: [
      { id: adminId, orgId, fullName: 'Admin', passwordHash: 'fixture', role: 'admin' },
      { id: memberId, orgId, fullName: 'Member', passwordHash: 'fixture', role: 'member' },
    ] });
    await prisma.zaloAccount.create({ data: { id: nickId, orgId, ownerUserId: memberId } });
    await prisma.contact.create({ data: { id: contactId, orgId, fullName: 'Customer' } });
  });
  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: { in: [orgId, otherOrg] } } });
    await prisma.$disconnect();
  });

  it('requires nick access for content, including organization admins', async () => {
    const check = (minPermission: 'read' | 'chat' | 'admin', org = orgId) =>
      checkZaloAccess({ userId: adminId, orgId: org, role: 'admin', zaloAccountId: nickId, minPermission });
    expect(await check('read')).toBe('no_grant');
    expect(await check('admin')).toBe('ok');
    expect(await check('admin', otherOrg)).toBe('no_grant');
    await prisma.zaloAccountAccess.create({ data: { zaloAccountId: nickId, userId: adminId, permission: 'read' } });
    expect(await check('read')).toBe('ok');
    expect(await check('chat')).toBe('insufficient');
  });

  it('keeps contact writes within direct assignments and the organization', async () => {
    const where = contactWriteWhere({ orgId, userId: memberId, legacyRole: 'member', contactId });
    expect(await prisma.contact.count({ where })).toBe(0);
    await prisma.contactAccess.create({ data: { orgId, contactId, userId: memberId, role: 'collaborator', source: 'manual' } });
    expect(await prisma.contact.count({ where })).toBe(1);
    expect(await prisma.contact.count({ where: contactWriteWhere({
      orgId: otherOrg, userId: adminId, legacyRole: 'admin', contactId,
    }) })).toBe(0);
  });

  it('rolls back a list overwrite when any CRM target is outside direct write scope', async () => {
    const app = Fastify();
    const listId = randomUUID(), allowedId = randomUUID(), outsideId = randomUUID(), groupId = randomUUID();
    const first = randomUUID(), second = randomUUID();
    try {
      await prisma.permissionGroup.create({
        data: { id: groupId, orgId, name: 'List member', grants: {
          customer_list: { edit: true }, contact: { access: true, edit: true, view_all: true },
        } },
      });
      await prisma.user.update({ where: { id: memberId }, data: { permissionGroupId: groupId } });
      await prisma.contact.createMany({ data: [
        { id: allowedId, orgId, fullName: 'First Customer', phoneNormalized: '84901230011' },
        { id: outsideId, orgId, fullName: 'Second Customer', phoneNormalized: '84901230022' },
      ] });
      await prisma.contactAccess.create({ data: {
        orgId, contactId: allowedId, userId: memberId, role: 'primary', source: 'manual',
      } });
      await prisma.customerList.create({ data: {
        id: listId, orgId, name: 'Fixture list', createdById: memberId, sourceType: 'paste',
      } });
      await prisma.customerListEntry.createMany({ data: [
        { id: first, customerListId: listId, rowIndex: 1, phoneRaw: '0901230011', nameRaw: 'Updated first',
          phoneE164: '+84901230011', phoneValid: true, dupWithContactId: allowedId },
        { id: second, customerListId: listId, rowIndex: 2, phoneRaw: '0901230022', nameRaw: 'Updated second',
          phoneE164: '+84901230022', phoneValid: true, dupWithContactId: outsideId },
      ] });
      await app.register(jwt, { secret: randomUUID() });
      await app.register(customerListEntryRoutes);
      const session = await issueRefreshToken(memberId);
      const authorization = 'Bearer ' + app.jwt.sign({
        id: memberId, orgId, role: 'member', typ: 'access', sid: session.familyId, tv: session.tokenVersion,
      }, { expiresIn: '15m' });
      const overwrite = (entryIds: string[]) => app.inject({
        method: 'POST', url: '/api/v1/customer-lists/' + listId + '/entries/bulk',
        headers: { authorization }, payload: { entryIds, action: 'overwrite' },
      });
      const denied = await overwrite([first, second]);
      expect(denied.json()).toEqual({ error: 'CONTACT_EDIT_FORBIDDEN' });
      expect(denied.statusCode).toBe(403);
      expect((await prisma.contact.findUniqueOrThrow({ where: { id: allowedId } })).fullName).toBe('First Customer');
      expect((await prisma.contact.findUniqueOrThrow({ where: { id: outsideId } })).fullName).toBe('Second Customer');
      const allowed = await overwrite([first]);
      expect(allowed.statusCode, allowed.body).toBe(200);
      expect(allowed.json().affected).toBe(1);
      expect((await prisma.contact.findUniqueOrThrow({ where: { id: allowedId } })).fullName).toBe('Updated first');
    } finally {
      await app.close();
      await prisma.customerList.deleteMany({ where: { id: listId } });
    }
  });

  it('filters nick content before contact list, detail, friendship and search serialization', async () => {
    const app = Fastify();
    const secretWord = 'Fixture confidential discussion';
    const conversationId = randomUUID();
    const friendId = randomUUID();
    const suffix = randomUUID();
    await prisma.contact.update({ where: { id: contactId }, data: { lastInboundPreview: secretWord } });
    await prisma.conversation.create({ data: { id: conversationId, orgId, zaloAccountId: nickId, contactId } });
    await prisma.message.create({ data: { conversationId, senderType: 'contact', content: secretWord, sentAt: new Date() } });
    await prisma.friend.create({
      data: {
        id: friendId, orgId, contactId, zaloAccountId: nickId, zaloUidInNick: suffix,
        relationshipKind: 'friend', lastInboundAt: new Date(), lastInboundPreview: secretWord,
      },
    });
    await prisma.zaloAccountAccess.deleteMany({ where: { zaloAccountId: nickId, userId: adminId } });
    await app.register(jwt, { secret: randomUUID() });
    await app.register(contactRoutes);
    await app.register(searchRoutes);
    await app.ready();
    const session = await issueRefreshToken(adminId);
    const authorization = 'Bearer ' + app.jwt.sign({
      id: adminId, orgId, role: 'admin', typ: 'access', sid: session.familyId, tv: session.tokenVersion,
    }, { expiresIn: '15m' });
    const paths = ['/api/v1/contacts', '/api/v1/contacts/' + contactId, '/api/v1/contacts/' + contactId + '/friendships',
      '/api/v1/search?q=' + encodeURIComponent(secretWord)];
    const fetchResponses = () => Promise.all(paths.map(url => app.inject({ url, headers: { authorization } })));

    try {
      for (const response of await fetchResponses()) {
        expect(response.statusCode, response.body).toBe(200);
        expect(response.body).not.toContain(secretWord);
        expect(response.body).not.toContain(friendId);
        expect(response.body).not.toContain(conversationId);
      }
      await prisma.zaloAccountAccess.create({ data: { zaloAccountId: nickId, userId: adminId, permission: 'read' } });
      for (const response of await fetchResponses()) {
        expect(response.statusCode, response.body).toBe(200);
        expect(response.body).toContain(secretWord);
      }
      await prisma.zaloAccount.update({ where: { id: nickId }, data: { privacyMode: 'main' } });
      for (const response of await fetchResponses()) {
        expect(response.statusCode, response.body).toBe(200);
        expect(response.body).not.toContain(secretWord);
      }
    } finally {
      await app.close();
    }
  });
});
