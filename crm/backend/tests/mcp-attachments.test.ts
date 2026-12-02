import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getGroupRoster: vi.fn(),
  findMessage: vi.fn(),
  updateMessage: vi.fn(),
  sendMessage: vi.fn().mockResolvedValue({ attachment: [{ msgId: 123 }] }),
  createMessage: vi.fn(async ({ data }) => ({ id: data.id, content: data.content, mentions: data.mentions })),
  sendNativeVideo: vi.fn().mockResolvedValue({ msgId: 123 }),
  sendFile: vi.fn(),
  uploadBuffer: vi.fn().mockResolvedValue({ url: 'https://example.test/a', size: 3 }),
}));
vi.mock('../src/shared/database/prisma-client.js', async () => ({
  tenantTransaction: (await import('./test-helpers.js')).mockTransactionWithoutBotBindings,
  prisma: {
    user: { findUnique: async () => ({ fullName: 'Sale', isActive: true, orgId: 'org', permissionGroup: { orgId: 'org', archivedAt: null, grants: { conversation: { edit: true } } } }) },
    message: { create: mocks.createMessage, findUnique: mocks.findMessage, update: mocks.updateMessage },
    conversation: {
      findFirst: async () => ({ id: 'c', orgId: 'org', threadType: 'group', externalThreadId: 'thread', zaloAccountId: 'nick', zaloAccount: {} }),
      update: vi.fn(),
    },
  },
}));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => { req.user = { id: 'u', orgId: 'org', role: 'member' }; },
}));
vi.mock('../src/modules/zalo/zalo-access-middleware.js', () => ({ requireZaloAccess: () => async () => {} }));
vi.mock('../src/modules/zalo/group-roster.js', () => ({ getGroupRoster: mocks.getGroupRoster }));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({
  zaloPool: { getInstance: () => ({ api: { sendMessage: mocks.sendMessage } }) },
}));
vi.mock('../src/modules/zalo/zalo-rate-limiter.js', () => ({
  zaloRateLimiter: { checkLimits: async () => ({ allowed: true }), recordSend: vi.fn() },
}));
vi.mock('../src/shared/storage/minio-client.js', () => ({
  uploadBuffer: mocks.uploadBuffer,
}));
vi.mock('../src/modules/media/media-service.js', () => ({
  compressImage: async (buffer: Buffer, mimeType: string) => ({ buffer, mimeType }),
}));
vi.mock('../src/shared/realtime/emit-chat.js', () => ({ emitChatMessage: vi.fn() }));
vi.mock('../src/shared/video-processor.js', () => ({
  generateThumbnail: async () => { throw new Error('No thumbnail'); },
  sendNativeVideo: mocks.sendNativeVideo,
}));
vi.mock('../src/shared/zalo-operations.js', () => ({ zaloOps: { sendFile: mocks.sendFile } }));

import { chatAttachmentRoutes } from '../src/modules/chat/chat-attachment-routes.js';

async function upload(filename: string, mime: string, mentions?: unknown, caption = '@Lan') {
  const app = Fastify();
  await app.register(multipart);
  await app.register(chatAttachmentRoutes);
  const boundary = 'test-boundary';
  const fields = [
    'Content-Disposition: form-data; name="caption"\r\n\r\n' + caption,
    ...(mentions ? ['Content-Disposition: form-data; name="mentions"\r\n\r\n' + JSON.stringify(mentions)] : []),
    'Content-Disposition: form-data; name="file"; filename="' + filename + '"\r\nContent-Type: ' + mime + '\r\n\r\nabc',
  ];
  const payload = fields.map((field) => '--' + boundary + '\r\n' + field + '\r\n').join('') + '--' + boundary + '--\r\n';
  try {
    return await app.inject({
      method: 'POST', url: '/api/v1/conversations/c/attachments', payload,
      headers: { 'content-type': 'multipart/form-data; boundary=' + boundary },
    });
  } finally {
    await app.close();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getGroupRoster.mockResolvedValue({ status: 'complete', members: [{ uid: '1234567', displayName: 'Lan', verified: true }] });
});

