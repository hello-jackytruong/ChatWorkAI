import { createHash } from 'node:crypto';
import { prisma } from '../database/prisma-client.js';
import { newMediaKey, ownerFolder, type MediaOwner } from './media-owner.js';
import { config } from '../../config/index.js';
import { localDriver } from './local-driver.js';
import { r2Driver } from './r2-driver.js';
import type { StorageDriver } from './types.js';

export type { UploadResult } from './types.js';

const driver: StorageDriver = config.storageDriver === 'r2' ? r2Driver : localDriver;

/** Reserve the key before I/O so concurrent uploads and retries use the same month and suffix. */
export async function uploadBuffer(owner: MediaOwner, buffer: Buffer, mimeType: string, originalName?: string) {
  if (!buffer.length) throw new Error('Cannot upload an empty buffer');
  const contentHash = createHash('sha256').update(buffer).digest('hex');
  const identity = { orgId: owner.orgId, ownerFolder: ownerFolder(owner), contentHash };
  const objectKey = newMediaKey(owner, contentHash, mimeType, originalName);
  const reserved = await prisma.mediaStorageKey.createMany({
    data: { ...identity, objectKey }, skipDuplicates: true,
  });
  const key = reserved.count ? objectKey : (await prisma.mediaStorageKey.findUniqueOrThrow({
    where: { orgId_ownerFolder_contentHash: identity }, select: { objectKey: true },
  })).objectKey;
  return driver.uploadBuffer(buffer, mimeType, key, contentHash);
}

export const getObjectStream: StorageDriver['getObjectStream'] = (key, options) => driver.getObjectStream(key, options);

export const getObjectBuffer: StorageDriver['getObjectBuffer'] = (key) => driver.getObjectBuffer(key);

export const ensureBucket: StorageDriver['ensureBucket'] = () => driver.ensureBucket();

/**
 * Trích object key (vd `media/{hash}.ext`) từ public URL. Trả '' nếu URL không
 * thuộc storage của mình (vd Zalo CDN dlfl.vn → bỏ qua, để caller giữ URL gốc).
 *
 * Nhận diện CẢ 3 format để tương thích ngược khi đổi driver / sau migrate:
 *   1. Path-style (MinIO cũ, hoặc R2 path-style): {host}/{bucket}/{key}
 *   2. Local driver:        {localPublicUrl}/{key}
 *   3. R2 public domain:    {s3PublicUrl}/{key}   (key ngay sau host, không có bucket)
 */
export function keyFromPublicUrl(url: string): string {
  try {
    const parsed = new URL(url);
    for (const base of [config.localPublicUrl, config.s3PublicUrl]) {
      const prefix = base.replace(/\/$/, '') + '/';
      if (!url.startsWith(prefix)) continue;
      const relative = url.slice(prefix.length).split(/[?#]/)[0];
      // Legacy MinIO public URLs contain the bucket before the media or date prefix.
      const bucketPrefix = config.s3Bucket + '/';
      if (relative.startsWith(bucketPrefix) && /^(media\/|\d{4}-\d{2}-\d{2}\/)/.test(relative.slice(bucketPrefix.length))) {
        return decodeURIComponent(relative.slice(bucketPrefix.length));
      }
      return decodeURIComponent(relative);
    }
    // Legacy path-style URLs may still refer to a previous host.
    const marker = '/' + config.s3Bucket + '/';
    const at = parsed.pathname.indexOf(marker);
    return at < 0 ? '' : decodeURIComponent(parsed.pathname.slice(at + marker.length));
  } catch {
    return '';
  }
}
