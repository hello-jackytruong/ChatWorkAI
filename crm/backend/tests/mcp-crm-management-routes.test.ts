import Fastify from 'fastify';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

const { db, grant, visible, redact, storage, getApi, nickAccess, nickScope } = vi.hoisted(() => ({
  db: {
    status: { create: vi.fn(), findFirst: vi.fn(), delete: vi.fn() },
    contact: { findFirst: vi.fn(), count: vi.fn() },
    appointment: { findMany: vi.fn(), findFirst: vi.fn(), delete: vi.fn() },
    conversation: { findFirst: vi.fn() },
    note: { findFirst: vi.fn(), delete: vi.fn() },
    activityLog: { findMany: vi.fn() },
    contactEngagementDaily: { findMany: vi.fn() },
    message: { findFirst: vi.fn(), findMany: vi.fn() },
    mediaAsset: { findFirst: vi.fn(), findMany: vi.fn() },
    friend: { findFirst: vi.fn(), count: vi.fn() },
    zaloAccount: { findFirst: vi.fn(), findMany: vi.fn() },
    accountFolder: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
    savedFilterPreset: { findUnique: vi.fn(), update: vi.fn() },
  },
  grant: vi.fn(),
  visible: vi.fn(),
  redact: vi.fn(),
  storage: vi.fn(), getApi: vi.fn(), nickAccess: vi.fn(), nickScope: vi.fn(),
}));
vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: db, tenantTransaction: vi.fn() }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (request: any) => {
    request.user = { id: 'member', orgId: 'org', role: 'member' };
  },
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: grant }));
vi.mock('../src/modules/contacts/contact-scope.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/contacts/contact-scope.js')>(),
  assertContactVisible: visible, assertContactEditable: vi.fn(), getContactScope: vi.fn(async () => ({ accessibleContactIds: [] })),
}));
vi.mock('../src/modules/privacy/redact.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/privacy/redact.js')>(),
  buildPrivacyContext: vi.fn(async () => ({ privacyUnlocked: false })), buildOffendingContactIds: redact,
  PRIVACY_BLUR_TOKEN: 'masked',
}));

vi.mock('../src/shared/storage/minio-client.js', () => ({
  getObjectBuffer: storage, uploadBuffer: vi.fn(), keyFromPublicUrl: vi.fn(),
}));
vi.mock('../src/modules/zalo/zalo-scope.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/zalo/zalo-scope.js')>(), getZaloScope: nickScope,
}));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({ zaloPool: { getApi, getInstance: getApi } }));
vi.mock('../src/modules/zalo/zalo-access-middleware.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/zalo/zalo-access-middleware.js')>(), checkZaloAccess: nickAccess,
}));
import { registerEngagementRoutes } from '../src/modules/engagement/engagement-routes.js';
import { folderRoutes } from '../src/modules/chat/folder-routes.js';
import { presetRoutes } from '../src/modules/chat/preset-routes.js';
import { notesRoutes } from '../src/modules/contacts/notes-routes.js';
import { mediaRoutes } from '../src/modules/media/media-routes.js';
import { timelineRoutes } from '../src/modules/activity/timeline-routes.js';
import { zaloLabelsRoutes } from '../src/modules/zalo/zalo-labels-routes.js';

import { statusRoutes } from '../src/modules/contacts/status-routes.js';
import { appointmentRoutes } from '../src/modules/contacts/appointment-routes.js';
import { contactSubResourceRoutes } from '../src/modules/contacts/contact-sub-resource-routes.js';

const app = Fastify();
await app.register(statusRoutes);
await app.register(registerEngagementRoutes);
await app.register(notesRoutes);
await app.register(folderRoutes);
await app.register(presetRoutes);
await app.register(mediaRoutes);
await app.register(timelineRoutes);
await app.register(zaloLabelsRoutes);
await app.register(appointmentRoutes);
await app.register(contactSubResourceRoutes);
afterAll(() => app.close());

