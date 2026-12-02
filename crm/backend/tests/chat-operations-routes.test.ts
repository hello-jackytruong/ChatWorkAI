/**
 * chat-operations-routes.test.ts — Integration tests for extended chat operations.
 * Uses Fastify inject() to exercise all 11 route handlers end-to-end with mocked deps.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { mockUser, mockPrisma, mockZaloOps, mockEventBuffer, mockIO, mockTransactionWithoutBotBindings } from './test-helpers.js';

// ── Hoisted mock state ────────────────────────────────────────────────────────
const prismaMock = { ...mockPrisma(), user: { findUnique: vi.fn().mockResolvedValue({ fullName: 'Staff' }) } };
const storeMedia = vi.fn().mockResolvedValue({ url: 'https://storage.example/target', size: 3 });
vi.mock('../src/shared/storage/minio-client.js', () => ({ uploadBuffer: storeMedia }));
const zaloOpsMock = mockZaloOps();
const eventBufferMock = mockEventBuffer();
const nickScope = vi.fn<() => string[] | undefined>();

vi.mock('../src/shared/database/prisma-client.js', () => ({
  prisma: prismaMock,
  tenantTransaction: mockTransactionWithoutBotBindings,
}));
vi.mock('../src/shared/zalo-operations.js', () => ({
  zaloOps: zaloOpsMock,
  ZaloOpError: class extends Error {
    code: string; statusCode: number;
    constructor(msg: string, code: string, statusCode = 400) {
      super(msg); this.code = code; this.statusCode = statusCode;
    }
  },
}));
vi.mock('../src/shared/event-buffer.js', () => ({ eventBuffer: eventBufferMock }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => {
    req.user = mockUser();
    req.mcpPatNickScope = nickScope();
  },
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: async () => true }));
vi.mock('../src/modules/zalo/zalo-access-middleware.js', () => ({
  requireZaloAccess: () => async () => {},
  checkZaloAccess: async () => 'ok',
}));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({
  zaloPool: {
    getInstance: vi.fn(() => ({ api: {} })),
  },
}));
vi.mock('../src/shared/video-processor.js', () => ({
  sendNativeVideo: vi.fn().mockResolvedValue({ message: { msgId: 'video-zalo-msg-1' } }),
}));

// Import AFTER mocks are registered
const { chatOperationsRoutes } = await import('../src/modules/chat/chat-operations-routes.js');

// ── Shared fixtures ───────────────────────────────────────────────────────────
const ACCOUNT = { id: 'za-1', zaloUid: 'uid-own', privacyMode: 'sub', ownerUserId: 'user-1' };
const CONV = { id: 'conv-1', orgId: 'org-1', threadType: 'user', externalThreadId: 'ext-1', zaloAccountId: 'za-1', zaloAccount: ACCOUNT };

function buildApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  app.decorate('io', mockIO());
  app.register(chatOperationsRoutes);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  nickScope.mockReturnValue(undefined);
  prismaMock.conversation.findFirst.mockResolvedValue(CONV);
  prismaMock.message.findFirst.mockResolvedValue({
    id: 'msg-1',
    zaloMsgId: 'zalo-msg-1',
    zaloCliMsgId: 'cli-msg-1',
    senderUid: 'uid-sender',
    senderType: 'self',
    repliedByUserId: 'user-1',
    content: 'hello',
    contentType: 'text',
    sentAt: new Date('2026-05-25T00:00:00.000Z'),
  });
  prismaMock.message.update.mockResolvedValue({});
  prismaMock.message.findUnique.mockResolvedValue({ content: 'hello', originalContent: null });
  prismaMock.message.create.mockImplementation(async ({ data }: any) => ({ ...data, createdAt: new Date() }));
  prismaMock.conversation.findUnique.mockResolvedValue(CONV);
  prismaMock.conversation.update.mockResolvedValue({});
  prismaMock.zaloAccount.findUnique.mockResolvedValue(ACCOUNT);
  prismaMock.messageReaction.upsert.mockResolvedValue({});
  prismaMock.messageReaction.count.mockResolvedValue(1);
  prismaMock.pinnedConversation.upsert.mockResolvedValue({});
  prismaMock.pinnedConversation.deleteMany.mockResolvedValue({});
});

// ── Reactions ─────────────────────────────────────────────────────────────────
describe('POST /api/v1/conversations/:id/reactions', () => {
  it('happy path — records reaction and upserts db row', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations/conv-1/reactions',
      payload: { msgId: 'msg-1', reaction: 'heart' },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ success: true });
    expect(zaloOpsMock.addReaction).toHaveBeenCalledWith(
      'za-1',
      '/-heart',
      expect.objectContaining({
        data: { msgId: 'zalo-msg-1', cliMsgId: 'cli-msg-1' },
        threadId: 'ext-1',
      }),
    );
    expect(prismaMock.messageReaction.upsert).toHaveBeenCalled();
  });

  it('rejects reactions from a non-owner of a private nick', async () => {
    prismaMock.conversation.findFirst.mockResolvedValue({
      ...CONV, zaloAccount: { ...ACCOUNT, privacyMode: 'main', ownerUserId: 'other-user' },
    });
    const app = buildApp();
    try {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/conversations/conv-1/reactions', payload: { msgId: 'msg-1', reaction: 'like' },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: 'PRIVACY_LOCKED' });
      expect(zaloOpsMock.addReaction).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('returns 400 when msgId or reaction missing', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/reactions', payload: { msgId: 'msg-1' } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'msgId and reaction required' });
  });

  it('returns 404 when conversation not found', async () => {
    prismaMock.conversation.findFirst.mockResolvedValue(null);
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/reactions', payload: { msgId: 'msg-1', reaction: 'like' } });
    expect(res.statusCode).toBe(404);
  });
});

it('clears the reaction on Zalo before deleting CRM rows', async () => {
  prismaMock.message.findFirst.mockResolvedValueOnce({
    id: 'msg-1', zaloMsgId: '123', zaloCliMsgId: '456', senderUid: '123', sentAt: new Date(),
  });
  prismaMock.messageReaction.findMany.mockResolvedValueOnce([]);
  prismaMock.messageReaction.deleteMany.mockResolvedValueOnce({ count: 1 });
  const response = await buildApp().inject({
    method: 'DELETE', url: '/api/v1/conversations/conv-1/reactions',
    payload: { msgId: 'msg-1', syncZalo: true },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ success: true, zaloSynced: true, removed: 1 });
  expect(zaloOpsMock.addReaction).toHaveBeenCalledWith('za-1', '', {
    data: { msgId: '123', cliMsgId: '456' }, threadId: 'ext-1', type: 0,
  });
  expect(zaloOpsMock.addReaction.mock.invocationCallOrder[0]).toBeLessThan(
    prismaMock.messageReaction.deleteMany.mock.invocationCallOrder[0],
  );
});

// ── Typing ────────────────────────────────────────────────────────────────────
describe('POST /api/v1/conversations/:id/typing', () => {
  it('happy path — sends typing event', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/typing', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ success: true });
    expect(zaloOpsMock.sendTypingEvent).toHaveBeenCalledWith('za-1', 'ext-1', 0);
    expect(eventBufferMock.recordTyping).toHaveBeenCalledWith('conv-1', 'user-1', expect.any(String), 'org-1');
  });

  it('returns 404 when conversation not found', async () => {
    prismaMock.conversation.findFirst.mockResolvedValue(null);
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/typing', payload: {} });
    expect(res.statusCode).toBe(404);
  });
});

// ── Delete message ────────────────────────────────────────────────────────────
describe('DELETE /api/v1/conversations/:id/messages/:msgId', () => {
  it('happy path — deletes and marks db row', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/conversations/conv-1/messages/msg-1', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(zaloOpsMock.deleteMessage).toHaveBeenCalledWith('za-1', 'zalo-msg-1', 'cli-msg-1', 'uid-sender', 'ext-1', 0, false);
    expect(prismaMock.message.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'msg-1' } }));
  });

  it('onlyMe=true skips db update', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/conversations/conv-1/messages/msg-1', payload: { onlyMe: true } });
    expect(res.statusCode).toBe(200);
    expect(zaloOpsMock.deleteMessage).toHaveBeenCalledWith('za-1', 'zalo-msg-1', 'cli-msg-1', 'uid-sender', 'ext-1', 0, true);
    expect(prismaMock.message.update).not.toHaveBeenCalled();
  });
});

// ── Undo message ──────────────────────────────────────────────────────────────
describe('POST /api/v1/conversations/:id/messages/:msgId/undo', () => {
  it('happy path — undoes and marks db row deleted', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/messages/msg-1/undo', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(zaloOpsMock.undoMessage).toHaveBeenCalledWith('za-1', 'zalo-msg-1', 'cli-msg-1', 'uid-sender', 'ext-1', 0);
    expect(prismaMock.message.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ isDeleted: true }) }));
  });
});

// ── Edit message ──────────────────────────────────────────────────────────────
describe('POST /api/v1/conversations/:id/messages/:msgId/edit', () => {
  it('binds a PAT edit to a non-deleted outbound message in the permitted nick at the update', async () => {
    nickScope.mockReturnValue(['za-1']);
    const app = buildApp();
    try {
      const result = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/messages/msg-1/edit', payload: { content: 'hello edited' } });
      expect(result.statusCode).toBe(200);
      expect(prismaMock.message.update).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ id: 'msg-1', conversationId: 'conv-1', senderType: 'self', isDeleted: false,
          conversation: expect.objectContaining({ orgId: 'org-1', deletedAt: null, zaloAccountId: 'za-1' }) }),
      }));
      expect(zaloOpsMock.editMessage).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('happy path — edits and updates db', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/messages/msg-1/edit', payload: { content: 'hello edited' } });
    expect(res.statusCode).toBe(200);
    expect(zaloOpsMock.editMessage).not.toHaveBeenCalled();
    expect(app.io.to).not.toHaveBeenCalledWith('org:org-1');
    expect(prismaMock.message.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ content: 'hello edited' }) }));
  });

  it('returns 400 for empty content', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/messages/msg-1/edit', payload: { content: '   ' } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'content required' });
  });
});

// ── Forward ───────────────────────────────────────────────────────────────────
describe('POST /api/v1/conversations/:id/forward', () => {
  it('happy path — forwards to each target conversation', async () => {
    const target = { ...CONV, id: 'conv-2', contactId: 'target-contact', zaloAccount: ACCOUNT };
    prismaMock.conversation.findFirst.mockResolvedValueOnce(CONV);
    prismaMock.conversation.findMany.mockResolvedValue([target]);
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/forward', payload: { msgId: 'msg-1', targetConversationIds: ['conv-2'] } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ success: true, forwarded: 1 });
    expect(zaloOpsMock.forwardMessage).toHaveBeenCalledWith(
      'za-1',
      'hello',
      ['ext-1'],
      0,
      expect.objectContaining({ id: 'zalo-msg-1' }),
    );
  });

  it('rejects a destination on another nick before forwarding', async () => {
    prismaMock.conversation.findMany.mockResolvedValueOnce([]);
    const response = await buildApp().inject({
      method: 'POST', url: '/api/v1/conversations/conv-1/forward',
      payload: { msgId: 'msg-1', targetConversationIds: ['other-nick-chat'] },
    });
    expect(response.statusCode).toBe(403);
    expect(prismaMock.conversation.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['other-nick-chat'] }, orgId: 'org-1', zaloAccountId: 'za-1' },
    }));
    expect(zaloOpsMock.forwardMessage).not.toHaveBeenCalled();
    expect(zaloOpsMock.sendFile).not.toHaveBeenCalled();
  });

  it('does not fetch a forward attachment from an unrecognized storage host', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    prismaMock.message.findFirst.mockResolvedValueOnce({
      id: 'msg', zaloMsgId: '123', senderType: 'contact', contentType: 'image',
      content: JSON.stringify({ href: 'https://unknown-storage.example/image.jpg' }),
      sentAt: new Date(),
    });
    prismaMock.conversation.findMany.mockResolvedValueOnce([{ ...CONV, id: 'conv-2' }]);
    try {
      const response = await buildApp().inject({
        method: 'POST', url: '/api/v1/conversations/conv-1/forward',
        payload: { msgId: 'msg', targetConversationIds: ['conv-2'] },
      });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(zaloOpsMock.sendFile).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('forwards image messages by resending the media file to targets', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'image/jpeg' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    vi.stubGlobal('fetch', fetchMock);
    prismaMock.message.findFirst.mockResolvedValueOnce({
      id: 'msg-img-1',
      zaloMsgId: 'zalo-img-1',
      zaloCliMsgId: 'cli-img-1',
      senderUid: 'customer-1',
      senderType: 'contact',
      repliedByUserId: null,
      content: JSON.stringify({ caption: 'Forwarded caption', href: 'http://localhost:9000/zalocrm-attachments/2026-05-25/image.jpg', thumb: 'http://localhost:9000/zalocrm-attachments/2026-05-25/image.jpg' }),
      contentType: 'image',
      sentAt: new Date('2026-05-25T00:00:00.000Z'),
    });
    const target = { ...CONV, id: 'conv-2', contactId: 'target-contact', zaloAccount: ACCOUNT };
    prismaMock.conversation.findFirst.mockResolvedValueOnce(CONV);
    prismaMock.conversation.findMany.mockResolvedValue([target]);

    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations/conv-1/forward',
      payload: { msgId: 'msg-img-1', targetConversationIds: ['conv-2'] },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ success: true, forwarded: 1, failed: 0 });
    expect(fetchMock).toHaveBeenCalled();
    expect(storeMedia).toHaveBeenCalledWith({ orgId: 'org-1', kind: 'contacts', id: 'target-contact' },
      Buffer.from([1, 2, 3]), 'image/jpeg', 'image.jpg');
    expect(zaloOpsMock.sendFile).toHaveBeenCalledWith('za-1', 'ext-1', 0, [expect.stringContaining('image.jpg')], expect.anything());
    expect(prismaMock.message.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ conversationId: 'conv-2', content: expect.stringContaining('https://storage.example/target'), contentType: 'image', senderType: 'self' }),
    }));
    const forwarded = JSON.parse(prismaMock.message.create.mock.calls.at(-1)![0].data.content);
    expect(forwarded).toMatchObject({ href: 'https://storage.example/target', thumb: 'https://storage.example/target', caption: 'Forwarded caption' });
    vi.unstubAllGlobals();
  });

  it('returns 400 when msgId or targetConversationIds missing', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/forward', payload: { msgId: 'msg-1' } });
    expect(res.statusCode).toBe(400);
  });
});

// ── Pin / Unpin ───────────────────────────────────────────────────────────────
describe('POST /api/v1/conversations/:id/pin', () => {
  it('happy path — pins conversation', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/pin', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(zaloOpsMock.pinConversation).toHaveBeenCalledWith('za-1', true, 'ext-1', 0);
  });
});

describe('POST /api/v1/conversations/:id/unpin', () => {
  it('happy path — unpins conversation', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/unpin', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(zaloOpsMock.pinConversation).toHaveBeenCalledWith('za-1', false, 'ext-1', 0);
  });
});

// ── Sticker ───────────────────────────────────────────────────────────────────
describe('POST /api/v1/conversations/:id/sticker', () => {
  it('happy path — sends sticker and creates message row', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/sticker', payload: { stickerId: 101 } });
    expect(res.statusCode).toBe(200);
    expect(zaloOpsMock.sendSticker).toHaveBeenCalledWith('za-1', { id: 101, cateId: 0, type: 0 }, 'ext-1', 0, undefined);
    expect(prismaMock.message.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ contentType: 'sticker' }) }));
  });

  it('returns 400 when stickerId missing', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/sticker', payload: {} });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'stickerId required' });
  });
});

// ── Link ──────────────────────────────────────────────────────────────────────
describe('POST /api/v1/conversations/:id/link', () => {
  it('happy path — sends link and creates message row', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/link', payload: { url: 'https://example.com' } });
    expect(res.statusCode).toBe(200);
    expect(zaloOpsMock.sendLink).toHaveBeenCalledWith('za-1', 'ext-1', 0, { link: 'https://example.com' }, undefined);
    expect(prismaMock.message.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ contentType: 'link' }) }));
  });

  it('returns 400 when url is empty', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/link', payload: { url: '  ' } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'url required' });
  });
});

// ── Card ──────────────────────────────────────────────────────────────────────
describe('POST /api/v1/conversations/:id/card', () => {
  it('happy path — sends card and creates message row', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/card', payload: { contactId: 'contact-99' } });
    expect(res.statusCode).toBe(200);
    expect(zaloOpsMock.sendCard).toHaveBeenCalledWith('za-1', 'ext-1', 0, 'contact-99', undefined);
    expect(prismaMock.message.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ contentType: 'contact_card' }) }));
  });

  it('returns 400 when contactId is empty', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/conversations/conv-1/card', payload: { contactId: '' } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'contactId required' });
  });
});
