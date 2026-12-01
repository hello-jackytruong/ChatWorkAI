import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendMessage: vi.fn().mockResolvedValue({ attachment: [{ msgId: 123 }] }),
  createMediaMessage: vi.fn().mockResolvedValue({ id: 'crm-message' }),
  sendNativeVideo: vi.fn().mockResolvedValue({ msgId: 123 }),
  sendFile: vi.fn(),
  uploadBuffer: vi.fn().mockResolvedValue({ url: 'https://example.test/a', size: 3 }),
}));
vi.mock('../src/shared/database/prisma-client.js', () => ({
  prisma: { conversation: {
    findFirst: async () => ({ id: 'c', orgId: 'org', threadType: 'group', externalThreadId: 'thread', zaloAccountId: 'nick', zaloAccount: {} }),
    update: vi.fn(),
  } },
}));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => { req.user = { id: 'u', orgId: 'org', role: 'member' }; },
}));
vi.mock('../src/modules/zalo/zalo-access-middleware.js', () => ({ requireZaloAccess: () => async () => {} }));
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
vi.mock('../src/modules/chat/chat-helpers.js', () => ({
  getUserFullName: async () => 'Staff', createMediaMessage: mocks.createMediaMessage,
}));
vi.mock('../src/shared/video-processor.js', () => ({
  generateThumbnail: async () => { throw new Error('No thumbnail'); },
  sendNativeVideo: mocks.sendNativeVideo,
}));
vi.mock('../src/shared/zalo-operations.js', () => ({ zaloOps: { sendFile: mocks.sendFile } }));

import { chatAttachmentRoutes } from '../src/modules/chat/chat-attachment-routes.js';

async function upload(filename: string, mime: string, mentions?: unknown) {
  const app = Fastify();
  await app.register(multipart);
  await app.register(chatAttachmentRoutes);
  const boundary = 'test-boundary';
  const fields = [
    'Content-Disposition: form-data; name="caption"\r\n\r\n@Lan',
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

it('passes group image mentions to Zalo and stores the SDK attachment ID', async () => {
  const mentions = [{ uid: '1234567', pos: 0, len: 4 }];
  const response = await upload('photo.png', 'image/png', mentions);
  expect(response.statusCode).toBe(200);
  expect(mocks.uploadBuffer).toHaveBeenCalledWith({ orgId: 'org', kind: 'groups', id: 'thread' }, Buffer.from('abc'), 'image/png', 'photo.png');
  expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ msg: '@Lan', mentions }), 'thread', 1);
  expect(mocks.createMediaMessage).toHaveBeenCalledWith(expect.objectContaining({ zaloMsgId: '123' }));
});

it('rejects caption mentions for a document before any send', async () => {
  mocks.sendMessage.mockClear();
  const response = await upload('report.pdf', 'application/pdf', [{ uid: '1234567', pos: 0, len: 4 }]);
  expect(response.statusCode).toBe(400);
  expect(mocks.sendMessage).not.toHaveBeenCalled();
  expect(mocks.sendFile).not.toHaveBeenCalled();
});

it('does not resend a video if persistence failed after Zalo returned success', async () => {
  mocks.createMediaMessage.mockRejectedValueOnce(new Error('Database unavailable'));
  const response = await upload('video.mp4', 'video/mp4');
  expect(response.statusCode).toBe(500);
  expect(mocks.sendNativeVideo).toHaveBeenCalledOnce();
  expect(mocks.sendFile).not.toHaveBeenCalled();
});