beforeEach(() => {
  vi.clearAllMocks();
  grant.mockResolvedValue(true);
  visible.mockResolvedValue(false);
  redact.mockResolvedValue(new Set());
  nickAccess.mockResolvedValue('no_grant');
  nickScope.mockResolvedValue({ isOrgAdmin: false, accessibleIds: ['my-nick'], displayableIds: ['my-nick'] });
  db.contact.findFirst.mockResolvedValue({ id: 'contact', _count: { conversations: 1, appointments: 1 } });
  db.appointment.findFirst.mockResolvedValue({ id: 'appointment', contactId: 'contact' });
  db.appointment.findMany.mockResolvedValue([]);
  db.status.findFirst.mockResolvedValue({ id: 'status' });
  db.friend.count.mockResolvedValue(0);
});

it('requires settings.edit to change status taxonomy and preserves statuses still in use', async () => {
  const remove = () => app.inject({ method: 'DELETE', url: '/api/v1/settings/statuses/status' });
  grant.mockResolvedValue(false);
  expect((await remove()).statusCode).toBe(403);
  expect(grant).toHaveBeenCalledWith('member', 'settings', 'edit');
  expect(db.status.findFirst).not.toHaveBeenCalled();
  grant.mockResolvedValue(true);
  db.contact.count.mockResolvedValue(2);
  expect((await remove()).statusCode).toBe(400);
  expect(db.status.delete).not.toHaveBeenCalled();
});

it('does not look up notes, appointments or conversation links on unseen customers', async () => {
  const lookup = await app.inject('/api/v1/contacts/by-zalo-uid/uid');
  expect(lookup.json()).toEqual({ contact: null });
  expect(db.conversation.findFirst).not.toHaveBeenCalled();
  expect((await app.inject('/api/v1/contacts/contact/appointments')).statusCode).toBe(404);
  expect(db.appointment.findMany).not.toHaveBeenCalled();
  db.appointment.findFirst.mockResolvedValueOnce(null);
  expect((await app.inject({ method: 'DELETE', url: '/api/v1/appointments/appointment' })).statusCode).toBe(404);
  expect(db.appointment.delete).not.toHaveBeenCalled();
  expect(db.appointment.findFirst.mock.lastCall?.[0].where.contact).toMatchObject({
    orgId: 'org', contactAccess: { some: { userId: 'member' } },
  });
});

it('authorizes assets by tenant and owner or public visibility before resolving bytes', async () => {
  const download = () => app.inject('/api/v1/media/asset/download');
  db.mediaAsset.findFirst.mockResolvedValueOnce(null);
  expect((await download()).statusCode).toBe(404);
  expect(storage).not.toHaveBeenCalled();
  expect(db.mediaAsset.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'asset', orgId: 'org', archivedAt: null });

  db.mediaAsset.findFirst.mockResolvedValueOnce({
    name: 'sample', blobs: [{ mimeType: 'image/png', sizeBytes: 512 * 1024 + 1, minioKey: 'key' }],
  });
  expect((await download()).json()).toMatchObject({ webPath: '/media', assetId: 'asset' });
  expect(storage).not.toHaveBeenCalled();

  db.mediaAsset.findFirst.mockResolvedValueOnce({
    name: 'sample', blobs: [{ mimeType: 'image/png', sizeBytes: 3, minioKey: 'key', publicUrl: 'https://test/file.png' }],
  });
  storage.mockResolvedValueOnce(Buffer.from('abc'));
  expect((await download()).json()).toMatchObject({ size: 3, data: 'YWJj', mimeType: 'image/png' });
  expect(storage).toHaveBeenCalledWith('key');
});

it('checks conversation nick permissions before an album send can resolve SDK or storage', async () => {
  db.mediaAsset.findMany.mockResolvedValue([{ id: 'asset', blobs: [] }]);
  db.conversation.findFirst.mockResolvedValueOnce(null);
  const res = await app.inject({ method: 'POST', url: '/api/v1/media/album/send', payload: { assetIds: ['asset'], conversationId: 'conv' } });
  expect(res.statusCode).toBe(404);
  expect(db.conversation.findFirst.mock.lastCall?.[0].where.zaloAccount).toMatchObject({
    orgId: 'org', OR: [{ ownerUserId: 'member' }, {
      access: { some: { userId: 'member', permission: { in: ['chat', 'admin'] } } },
    }],
  });
  expect(db.mediaAsset.findMany).not.toHaveBeenCalled();
  expect(getApi).not.toHaveBeenCalled();
  expect(storage).not.toHaveBeenCalled();
});

