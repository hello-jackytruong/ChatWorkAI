/**
 * chat-routes.test.ts — Integration tests for conversation message send flow.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { mockUser, mockPrisma, mockIO, mockTransactionWithoutBotBindings } from './test-helpers.js';

const prismaMock = { ...mockPrisma(), friend: { findMany: vi.fn() },
  user: { findUnique: vi.fn().mockResolvedValue({ fullName: 'Staff' }) },
};
const nickScope = vi.fn<() => string[] | undefined>();
const hasContactAccess = vi.fn<() => boolean>();
const contactScopeIds = vi.fn<() => string[] | null>();
const sendMessageMock = vi.fn().mockResolvedValue({ msgId: 'zalo-msg-2' });
const zaloPoolMock = {
  getInstance: vi.fn(),
};


const zaloRateLimiterMock = {
  checkLimits: vi.fn(),
  recordSend: vi.fn(),
};

vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: prismaMock, tenantTransaction: mockTransactionWithoutBotBindings }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => {
    req.user = mockUser();
    req.mcpPatNickScope = nickScope();
  },
}));
vi.mock('../src/modules/zalo/zalo-scope.js', () => ({
  DISPLAYABLE_NICK_WHERE: {},
  getZaloScope: async () => ({ isOrgAdmin: false, accessibleIds: ['za-1', 'za-2'], displayableIds: ['za-1', 'za-2'] }),
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({
  userHasGrant: async (_userId: string, resource: string) => resource !== 'contact' || hasContactAccess(),
}));
vi.mock('../src/modules/contacts/contact-scope.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/contacts/contact-scope.js')>(),
  getContactScope: async () => ({ accessibleContactIds: contactScopeIds() }),
}));
vi.mock('../src/modules/zalo/zalo-access-middleware.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/zalo/zalo-access-middleware.js')>(),
  requireZaloAccess: () => async () => {},
  checkZaloAccess: async () => 'ok',
}));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({ zaloPool: zaloPoolMock }));
vi.mock('../src/modules/zalo/zalo-rate-limiter.js', () => ({ zaloRateLimiter: zaloRateLimiterMock }));

const { chatRoutes } = await import('../src/modules/chat/chat-routes.js');

const CONV = {
  id: 'conv-1',
  orgId: 'org-1',
  threadType: 'user',
  externalThreadId: 'ext-1',
  zaloAccountId: 'za-1',
  zaloAccount: { id: 'za-1', zaloUid: 'own-1', privacyMode: 'sub', ownerUserId: 'user-1' },
};

function buildApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  app.decorate('io', mockIO());
  app.register(chatRoutes);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  nickScope.mockReturnValue(undefined);
  hasContactAccess.mockReturnValue(true);
  contactScopeIds.mockReturnValue(null);
  prismaMock.contact.findMany.mockResolvedValue([]);
  prismaMock.conversation.findFirst.mockResolvedValue(CONV);
  prismaMock.message.findFirst.mockResolvedValue({
    id: 'reply-1',
    zaloMsgId: 'zalo-reply-1',
    senderUid: 'contact-1',
    content: 'hello',
    contentType: 'text',
    sentAt: new Date('2026-04-17T10:00:00.000Z'),
  });
  prismaMock.message.create.mockResolvedValue({ id: 'msg-2', content: 'thanks' });
  prismaMock.conversation.update.mockResolvedValue({});
  zaloPoolMock.getInstance.mockReturnValue({
    api: {
      sendMessage: sendMessageMock,
    },
  });
  zaloRateLimiterMock.checkLimits.mockResolvedValue({ allowed: true });
  zaloRateLimiterMock.recordSend.mockReturnValue(undefined);
});

it('puts the PAT nick intersection in both conversation pagination and count queries', async () => {
  nickScope.mockReturnValue(['za-1', 'za-other-user']);
  prismaMock.conversation.findMany.mockResolvedValueOnce([]);
  prismaMock.conversation.count.mockResolvedValueOnce(0);
  const app = buildApp();
  try {
    const result = await app.inject({ url: '/api/v1/conversations?page=2&limit=2&unread=true&threadType=group&search=Sample' });
    expect(result.statusCode).toBe(200);
    const where = expect.objectContaining({
      orgId: 'org-1', zaloAccountId: { in: ['za-1'] }, threadType: 'group', unreadCount: { gt: 0 },
      zaloAccount: {
        orgId: 'org-1', archivedAt: null, privacyMode: 'sub',
        OR: [{ ownerUserId: 'user-1' }, { access: { some: { userId: 'user-1', permission: { in: ['read', 'chat', 'admin'] } } } }],
      },
    });
    expect(prismaMock.conversation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where, skip: 2, take: 2 }));
    expect(prismaMock.conversation.count).toHaveBeenCalledWith({ where });
  } finally {
    await app.close();
  }
});

it('uses only nick data to match conversations when a PAT actor cannot read CRM contacts', async () => {
  nickScope.mockReturnValue(['za-1']);
  hasContactAccess.mockReturnValue(false);
  prismaMock.conversation.findMany.mockResolvedValueOnce([{
    ...CONV, threadType: 'group', groupName: 'Search fixture', contactId: 'private-contact', pins: [], messages: [],
    contact: { id: 'private-contact', phone: 'private-phone', contactAccess: [{ user: { email: 'staff@example.test' } }] },
  }]);
  prismaMock.conversation.count.mockResolvedValueOnce(1);
  const app = buildApp();
  try {
    const response = await app.inject('/api/v1/conversations?search=Search');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().conversations).toMatchObject([{ id: 'conv-1', groupName: 'Search fixture', contactId: null, contact: null }]);
    expect(response.body).not.toMatch(/private-contact|private-phone|staff@example.test|ownerUserId/);
    const where = prismaMock.conversation.count.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({ groupName: { contains: 'Search', mode: 'insensitive' } });
    expect(JSON.stringify(where)).not.toMatch(/fullName|crmName|phone/);
    expect(prismaMock.contact.findMany).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('applies CRM contact visibility to both PAT conversation search and projected contact identity', async () => {
  nickScope.mockReturnValue(['za-1']);
  contactScopeIds.mockReturnValue(['allowed-contact']);
  prismaMock.conversation.findMany.mockResolvedValueOnce([
    { ...CONV, contactId: 'allowed-contact', pins: [], messages: [] },
    { ...CONV, id: 'conv-2', contactId: 'other-contact', pins: [], messages: [] },
  ]);
  prismaMock.conversation.count.mockResolvedValueOnce(2);
  prismaMock.contact.findMany.mockResolvedValueOnce([{ id: 'allowed-contact', crmName: 'Visible CRM name', employeeEmail: 'staff@example.test' }]);
  const app = buildApp();
  try {
    const response = await app.inject('/api/v1/conversations?search=Visible');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().conversations).toMatchObject([
      { contactId: 'allowed-contact', contact: { id: 'allowed-contact', crmName: 'Visible CRM name' } },
      { contactId: null, contact: null },
    ]);
    expect(response.body).not.toMatch(/other-contact|staff@example.test/);
    const where = prismaMock.conversation.count.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({ contact: expect.objectContaining({ orgId: 'org-1', id: { in: ['allowed-contact'] } }) });
  } finally {
    await app.close();
  }
});

it('returns permitted history without CRM staff attribution, raw quote properties, or volatile media credentials', async () => {
  nickScope.mockReturnValue(['za-1']);
  hasContactAccess.mockReturnValue(false);
  prismaMock.message.findMany.mockResolvedValueOnce([{
    id: 'sample-message', senderType: 'contact', senderName: 'Zalo Sender', senderUid: 'sender', contentType: 'text',
    content: 'Sample text', originalContent: 'private old content', repliedBy: { email: 'staff@example.test' },
    metadata: { sendStatus: 'ok', apiKey: 'secret-fixture' },
    attachments: [{ url: 'https://example.test/file.pdf?token=credential-fixture', name: 'file.pdf', cookie: 'secret-fixture' }],
    quote: { content: 'Quoted text', propertyExt: { token: 'secret-fixture' } },
    reactions: [{ emoji: '❤️', reactorSource: 'crm', reactorId: 'staff-id', reactorName: 'staff@example.test' }],
  }]);
  prismaMock.message.count.mockResolvedValueOnce(1);
  const app = buildApp();
  try {
    const response = await app.inject('/api/v1/conversations/conv-1/messages');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().messages).toMatchObject([{
      id: 'sample-message', content: 'Sample text', quote: { content: 'Quoted text' },
      attachments: [{ url: 'https://example.test/file.pdf', name: 'file.pdf' }], reactions: [{ emoji: '❤️' }],
    }]);
    expect(response.body).not.toMatch(/staff@example.test|staff-id|secret-fixture|credential-fixture|private old content|propertyExt/);
    expect(prismaMock.contact.findMany).not.toHaveBeenCalled();
    expect(prismaMock.friend.findMany).not.toHaveBeenCalled();
    expect(prismaMock.zaloAccount.findMany).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('resolves PAT sender names only through readable contacts on the conversation nick', async () => {
  nickScope.mockReturnValue(['za-1', 'za-2']);
  contactScopeIds.mockReturnValue(['allowed-contact']);
  prismaMock.message.findMany.mockResolvedValueOnce([{
    id: 'sample-message', senderType: 'contact', senderName: 'Zalo Sender', senderUid: 'sender', contentType: 'image',
    content: JSON.stringify({ href: 'https://example.test/image.png?token=secret-fixture', cookie: 'secret-fixture', caption: 'Sample caption' }),
    quote: { cliMsgType: 32, msg: JSON.stringify({ url: 'https://example.test/quote.png?token=secret-fixture', authorization: 'secret-fixture' }) },
  }]);
  prismaMock.friend.findMany.mockResolvedValueOnce([{ zaloUidInNick: 'sender', contact: { crmName: 'Visible CRM name' } }]);
  prismaMock.message.count.mockResolvedValueOnce(1);
  const app = buildApp();
  try {
    const response = await app.inject('/api/v1/conversations/conv-1/messages');
    expect(response.statusCode, response.body).toBe(200);
    const [message] = response.json().messages;
    expect(message.senderResolved).toMatchObject({ senderDisplayName: 'Visible CRM name', senderZaloName: 'Zalo Sender' });
    expect(JSON.parse(message.content)).toEqual({ caption: 'Sample caption', href: 'https://example.test/image.png' });
    expect(JSON.parse(message.quote.content)).toEqual({ url: 'https://example.test/quote.png' });
    expect(response.body).not.toContain('secret-fixture');
    expect(prismaMock.friend.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      orgId: 'org-1', zaloAccountId: 'za-1', zaloUidInNick: { in: ['sender'] }, removedAt: null,
      contact: {
        orgId: 'org-1', mergedInto: null, id: { in: ['allowed-contact'] },
        friends: { none: { orgId: 'org-1', zaloAccount: { orgId: 'org-1', privacyMode: 'main' } } },
      },
    } }));
  } finally {
    await app.close();
  }
});

it('stops an out-of-scope PAT before mark-read or history queries', async () => {
  nickScope.mockReturnValue(['za-2']);
  prismaMock.conversation.findFirst.mockImplementation(async ({ where }: any) =>
    where.zaloAccountId?.in?.includes('za-1') === false ? null : CONV);
  const app = buildApp();
  try {
    expect((await app.inject({ url: '/api/v1/conversations/conv-1/messages' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/mark-read' })).statusCode).toBe(404);
    expect(prismaMock.message.findMany).not.toHaveBeenCalled();
    expect(prismaMock.conversation.updateMany).not.toHaveBeenCalled();
  } finally {
    await app.close();
    prismaMock.conversation.findFirst.mockReset();
  }
});

describe('POST /api/v1/conversations/:id/messages', () => {
  it('sends a reply quote when replyMessageId is provided', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations/conv-1/messages',
      payload: { content: 'thanks', replyMessageId: 'reply-1' },
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        msg: 'thanks',
        quote: expect.objectContaining({
          msgId: 'zalo-reply-1',
          cliMsgId: 'zalo-reply-1',
          uidFrom: 'contact-1',
          propertyExt: {},
        }),
      }),
      'ext-1',
      0,
    );
    expect(prismaMock.message.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ quote: expect.objectContaining({ msgId: 'zalo-reply-1' }) }),
    }));
  });
});


describe('GET /api/v1/conversations/:id/messages recovery cursor', () => {
  it('continues before the oldest returned message using a stable order', async () => {
    const page = [
      { id: 'newer', senderType: 'self', sentAt: new Date('2026-12-01T00:00:02Z') },
      { id: 'older', senderType: 'self', sentAt: new Date('2026-12-01T00:00:01Z') },
    ];
    prismaMock.message.findFirst.mockResolvedValueOnce({ id: 'anchor' });
    prismaMock.message.findMany.mockResolvedValueOnce(page);
    const app = buildApp();
    try {
      const result = await app.inject({
        url: '/api/v1/conversations/conv-1/messages?beforeMessageId=anchor&limit=2',
      });
      expect(result.statusCode).toBe(200);
      expect(prismaMock.message.findFirst).toHaveBeenCalledWith({
        where: { id: 'anchor', conversationId: 'conv-1' },
        select: { id: true },
      });
      expect(prismaMock.message.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { conversationId: 'conv-1' },
        cursor: { id: 'anchor' }, skip: 1, take: 2,
        orderBy: expect.arrayContaining([{ id: 'desc' }]),
      }));
      expect(result.json().messages.map((message: { id: string }) => message.id)).toEqual(['older', 'newer']);
      expect(result.json().nextBeforeMessageId).toBe('older');
      expect(prismaMock.message.count).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('rejects a cursor outside the requested conversation before listing messages', async () => {
    prismaMock.message.findFirst.mockResolvedValueOnce(null);
    const app = buildApp();
    try {
      const result = await app.inject({ url: '/api/v1/conversations/conv-1/messages?beforeMessageId=unknown' });
      expect(result.statusCode).toBe(404);
      expect(prismaMock.message.findMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
