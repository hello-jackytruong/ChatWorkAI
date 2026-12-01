import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { config } from '../src/config/index.js';
import { localDriver } from '../src/shared/storage/local-driver.js';
import { r2Driver } from '../src/shared/storage/r2-driver.js';
import { prisma } from '../src/shared/database/prisma-client.js';
import { getObjectBuffer, keyFromPublicUrl, uploadBuffer } from '../src/shared/storage/minio-client.js';
import { libraryOwner, type MediaOwner } from '../src/shared/storage/media-owner.js';
import { registerAsset } from '../src/modules/media/media-service.js';

// Run against a migrated disposable PostgreSQL database and disposable local/S3 storage.
const integration = it.runIf(process.env.MEDIA_STORAGE_INTEGRATION === '1');
afterEach(() => vi.useRealTimers());

integration('keeps the first month and extension across concurrent uploads, retries and owner boundaries', async () => {
  const orgId = randomUUID();
  const otherOrg = randomUUID();
  await prisma.organization.createMany({ data: [orgId, otherOrg].map(id => ({ id, name: 'Storage test' })) });
  try {
    const owner: MediaOwner = { orgId, kind: 'contacts', id: 'contact-a' };
    const bytes = Buffer.from('storage integration fixture');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-31T23:59:59Z'));
    const parallel = await Promise.all(Array.from({ length: 6 }, () =>
      uploadBuffer(owner, bytes, 'application/pdf', 'document.pdf')));
    const first = parallel[0];
    expect(new Set(parallel.map(o => o.key)).size).toBe(1);
    expect(first.key).toBe(`media/${orgId}/contacts/contact-a/2026/01/${first.contentHash}.pdf`);
    vi.setSystemTime(new Date('2026-02-01T00:00:01Z'));
    const repeat = await uploadBuffer(owner, bytes, 'application/octet-stream', 'renamed.bin');
    expect(repeat).toMatchObject({ key: first.key, url: first.url, deduped: true });
    const others = await Promise.all([
      uploadBuffer({ ...owner, id: 'contact-b' }, bytes, 'application/pdf', 'document.pdf'),
      uploadBuffer({ orgId, kind: 'groups', id: 'group-a' }, bytes, 'application/pdf', 'document.pdf'),
      uploadBuffer({ ...owner, orgId: otherOrg }, bytes, 'application/pdf', 'document.pdf'),
      uploadBuffer(libraryOwner(orgId, null), bytes, 'application/pdf', 'document.pdf'),
    ]);
    expect(new Set([first, ...others].map(o => o.key)).size).toBe(5);
    for (const obj of [first, ...others]) {
      expect(await getObjectBuffer(keyFromPublicUrl(obj.url))).toEqual(bytes);
    }
    await expect(uploadBuffer(owner, Buffer.alloc(0), 'application/pdf')).rejects.toThrow();
    expect(await prisma.mediaStorageKey.count({ where: { orgId } })).toBe(4);

    // Simulate an interrupted write after the key reservation, before object creation.
    const missedOwner = { ...owner, id: 'contact-c' };
    const reservedKey = first.key.replace('contact-a', 'contact-c');
    await prisma.mediaStorageKey.create({ data: {
      orgId, ownerFolder: 'contacts/contact-c', contentHash: first.contentHash, objectKey: reservedKey,
    } });
    expect(await uploadBuffer(missedOwner, bytes, 'application/pdf')).toMatchObject({ key: reservedKey, deduped: false });
    expect(await getObjectBuffer(reservedKey)).toEqual(bytes);
  } finally {
    await prisma.organization.deleteMany({ where: { id: { in: [orgId, otherOrg] } } });
  }
});

integration('creates independent personal library assets and reuses each owner’s asset', async () => {
  const orgId = randomUUID();
  await prisma.organization.create({ data: { id: orgId, name: 'Library test' } });
  try {
    const userIds = [randomUUID(), randomUUID()];
    await prisma.user.createMany({ data: userIds.map(id => ({ orgId, id, fullName: 'Fixture', passwordHash: 'disabled' })) });
    const input = { orgId, kind: 'file' as const, buffer: Buffer.from('document'), mimeType: 'application/pdf', originalFilename: 'note.pdf' };
    const [first, second] = await Promise.all(userIds.map(ownerUserId => registerAsset({ ...input, ownerUserId })));
    expect(first.asset.id).not.toBe(second.asset.id);
    expect(first.blob.minioKey).toContain(`/users/${userIds[0]}/`);
    expect(second.blob.minioKey).toContain(`/users/${userIds[1]}/`);
    expect((await registerAsset({ ...input, ownerUserId: userIds[0] })).asset.id).toBe(first.asset.id);
  } finally {
    await prisma.organization.delete({ where: { id: orgId } });
  }
});

integration('can read pre-folder media and dated legacy objects by their original public URLs', async () => {
  const bytes = Buffer.from(randomUUID());
  const hash = createHash('sha256').update(bytes).digest('hex');
  const driver = config.storageDriver === 'r2' ? r2Driver : localDriver;
  for (const key of [`media/${hash}.pdf`, `2026-01-01/${randomUUID()}.pdf`]) {
    const legacy = await driver.uploadBuffer(bytes, 'application/pdf', key, hash);
    expect(keyFromPublicUrl(legacy.url)).toBe(key);
    expect(await getObjectBuffer(key)).toEqual(bytes);
  }
});