it('requires nick ownership to change native labels by Friend ID', async () => {
  db.friend.findFirst.mockResolvedValue({ id: 'friend', zaloAccountId: 'nick', orgId: 'org' });
  db.zaloAccount.findFirst.mockResolvedValue({ id: 'nick', ownerUserId: 'other', orgId: 'org' });
  const res = await app.inject({ method: 'POST', url: '/api/v1/friends/friend/zalo-label', payload: { labelId: 1 } });
  expect(res.statusCode).toBe(403);
  expect(getApi).not.toHaveBeenCalled();
});

it('does not export activity for inaccessible or privacy-locked contacts and returns real bounded XLSX for authorized ones', async () => {
  const exportActivity = () => app.inject('/api/v1/timeline/export?customerId=contact&format=base64&from=2026-11-01&to=2026-11-02');
  expect((await exportActivity()).statusCode).toBe(404);
  visible.mockResolvedValue(true);
  redact.mockResolvedValueOnce(new Set(['contact']));
  expect((await exportActivity()).statusCode).toBe(403);
  expect(db.activityLog.findMany).not.toHaveBeenCalled();
  db.activityLog.findMany.mockResolvedValue([{ createdAt: new Date('2026-11-01'), action: 'fixture', actorType: 'system', details: {} }]);
  const res = await exportActivity();
  expect(res.statusCode).toBe(200);
  const artifact = res.json();
  expect(artifact.mimeType).toContain('spreadsheetml');
  expect(Buffer.from(artifact.data, 'base64').subarray(0, 4).toString('hex')).toBe('504b0304');
});

it('rejects account folder membership outside the caller’s visible nicks or tenant before changing data', async () => {
  db.accountFolder.findUnique.mockResolvedValue({ id: 'folder', orgId: 'org', userId: 'member' });
  const create = await app.inject({ method: 'POST', url: '/api/v1/account-folders', payload: { name: 'Folder', accountIds: ['other-nick'] } });
  expect(create.statusCode).toBe(403);
  expect(db.accountFolder.create).not.toHaveBeenCalled();
  const replace = await app.inject({ method: 'PUT', url: '/api/v1/account-folders/folder/members', payload: { accountIds: ['other-nick'] } });
  expect(replace.statusCode).toBe(403);
  db.savedFilterPreset.findUnique.mockResolvedValue({ id: 'preset', orgId: 'other-org', userId: 'member' });
  expect((await app.inject({ method: 'POST', url: '/api/v1/filter-presets/preset/use' })).statusCode).toBe(404);
  expect(db.savedFilterPreset.update).not.toHaveBeenCalled();
});

it('denies note-by-ID deletion outside contact scope even when the caller authored it', async () => {
  db.note.findFirst.mockResolvedValue({ id: 'note', contactId: 'contact', authorUserId: 'member' });
  const remove = () => app.inject({ method: 'DELETE', url: '/api/v1/notes/note' });
  expect((await remove()).statusCode).toBe(404);
  expect(db.note.delete).not.toHaveBeenCalled();
  visible.mockResolvedValue(true);
  expect((await remove()).statusCode).toBe(200);
});

it('keeps engagement scoped by contact and organization and fills the requested days', async () => {
  const fetch = () => app.inject('/api/v1/contacts/contact/engagement-timeline?days=7');
  expect((await fetch()).statusCode).toBe(404);
  expect(db.contactEngagementDaily.findMany).not.toHaveBeenCalled();
  visible.mockResolvedValue(true);
  db.contactEngagementDaily.findMany.mockResolvedValue([]);
  const result = await fetch();
  expect(result.statusCode).toBe(200);
  expect(result.json().timeline).toHaveLength(7);
  expect(db.contactEngagementDaily.findMany.mock.lastCall?.[0].where).toMatchObject({ orgId: 'org', contactId: 'contact' });
});

it('rejects a save-from-chat batch containing an inaccessible message before reading storage', async () => {
  db.message.findMany.mockResolvedValueOnce([{ id: 'allowed' }]);
  const res = await app.inject({
    method: 'POST', url: '/api/v1/media/save-from-chat-batch',
    payload: { messageIds: ['allowed', 'private', 'private'], visibility: 'private' },
  });
  expect(res.statusCode).toBe(404);
  expect(db.message.findMany.mock.lastCall?.[0].where).toMatchObject({
    id: { in: ['allowed', 'private'] },
    conversation: { orgId: 'org', zaloAccount: { orgId: 'org' } },
  });
  expect(storage).not.toHaveBeenCalled();
});

