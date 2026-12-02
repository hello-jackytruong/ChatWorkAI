import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from '../chatbot-db-fixture.js';
import { signFixtureAccess } from '../auth-session-fixture.js';

const { downloadSource, downloadForSend } = vi.hoisted(() => ({
  downloadSource: vi.fn(),
  downloadForSend: vi.fn(),
}));
vi.mock('../../src/modules/chat/chat-media-helpers.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/modules/chat/chat-media-helpers.js')>(),
  downloadMediaToTemp: downloadSource,
  downloadChatMedia: downloadForSend,
}));

describe.runIf(process.env.AUTHORIZATION_MEDIA_DB_TEST === '1')('chat attachment authorization', () => {
  const app = Fastify();
  const origin = 'https://crm.fixture.invalid/files';
  const normalUrl = origin + '/media/ordinary.pdf';
  const privateUrl = origin + '/media/private.pdf';
  const foreignUrl = origin + '/media/foreign.pdf';
  const libraryUrl = origin + '/media/library.jpg';
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let uploadDir: string;
  let prisma: typeof import('../../src/shared/database/prisma-client.js').prisma;
  let tokens: Record<string, string>;

  beforeAll(async () => {
    db = await createChatbotDb();
    uploadDir = await mkdtemp(join(tmpdir(), 'zcrm-media-fixture-'));
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('TENANT_GUARD_MODE', 'off');
    vi.stubEnv('RLS_SET_CONFIG', 'false');
    vi.stubEnv('STORAGE_DRIVER', 'local');
    vi.stubEnv('UPLOAD_DIR', uploadDir);
    vi.stubEnv('LOCAL_PUBLIC_URL', origin);
    vi.stubEnv('REDIS_URL', '');
    vi.stubEnv('CLAMAV_ENABLED', 'false');
    ({ prisma } = await import('../../src/shared/database/prisma-client.js'));
    await prisma.organization.createMany({ data: [{ id: 'fixture', name: 'Fixture' }, { id: 'other', name: 'Other' }] });
    await prisma.permissionGroup.createMany({ data: [
      { id: 'media-only', orgId: 'fixture', name: 'Media only', grants: { media: { create: true, access: true } } },
      { id: 'media-chat', orgId: 'fixture', name: 'Media + chat',
        grants: { media: { create: true, access: true, edit: true }, conversation: { access: true, edit: true } } },
    ] });
    await prisma.user.createMany({ data: [
      { id: 'owner', orgId: 'fixture', fullName: 'Content owner', passwordHash: 'fixture', role: 'member', permissionGroupId: 'media-chat' },
      { id: 'reader', orgId: 'fixture', fullName: 'Reader', passwordHash: 'fixture', role: 'member', permissionGroupId: 'media-chat' },
      { id: 'media', orgId: 'fixture', fullName: 'Other employee', passwordHash: 'fixture', role: 'member', permissionGroupId: 'media-only' },
      { id: 'admin', orgId: 'fixture', fullName: 'Org admin', passwordHash: 'fixture', role: 'admin' },
      { id: 'foreign', orgId: 'other', fullName: 'Foreign user', passwordHash: 'fixture', role: 'owner' },
    ] });
    await prisma.zaloAccount.createMany({ data: [
      { id: 'ordinary', orgId: 'fixture', ownerUserId: 'owner', privacyMode: 'sub' },
      { id: 'private', orgId: 'fixture', ownerUserId: 'owner', privacyMode: 'main' },
      { id: 'foreign-nick', orgId: 'other', ownerUserId: 'foreign', privacyMode: 'sub' },
    ] });
    await prisma.zaloAccountAccess.createMany({ data: [
      { zaloAccountId: 'ordinary', userId: 'reader', permission: 'read' },
      { zaloAccountId: 'ordinary', userId: 'media', permission: 'chat' },
      { zaloAccountId: 'private', userId: 'admin', permission: 'admin' },
    ] });
    await prisma.conversation.createMany({ data: [
      { id: 'ordinary-thread', orgId: 'fixture', zaloAccountId: 'ordinary' },
      { id: 'private-thread', orgId: 'fixture', zaloAccountId: 'private', externalThreadId: 'fixture-recipient' },
      { id: 'foreign-thread', orgId: 'other', zaloAccountId: 'foreign-nick' },
    ] });
    for (const [id, conversationId, href] of [
      ['ordinary-file', 'ordinary-thread', normalUrl],
      ['private-file', 'private-thread', privateUrl],
      ['foreign-file', 'foreign-thread', foreignUrl],
    ]) {
      await prisma.message.create({ data: {
        id, conversationId, content: JSON.stringify({ href, mime: 'application/pdf' }),
        contentType: 'file', senderType: 'contact', sentAt: new Date(),
      } });
    }
    await prisma.userPrivacySession.create({ data: {
      userId: 'owner', sessionToken: 'fixture-unlock', expiresAt: new Date(Date.now() + 900_000),
    } });
    await prisma.mediaAsset.create({ data: {
      id: 'library-asset', orgId: 'fixture', ownerUserId: 'owner', kind: 'image', name: 'Fixture',
      blobs: { create: {
        orgId: 'fixture', ownerFolder: 'users/owner', contentHash: 'fixture',
        minioKey: 'media/library.jpg', publicUrl: libraryUrl, mimeType: 'image/jpeg', sizeBytes: 15,
      } },
    } });
    await prisma.mediaAsset.create({ data: {
      id: 'private-library-asset', orgId: 'fixture', ownerUserId: 'owner', kind: 'image', name: 'Private',
      source: 'saved_from_chat', sourceIsPrivateNick: true, sourceZaloAccountId: 'private',
      blobs: { create: {
        orgId: 'fixture', ownerFolder: 'users/owner', contentHash: 'private-fixture',
        minioKey: 'media/private-library.jpg', publicUrl: origin + '/media/private-library.jpg',
        mimeType: 'image/jpeg', sizeBytes: 15,
      } },
    } });
    for (const filename of ['ordinary.pdf', 'private.pdf', 'foreign.pdf', 'library.jpg', 'private-library.jpg', 'unbound.pdf']) {
      const path = join(uploadDir, 'media', filename);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, filename);
    }
    downloadSource.mockResolvedValue({ path: join(uploadDir, 'media', 'ordinary.pdf'), cleanup: vi.fn().mockResolvedValue(undefined) });
    await app.register(jwt, { secret: randomUUID() });
    const { mediaRoutes } = await import('../../src/modules/media/media-routes.js');
    await app.register(mediaRoutes);
    await app.ready();
    tokens = Object.fromEntries(await Promise.all(['owner', 'reader', 'media', 'admin'].map(async id =>
      [id, await signFixtureAccess(app, db.pool, id, 'fixture')],
    )));
  }, 240_000);

  afterAll(async () => {
    try {
      await app.close();
      await prisma?.$disconnect();
      if (uploadDir) await rm(uploadDir, { recursive: true, force: true });
    } finally {
      await db?.close();
      vi.unstubAllEnvs();
    }
  });

  const headers = (id: string, unlocked = false) => ({
    authorization: 'Bearer ' + tokens[id],
    ...(unlocked ? { cookie: 'priv_session=fixture-unlock' } : {}),
  });
  const save = (id: string, messageId: string, unlocked = false) => app.inject({
    method: 'POST', url: '/api/v1/media/save-from-chat', headers: headers(id, unlocked),
    payload: { messageId },
  });
  const download = (id: string, target: string, unlocked = false) => app.inject({
    url: '/api/v1/media/download', query: { url: target, name: 'Tài liệu.pdf' }, headers: headers(id, unlocked),
  });

  it('rejects an unauthorized batch before downloading or saving any item', async () => {
    expect((await save('media', 'ordinary-file')).statusCode).toBe(403);
    expect((await save('admin', 'ordinary-file')).statusCode).toBe(404);
    expect((await save('admin', 'private-file', true)).statusCode).toBe(404);
    expect((await save('owner', 'private-file')).statusCode).toBe(404);

    const denied = await app.inject({
      method: 'POST', url: '/api/v1/media/save-from-chat-batch', headers: headers('reader'),
      payload: { messageIds: ['ordinary-file', 'foreign-file'] },
    });
    expect(denied.statusCode).toBe(404);
    expect(downloadSource).not.toHaveBeenCalled();
    expect(await prisma.mediaAsset.count({ where: { source: 'saved_from_chat', sourceZaloAccountId: 'ordinary' } })).toBe(0);

    const allowed = await save('reader', 'ordinary-file');
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(await prisma.mediaAsset.count({ where: { source: 'saved_from_chat', sourceZaloAccountId: 'ordinary' } })).toBe(1);
  });

  it('requires the send grant, a nick chat ACL and an unlocked private nick before dispatch', async () => {
    const post = (id: string, path: string, conversationId: string, unlocked = false) => app.inject({
      method: 'POST', url: path, headers: headers(id, unlocked),
      payload: { conversationId, assetIds: ['library-asset'] },
    });
    for (const path of ['/api/v1/media/library-asset/send', '/api/v1/media/album/send']) {
      expect((await post('media', path, 'ordinary-thread')).statusCode).toBe(403);
      expect((await post('reader', path, 'ordinary-thread')).statusCode).toBe(404);
      expect((await post('admin', path, 'ordinary-thread')).statusCode).toBe(404);
      expect((await post('owner', path, 'private-thread')).json().code).toBe('PRIVACY_LOCKED');
      expect((await post('owner', path, 'private-thread', true)).json().code).toBe('NICK_NOT_CONNECTED');
    }
    expect(downloadForSend).not.toHaveBeenCalled();
    expect((await prisma.mediaAsset.findUniqueOrThrow({ where: { id: 'library-asset' } })).usageCount).toBe(0);

    const { zaloPool } = await import('../../src/modules/zalo/zalo-pool.js');
    const { zaloOps } = await import('../../src/shared/zalo-operations.js');
    const { zaloRateLimiter } = await import('../../src/modules/zalo/zalo-rate-limiter.js');
    const instance = vi.spyOn(zaloPool, 'getInstance').mockReturnValue({
      api: {}, status: 'connected',
    } as ReturnType<typeof zaloPool.getInstance>);
    const limits = vi.spyOn(zaloRateLimiter, 'checkLimits').mockResolvedValue({ allowed: true });
    const recordSend = vi.spyOn(zaloRateLimiter, 'recordSend').mockResolvedValue(undefined);
    const sendImage = vi.spyOn(zaloOps, 'sendImage').mockResolvedValue({ msgId: 'fixture-image' } as never);
    downloadForSend.mockResolvedValue({
      path: join(uploadDir, 'media', 'library.jpg'),
      stored: { url: libraryUrl },
      cleanup: vi.fn().mockResolvedValue(undefined),
    });
    try {
      const sent = await post('owner', '/api/v1/media/library-asset/send', 'private-thread', true);
      expect(sent.statusCode, sent.body).toBe(200);
      const album = await post('owner', '/api/v1/media/album/send', 'private-thread', true);
      expect(album.statusCode, album.body).toBe(200);
      expect(sendImage).toHaveBeenCalledTimes(2);
      expect(sendImage.mock.calls.map(([account, recipient]) => [account, recipient])).toEqual([
        ['private', 'fixture-recipient'], ['private', 'fixture-recipient'],
      ]);
    } finally {
      instance.mockRestore();
      limits.mockRestore();
      recordSend.mockRestore();
      sendImage.mockRestore();
    }
  });

  it('authorizes the exact object through a chat message or library asset in the same organization', async () => {
    const allowed = await download('reader', normalUrl);
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.body).toBe('ordinary.pdf');
    expect(allowed.headers['content-disposition']).toContain("filename*=UTF-8''T%C3%A0i%20li%E1%BB%87u.pdf");
    expect(allowed.headers['cache-control']).toBe('no-store');
    expect((await download('admin', normalUrl)).statusCode).toBe(404);
    expect((await download('reader', foreignUrl)).statusCode).toBe(404);
    expect((await download('owner', privateUrl)).statusCode).toBe(404);
    expect((await download('owner', privateUrl, true)).body).toBe('private.pdf');
    expect((await download('owner', origin + '/media/unbound.pdf')).statusCode).toBe(404);
    expect((await download('reader', libraryUrl)).statusCode).toBe(404);
    expect((await download('owner', libraryUrl)).body).toBe('library.jpg');
    await prisma.zaloAccountAccess.deleteMany({ where: { zaloAccountId: 'ordinary', userId: 'reader' } });
    expect((await download('reader', normalUrl)).statusCode).toBe(404);
  });

  it('keeps private chat copies out of library responses before owner-confirmed publication', async () => {
    const list = async (id: string, unlock = false) => {
      const response = await app.inject({ url: '/api/v1/media', headers: headers(id, unlock) });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().items.map((asset: { id: string }) => asset.id);
    };
    const publish = (id: string, unlock = false, confirmShare = true) => app.inject({
      method: 'PATCH', url: '/api/v1/media/private-library-asset', headers: headers(id, unlock),
      payload: { visibility: 'public', confirmShare },
    });
    const downloadById = (id: string, unlock = false) => app.inject({
      url: '/api/v1/media/private-library-asset/download', headers: headers(id, unlock),
    });
    expect(await list('admin')).not.toContain('private-library-asset');
    expect(await list('owner')).not.toContain('private-library-asset');
    expect(await list('owner', true)).toContain('private-library-asset');
    expect((await downloadById('admin', true)).statusCode).toBe(404);
    expect((await downloadById('owner')).statusCode).toBe(404);
    const ownedDownload = await downloadById('owner', true);
    expect(ownedDownload.statusCode, ownedDownload.body).toBe(200);
    expect(ownedDownload.headers['cache-control']).toBe('no-store');
    expect(ownedDownload.json().data).toBe(Buffer.from('private-library.jpg').toString('base64'));
    expect((await publish('admin', true)).statusCode).toBe(403);
    expect((await publish('owner')).statusCode).toBe(403);
    expect((await publish('owner', true, false)).statusCode).toBe(409);
    const published = await publish('owner', true);
    expect(published.statusCode, published.body).toBe(200);
    expect(await list('reader')).toContain('private-library-asset');
  });
});
