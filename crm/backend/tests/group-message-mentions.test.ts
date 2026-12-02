import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mockIO, mockPrisma, mockUser, mockTransactionWithoutBotBindings } from './test-helpers.js';

const db = { ...mockPrisma(), user: { findUnique: async () => ({ fullName: 'Sale', isActive: true, orgId: 'org-1', permissionGroup: { orgId: 'org-1', archivedAt: null, grants: { conversation: { edit: true } } } }) } };
const getGroupRoster = vi.fn();
const sendMessage = vi.fn();
vi.mock('../src/shared/database/prisma-client.js', () => ({
  prisma: db,
  tenantTransaction: mockTransactionWithoutBotBindings,
}));
vi.mock('../src/modules/zalo/group-roster.js', () => ({ getGroupRoster }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => { req.user = mockUser({ role: 'member' }); },
}));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({ zaloPool: { getInstance: () => ({ api: { sendMessage } }) } }));
vi.mock('../src/modules/zalo/zalo-rate-limiter.js', () => ({
  zaloRateLimiter: { checkLimits: async () => ({ allowed: true }), recordSend: vi.fn() },
}));

const { ZaloOpError } = await import('../src/shared/zalo-operations.js');
const { chatRoutes } = await import('../src/modules/chat/chat-routes.js');
const app = Fastify();
const conversation = {
  id: 'c', orgId: 'org-1', threadType: 'group', externalThreadId: 'g', zaloAccountId: 'a',
  zaloAccount: { id: 'a', zaloUid: '999' },
};

beforeAll(async () => {
  app.decorate('io', mockIO());
  await app.register(chatRoutes);
});
afterAll(() => app.close());
beforeEach(() => {
  vi.clearAllMocks();
  db.conversation.findFirst.mockResolvedValue(conversation);
  db.zaloAccount.findFirst.mockResolvedValue({ ownerUserId: 'other-sale', privacyMode: 'sub', archivedAt: null });
  db.zaloAccountAccess.findFirst.mockResolvedValue({ permission: 'chat' });
  db.message.findFirst.mockResolvedValue({
    zaloMsgId: '101', senderUid: '789', content: 'Xin chào', contentType: 'text', sentAt: new Date(1),
  });
  db.message.create.mockImplementation(async ({ data }) => data);
  getGroupRoster.mockResolvedValue({ status: 'complete', members: [{ uid: '123', displayName: 'Hà', verified: true }] });
  sendMessage.mockResolvedValue({ message: { msgId: '321' } });
});

function send(content: string, mentions?: unknown[], replyMessageId?: string) {
  return app.inject({ method: 'POST', url: '/api/v1/conversations/c/messages', payload: { content, mentions, replyMessageId } });
}

it('sends and persists a quote with independently selected group mentions at UTF-16 offsets', async () => {
  const content = '😀 Chào @Hà @All';
  const mentions = [{ uid: '123', pos: 8, len: 3 }, { uid: '-1', pos: 12, len: 4 }];
  const response = await send(content, mentions, 'r');
  expect(response.statusCode, response.body).toBe(200);
  expect(getGroupRoster.mock.calls[0]?.slice(0, 3)).toEqual(['org-1', 'a', 'g']);
  const quote = expect.objectContaining({ msgId: '101', uidFrom: '789' });
  expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ msg: content, quote, mentions }), 'g', 1);
  expect(response.json()).toMatchObject({
    content, quote, mentions: [{ ...mentions[0], type: 0 }, { ...mentions[1], type: 1 }],
  });
});

it('keeps a typed @All in a quote reply as plain text', async () => {
  const response = await send('@All', undefined, 'r');
  expect(response.statusCode, response.body).toBe(200);
  const [payload] = sendMessage.mock.calls[0];
  expect(payload).toMatchObject({ msg: '@All', quote: { msgId: '101' } });
  expect(payload.mentions).toBeUndefined();
  expect(getGroupRoster).not.toHaveBeenCalled();
});

it('preserves the Zalo rejection for @All without expanding it to member sends', async () => {
  sendMessage.mockRejectedValueOnce(Object.assign(new Error('Group permission denied [zalo:123]'), { name: 'ZaloApiError' }));
  const mentions = [{ uid: '-1', pos: 0, len: 4 }];
  const response = await send('@All', mentions);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().metadata).toMatchObject({ sendStatus: 'failed', failCode: '123' });
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ msg: '@All', mentions }, 'g', 1);
  expect(getGroupRoster).not.toHaveBeenCalled();
});