it('keeps per-item results for authorized entries in the save-from-chat batch', async () => {
  db.message.findMany.mockResolvedValueOnce([{
    id: 'ordinary', contentType: 'text', conversation: { zaloAccount: { id: 'my-nick', privacyMode: 'sub' } },
  }]);
  const res = await app.inject({
    method: 'POST', url: '/api/v1/media/save-from-chat-batch',
    payload: { messageIds: ['ordinary', 'ordinary'], visibility: 'private' },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json().results).toEqual([{ messageId: 'ordinary', status: 'skipped', reason: expect.any(String) }]);
  expect(storage).not.toHaveBeenCalled();
});

it('resolves per-nick Zalo UIDs from Friend records and hides links through inaccessible nicks', async () => {
  visible.mockResolvedValue(true);
  db.zaloAccount.findFirst.mockResolvedValueOnce({ id: 'my-nick' }).mockResolvedValueOnce(null);
  db.conversation.findFirst.mockResolvedValue({ id: 'visible-conversation' });
  const allowed = await app.inject('/api/v1/contacts/by-zalo-uid/same-uid?accountId=my-nick');
  expect(allowed.statusCode).toBe(200);
  expect(allowed.json().contact.lastConversationId).toBe('visible-conversation');
  expect(db.contact.findFirst.mock.lastCall?.[0].where.friends.some).toMatchObject({
    orgId: 'org', zaloAccountId: 'my-nick', zaloUidInNick: 'same-uid',
  });
  expect(db.conversation.findFirst.mock.lastCall?.[0].where.zaloAccountId).toBe('my-nick');

  const denied = await app.inject('/api/v1/contacts/by-zalo-uid/same-uid?accountId=other-nick');
  expect(denied.json()).toEqual({ contact: null });
  expect(db.contact.findFirst).toHaveBeenCalledTimes(1);
});

it('continues past one activity when several records share its timestamp', async () => {
  visible.mockResolvedValue(true);
  const date = new Date('2026-11-01T00:00:00Z');
  db.activityLog.findMany.mockResolvedValue([
    { id: 'b', createdAt: date, action: 'contact_update', details: {} },
    { id: 'a', createdAt: date, action: 'contact_update', details: {} },
  ]);
  const first = await app.inject('/api/v1/customers/contact/activity-log?limit=1');
  expect(first.json()).toMatchObject({ items: [{ id: 'b' }], nextCursor: date.toISOString(), nextCursorId: 'b' });
  await app.inject('/api/v1/customers/contact/activity-log?limit=1&cursor=' + encodeURIComponent(date.toISOString()) + '&cursorId=b');
  expect(db.activityLog.findMany.mock.lastCall?.[0].where.AND).toContainEqual({
    OR: [{ createdAt: { lt: date } }, { createdAt: date, id: { lt: 'b' } }],
  });
});

it('uses only the explicitly requested authorized nick to look up sticker metadata', async () => {
  db.zaloAccount.findFirst
    .mockResolvedValueOnce({ id: 'my-nick' }).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ id: 'my-nick' }).mockResolvedValueOnce({ privacyMode: 'sub', ownerUserId: 'member' });
  const getStickersDetail = vi.fn(async () => [{
    id: 123, cateId: 4, type: 7, stickerUrl: 'https://photo.zdn.vn/sticker.png',
    stickerSpriteUrl: 'https://photo.zdn.vn/sprite.png', totalFrames: 3, duration: 100,
  }]);
  getApi.mockReturnValue({ getStickersDetail });
  expect((await app.inject('/api/v1/zalo-accounts/my-nick/stickers/123')).statusCode).toBe(403);
  expect(getApi).not.toHaveBeenCalled();

  const result = await app.inject('/api/v1/zalo-accounts/my-nick/stickers/123');
  expect(result.statusCode).toBe(200);
  expect(getApi).toHaveBeenCalledWith('my-nick');
  expect(getStickersDetail).toHaveBeenCalledWith([123]);
  expect(result.json()).toMatchObject({ sticker: { stickerId: 123, cateId: 4, totalFrames: 3 } });
  getApi.mockReset();
});
