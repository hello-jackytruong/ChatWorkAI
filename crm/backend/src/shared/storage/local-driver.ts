/**
 * local-driver.ts — lưu file lên ổ đĩa VPS (config.uploadDir).
 *
 * File nằm tại {uploadDir}/{key}, dùng cùng key theo chủ sở hữu như R2.
 * Serve công khai qua route tĩnh /files (đăng ký trong app.ts) →
 * publicUrl = {localPublicUrl}/{key}.
 *
 * Dedup giống tầng cũ: key theo sha256 BYTES THẬT; nếu file đã tồn tại thì
 * SKIP ghi và trả URL bản cũ (deduped=true).
 */
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { config } from '../../config/index.js';
import { isSafeObjectKey, type StorageDriver, type UploadResult } from './types.js';

const ROOT = resolve(config.uploadDir);

/** Đường dẫn tuyệt đối an toàn cho key (chống thoát ra ngoài ROOT). */
function pathForKey(key: string): string | null {
  if (!isSafeObjectKey(key)) return null;
  const p = resolve(ROOT, key);
  // resolve() đã chuẩn hóa `..`; chặn cứng nếu kết quả lọt ra ngoài ROOT.
  if (p !== ROOT && !p.startsWith(ROOT + sep)) return null;
  return p;
}

export const localDriver: StorageDriver = {
  publicUrl(key: string): string {
    return `${config.localPublicUrl}/${key}`;
  },

  async uploadBuffer(buffer: Buffer, mimeType: string, key: string, contentHash: string): Promise<UploadResult> {
    if (!buffer || buffer.length === 0) throw new Error('uploadBuffer: empty buffer (refusing 0-byte object)');
    const url = this.publicUrl(key);
    const abs = pathForKey(key);
    if (!abs) throw new Error('Invalid storage key');

    // Dedup: file đã tồn tại (đúng kích thước) → skip ghi, trả bản cũ.
    const exists = await stat(abs).then((s) => s.isFile()).catch(() => false);
    if (exists) {
      return { key, url, size: buffer.length, mimeType, contentHash, deduped: true };
    }

    await mkdir(dirname(abs), { recursive: true });
    // Ghi ra file tạm cùng thư mục rồi rename = atomic, tránh file nửa vời nếu crash.
    const tmp = `${abs}.tmp-${randomUUID()}`;
    try {
      await writeFile(tmp, buffer);
      await rename(tmp, abs);
    } finally {
      await rm(tmp, { force: true });
    }
    return { key, url, size: buffer.length, mimeType, contentHash, deduped: false };
  },

  async getObjectStream(key: string, options?: { throwOnFailure?: boolean }): Promise<NodeJS.ReadableStream | null> {
    const abs = pathForKey(key);
    if (!abs) return null;
    const ok = await stat(abs).then((s) => s.isFile()).catch((error: NodeJS.ErrnoException) => {
      if (options?.throwOnFailure && error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return false;
    });
    if (!ok) return null;
    return createReadStream(abs);
  },

  async getObjectBuffer(key: string): Promise<Buffer | null> {
    const abs = pathForKey(key);
    if (!abs) return null;
    try {
      return await readFile(abs);
    } catch {
      return null;
    }
  },

  async ensureBucket(): Promise<void> {
    await mkdir(join(ROOT, 'media'), { recursive: true });
  },
};
