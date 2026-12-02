import Fastify from 'fastify';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { db, nickAccess, findExisting, scope } = vi.hoisted(() => ({
  db: {
    zaloAccount: { findFirst: vi.fn() },
    friend: { findFirst: vi.fn() },
    contact: { findFirst: vi.fn() },
    conversation: { findFirst: vi.fn(), create: vi.fn() },
  },
  nickAccess: vi.fn(),
  findExisting: vi.fn(),
  scope: vi.fn<() => string[] | undefined>(),
}));
vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: db, tenantTransaction: vi.fn() }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => {
    req.user = { id: 'user', orgId: 'org', role: 'member' };
    req.mcpPatNickScope = scope();
  },
}));
vi.mock('../src/modules/rbac/rbac-middleware.js', () => ({
  requireGrant: () => async () => {}, requireAnyGrant: () => async () => {},
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: async () => true }));
vi.mock('../src/modules/chat/conversation-resolver.js', () => ({ findExistingUserConversation: findExisting }));

import { contactRoutes } from '../src/modules/contacts/contact-routes.js';

const app = Fastify();
await app.register(contactRoutes);
afterAll(() => app.close());

const routes = [
  ['/api/v1/conversations/ensure-by-uid', { zaloAccountId: 'nick', uid: '123' }],
  ['/api/v1/friends/friend/ensure-conversation', {}],
] as const;

beforeEach(() => {
  vi.resetAllMocks();
  db.zaloAccount.findFirst.mockImplementation(async ({ where }) =>
    where.OR && await nickAccess() !== 'ok' ? null : { id: 'nick', ownerUserId: 'user', privacyMode: 'sub', archivedAt: null });
  db.friend.findFirst.mockResolvedValue({ zaloAccountId: 'nick', zaloUidInNick: '123', contactId: null });
  db.conversation.create.mockResolvedValue({ id: 'new-chat' });
  nickAccess.mockResolvedValue('ok');
});

describe.each(routes)('open direct chat at %s', (url, payload) => {
  const open = () => app.inject({ method: 'POST', url, payload });

  it('checks the nick grant before reading or creating a conversation', async () => {
    nickAccess.mockResolvedValue('no_grant');
    expect((await open()).statusCode).toBe(403);
    expect(findExisting).not.toHaveBeenCalled();
    expect(db.conversation.findFirst).not.toHaveBeenCalled();
    expect(db.conversation.create).not.toHaveBeenCalled();
  });

  it('does not open a target outside the PAT nick scope', async () => {
    scope.mockReturnValue(['another-nick']);
    expect((await open()).statusCode).toBe(403);
    expect(findExisting).not.toHaveBeenCalled();
    expect(db.conversation.create).not.toHaveBeenCalled();
  });

  it('returns the ID of a newly created chat for a scoped nick', async () => {
    expect((await open()).json()).toEqual({ conversationId: 'new-chat', created: true });
    expect(db.conversation.create).toHaveBeenCalledOnce();
  });

  it('returns the existing chat ID and does not create another chat', async () => {
    findExisting.mockResolvedValue('existing-chat');
    expect((await open()).json()).toEqual({ conversationId: 'existing-chat', created: false });
    expect(db.conversation.create).not.toHaveBeenCalled();
  });

  it('reuses the winner when two requests create the same chat', async () => {
    db.conversation.create.mockRejectedValue({ code: 'P2002' });
    db.conversation.findFirst.mockResolvedValue({ id: 'winner' });
    // The first request lookup may run before the winning insert is visible.
    if (url.endsWith('ensure-by-uid')) db.conversation.findFirst.mockResolvedValueOnce(null);
    expect((await open()).json()).toEqual({ conversationId: 'winner', created: false });
    expect(db.conversation.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { orgId: 'org', zaloAccountId: 'nick', externalThreadId: '123', threadType: 'user' },
    }));
  });
});

it('does not let a PAT use the CRM-only direct conversation commitment options', async () => {
  scope.mockReturnValue(['nick']);
  const response = await app.inject({ method: 'POST', url: routes[0][0], payload: { ...routes[0][1], commit: true } });
  expect(response.statusCode).toBe(403);
  expect(db.contact.findFirst).not.toHaveBeenCalled();
  expect(db.conversation.create).not.toHaveBeenCalled();
});

it('only uses global identity data established on the selected nick', async () => {
  scope.mockReturnValue(['nick']);
  db.friend.findFirst.mockResolvedValueOnce({ contactId: null, zaloGlobalId: 'verified-global' });
  const response = await app.inject({ method: 'POST', url: routes[0][0], payload: {
    ...routes[0][1], zaloGlobalId: 'unverified-global',
  } });
  expect(response.statusCode).toBe(200);
  expect(db.friend.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { orgId: 'org', zaloAccountId: 'nick', zaloUidInNick: '123', removedAt: null,
      zaloAccount: { orgId: 'org', archivedAt: null, privacyMode: 'sub' },
    },
  }));
  expect(findExisting).toHaveBeenCalledWith(expect.objectContaining({ globalId: 'verified-global' }));
  expect(db.contact.findFirst).not.toHaveBeenCalled();
});

it('does not use a removed Friend or another nick to open a chat with a PAT', async () => {
  scope.mockReturnValue(['nick']);
  db.friend.findFirst.mockResolvedValueOnce(null);
  const response = await app.inject({ method: 'POST', url: routes[1][0], payload: {} });
  expect(response.statusCode).toBe(404);
  expect(db.friend.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'friend', orgId: 'org', removedAt: null, zaloAccountId: { in: ['nick'] },
      zaloAccount: { orgId: 'org', archivedAt: null, privacyMode: 'sub' },
    },
  }));
  expect(findExisting).not.toHaveBeenCalled();
});