it('passes group image mentions to Zalo and stores the SDK attachment ID', async () => {
  const mentions = [{ uid: '1234567', pos: 0, len: 4 }];
  const response = await upload('photo.png', 'image/png', mentions);
  expect(response.statusCode).toBe(200);
  expect(mocks.uploadBuffer).toHaveBeenCalledWith({ orgId: 'org', kind: 'groups', id: 'thread' }, Buffer.from('abc'), 'image/png', 'photo.png');
  expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ msg: '@Lan', mentions }), 'thread', 1);
  const stored = mocks.createMessage.mock.calls[0][0].data;
  expect(stored).toMatchObject({ zaloMsgId: '123', mentions: [{ ...mentions[0], type: 0 }] });
  expect(JSON.parse(stored.content).caption).toBe('@Lan');
  expect(response.json().messages[0]).toMatchObject({ mentions: stored.mentions, content: stored.content });
});

it('sends an explicit @All in an image caption without loading the roster', async () => {
  const mentions = [{ uid: '-1', pos: 3, len: 4 }];
  const response = await upload('photo.webp', 'image/webp', mentions, '😀 @All');
  expect(response.statusCode).toBe(200);
  expect(mocks.getGroupRoster).not.toHaveBeenCalled();
  expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ msg: '😀 @All', mentions }), 'thread', 1);
});

it.each([['complete', 422], ['partial', 503]] as const)(
  'blocks an unverified image mention on a %s roster before uploading or sending', async (status, expectedCode) => {
    mocks.getGroupRoster.mockResolvedValue({ status, members: [] });
    const response = await upload('photo.jpg', 'image/jpeg', [{ uid: '1234567', pos: 0, len: 4 }]);
    expect(response.statusCode).toBe(expectedCode);
    expect(mocks.getGroupRoster.mock.calls[0].slice(0, 3)).toEqual(['org', 'nick', 'thread']);
    expect(mocks.uploadBuffer).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  },
);

it('rejects caption mentions for a document before any send', async () => {
  const response = await upload('report.pdf', 'application/pdf', [{ uid: '1234567', pos: 0, len: 4 }]);
  expect(response.statusCode).toBe(400);
  expect(mocks.sendMessage).not.toHaveBeenCalled();
  expect(mocks.sendFile).not.toHaveBeenCalled();
});

it('does not resend a video if persistence failed after Zalo returned success', async () => {
  mocks.createMessage.mockRejectedValueOnce(new Error('Database unavailable'));
  const response = await upload('video.mp4', 'video/mp4');
  expect(response.statusCode).toBe(500);
  expect(mocks.sendNativeVideo).toHaveBeenCalledOnce();
  expect(mocks.sendFile).not.toHaveBeenCalled();
});

it('preserves an image caption and mention when the listener inserts the self echo first', async () => {
  const echo = { id: 'echo', conversationId: 'c', zaloMsgId: '123', contentType: 'image', senderType: 'self', sentVia: 'user_native' };
  mocks.createMessage.mockRejectedValueOnce({ code: 'P2002', meta: { target: ['conversation_id', 'zalo_msg_id'] } });
  mocks.findMessage.mockResolvedValue(echo);
  mocks.updateMessage.mockImplementation(async ({ data }) => ({ ...echo, ...data, zaloMsgIdNum: '123' }));
  const response = await upload('photo.png', 'image/png', [{ uid: '1234567', pos: 0, len: 4 }]);
  expect(response.statusCode, response.body).toBe(200);
  const [message] = response.json().messages;
  expect(message).toMatchObject({ id: 'echo', mentions: [{ uid: '1234567', pos: 0, len: 4, type: 0 }] });
  expect(JSON.parse(message.content).caption).toBe('@Lan');
  expect(mocks.sendMessage).toHaveBeenCalledOnce();
});
