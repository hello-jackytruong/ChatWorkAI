/**
 * chat-routes.test.ts — Integration tests for conversation message send flow.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { mockUser, mockPrisma, mockIO } from './test-helpers.js';

const prismaMock = mockPrisma();
const sendMessageMock = vi.fn().mockResolvedValue({ msgId: 'zalo-msg-2' });
const zaloPoolMock = {
  getInstance: vi.fn(),
};


const zaloRateLimiterMock = {
  checkLimits: vi.fn(),
  recordSend: vi.fn(),
};

vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: prismaMock }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => { req.user = mockUser(); },
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: async () => true }));
vi.mock('../src/modules/zalo/zalo-access-middleware.js', () => ({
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

describe('POST /api/v1/conversations/:id/messages', () => {
  it('sends a reply quote when replyMessageId is provided', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations/conv-1/messages',
      payload: { content: 'thanks', replyMessageId: 'reply-1' },
    });

    expect(res.statusCode).toBe(200);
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