it.each([[true, 200], [false, 503]] as const)(
  'on a partial roster a retained UID with verified=%s yields %i', async (verified, expectedCode) => {
    getGroupRoster.mockResolvedValue({ status: 'partial', members: [{ uid: '123', displayName: 'Hà', verified }] });
    const response = await send('@Hà', [{ uid: '123', pos: 0, len: 3 }]);
    expect(response.statusCode, response.body).toBe(expectedCode);
    expect(sendMessage).toHaveBeenCalledTimes(verified ? 1 : 0);
  },
);

it.each([['complete', 422], ['partial', 503], ['stale', 503], ['loading', 503]] as const)(
  'returns the correct error for an unknown UID with a %s roster', async (status, code) => {
    getGroupRoster.mockResolvedValue({ status, members: [] });
    const response = await send('@Hà', [{ uid: '123', pos: 0, len: 3 }]);
    expect(response.statusCode, response.body).toBe(code);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(db.message.create).not.toHaveBeenCalled();
  },
);

it.each([
  ['invalid UID', [{ uid: '-2', pos: 3, len: 3 }]],
  ['numeric sentinel', [{ uid: -1, pos: 3, len: 3 }]],
  ['offset inside emoji', [{ uid: '123', pos: 1, len: 3 }]],
  ['out-of-range length', [{ uid: '123', pos: 3, len: 7 }]],
  ['overlap', [{ uid: '123', pos: 3, len: 3 }, { uid: '123', pos: 3, len: 3 }]],
] as const)('rejects %s before sending', async (_reason, mentions) => {
  const response = await send('😀 @Hà', [...mentions]);
  expect(response.statusCode, response.body).toBe(400);
  expect(sendMessage).not.toHaveBeenCalled();
});

it('rejects explicit mentions on direct chat without sending or loading any group', async () => {
  db.conversation.findFirst.mockResolvedValue({ ...conversation, threadType: 'user' });
  const response = await send('@All', [{ uid: '-1', pos: 0, len: 4 }]);
  expect(response.statusCode, response.body).toBe(400);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(getGroupRoster).not.toHaveBeenCalled();
});

it('checks the conversation chat grant before looking up a group member', async () => {
  db.zaloAccount.findFirst.mockResolvedValue({ ownerUserId: 'other-sale', privacyMode: 'sub', archivedAt: null });
  db.zaloAccountAccess.findFirst.mockResolvedValue({ permission: 'read' });
  const response = await send('@Hà', [{ uid: '123', pos: 0, len: 3 }]);
  expect(response.statusCode, response.body).toBe(403);
  expect(getGroupRoster).not.toHaveBeenCalled();
  expect(sendMessage).not.toHaveBeenCalled();
});

it('honors the visibility restriction from the sending nick when a UID is supplied directly', async () => {
  getGroupRoster.mockRejectedValue(new ZaloOpError('Group member list hidden', 'INVALID_PARAMS', 403));
  const response = await send('@Hà', [{ uid: '123', pos: 0, len: 3 }]);
  expect(response.statusCode, response.body).toBe(403);
  expect(sendMessage).not.toHaveBeenCalled();
});

it('reuses the row inserted by a self echo before a mention send finishes persisting', async () => {
  const echo = {
    id: 'echo', conversationId: 'c', zaloMsgId: '321', content: '@Hà', senderType: 'self', sentVia: 'user_native',
    metadata: { sender: { kind: 'user_native', name: 'Nick owner', syncedFromNative: true } },
  };
  db.message.create.mockRejectedValueOnce({ code: 'P2002', meta: { target: ['conversation_id', 'zalo_msg_id'] } });
  db.message.findUnique.mockImplementation(async ({ where }) =>
    where.conversationId_zaloMsgId?.zaloMsgId === '321' ? echo : null);
  db.message.update.mockImplementation(async ({ data }) => ({ ...echo, ...data }));
  const response = await app.inject({ method: 'POST', url: '/api/v1/conversations/c/messages', payload: {
    content: '@Hà', mentions: [{ uid: '123', pos: 0, len: 3 }], echoId: 'intent', replyMessageId: 'r',
  } });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    id: 'echo', echoId: 'intent', quote: { msgId: '101' }, mentions: [{ uid: '123', pos: 0, len: 3, type: 0 }],
    sentVia: 'user', metadata: { sender: { kind: 'user_crm', name: 'Sale' } },
  });
  expect(sendMessage).toHaveBeenCalledOnce();
});
