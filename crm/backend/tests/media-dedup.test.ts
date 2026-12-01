/**
 * media-dedup.test.ts — Phase Media Library 2026-06-11.
 *
 * Kiểm 2 thứ KHÔNG cần DB thật:
 *  1. compressImage (sharp thật): nén ảnh lớn về webp, fallback bản gốc khi ảnh hỏng.
 *  2. Dedup key: cùng bytes → cùng sha256 → cùng minio key (1 object). Khác bytes → khác.
 *
 * (Test privacy save-from-chat cần DB/mock prisma → để integration test riêng;
 *  ở đây test thuần logic dedup + nén để chạy nhanh ở mọi máy/CI.)
 */
import { describe, it, expect } from 'vitest';
import { config } from '../src/config/index.js';
import { keyFromPublicUrl } from '../src/shared/storage/minio-client.js';
import { conversationOwner, libraryOwner, newMediaKey } from '../src/shared/storage/media-owner.js';
import sharp from 'sharp';
import { compressImage, resolveSavedVisibility } from '../src/modules/media/media-service.js';

describe('media owner folders', () => {
  const dm = { id: 'conv', orgId: 'org', contactId: 'contact', threadType: 'user', externalThreadId: 'thread' };
  const hash = 'b'.repeat(64);
  const key = (owner: Parameters<typeof newMediaKey>[0]) =>
    newMediaKey(owner, hash, 'image/webp', 'original.png', new Date('2026-02-01T00:00:00Z'));

  it('routes both chat directions to the contact, groups to the group, and unlinked chats to the conversation', () => {
    expect(key(conversationOwner(dm))).toBe(`media/org/contacts/contact/2026/02/${hash}.webp`);
    expect(key(conversationOwner({ ...dm, threadType: 'group' }))).toContain('/groups/thread/');
    expect(key(conversationOwner({ ...dm, contactId: null }))).toContain('/conversations/conv/');
  });

  it('reads new and legacy URLs even when a nested folder matches the bucket name', () => {
    const nested = `media/${config.s3Bucket}/contacts/contact/2026/02/${hash}.pdf`;
    expect(keyFromPublicUrl(`${config.s3PublicUrl}/${nested}?download=1`)).toBe(nested);
    const flat = `media/${hash}.pdf`;
    expect(keyFromPublicUrl(`${config.localPublicUrl}/${flat}`)).toBe(flat);
    expect(keyFromPublicUrl(`${config.s3PublicUrl}/${config.s3Bucket}/${flat}`)).toBe(flat);
    expect(keyFromPublicUrl(`https://legacy.example/${config.s3Bucket}/2026-01-01/file.pdf`)).toBe('2026-01-01/file.pdf');
  });

  it('separates personal and organization assets', () => {
    expect(key(libraryOwner('org', 'user'))).toContain('/users/user/');
    expect(key(libraryOwner('org', null))).toContain('/org/shared/');
  });

  it('rejects invalid path segments and omits unsafe filename suffixes', () => {
    expect(() => key(libraryOwner('a/b', null))).toThrow();
    expect(() => key(libraryOwner('org', '..'))).toThrow();
    expect(newMediaKey(libraryOwner('org', null), hash, 'application/octet-stream', 'f.a?b')).toMatch(new RegExp(hash + '$'));
  });
});

describe('compressImage — nén + fallback (sharp)', () => {
  it('nén ảnh PNG lớn → ra webp, cạnh dài ≤ 2000', async () => {
    // tạo ảnh 3000x100 đặc (vượt MAX_EDGE 2000)
    const big = await sharp({
      create: { width: 3000, height: 100, channels: 3, background: { r: 200, g: 60, b: 10 } },
    }).png().toBuffer();

    const out = await compressImage(big, 'image/png');
    expect(out.compressed).toBe(true);
    expect(out.mimeType).toBe('image/webp');
    expect(out.width).toBeLessThanOrEqual(2000);
    // bytes thật lưu phải nhỏ hơn ảnh gốc to (nén có tác dụng)
    expect(out.buffer.length).toBeLessThan(big.length);
  });

  it('ảnh hỏng/không decode được → fallback bản gốc, không ném lỗi (D10)', async () => {
    const garbage = Buffer.from('đây không phải ảnh thật, sharp sẽ fail');
    const out = await compressImage(garbage, 'image/jpeg');
    // D10(2): không mất dữ liệu — trả nguyên bản, compressed=false.
    expect(out.compressed).toBe(false);
    expect(out.buffer).toBe(garbage);
    expect(out.mimeType).toBe('image/jpeg');
  });

  it('GIF (ảnh động) KHÔNG nén qua sharp — giữ nguyên animation', async () => {
    const fakeGif = Buffer.from('GIF89a fake animated data');
    const out = await compressImage(fakeGif, 'image/gif');
    expect(out.compressed).toBe(false);
    expect(out.mimeType).toBe('image/gif');
    expect(out.buffer).toBe(fakeGif);
  });
});

describe('resolveSavedVisibility — PRIVACY guard "Lưu từ chat" (khu vực đã từng lộ)', () => {
  it('nick Riêng tư + viewer KHÔNG phải chủ → CHẶN (không lưu PII khách của người khác)', () => {
    const r = resolveSavedVisibility({
      nickPrivacyMode: 'main',
      nickOwnerUserId: 'OWNER',
      viewerUserId: 'SALE_KHAC',
      requested: 'public',
    });
    expect(r.blocked).toBe(true);
  });

  it('nick Riêng tư + viewer LÀ chủ nick → cho lưu nhưng ÉP private (dù xin public)', () => {
    const r = resolveSavedVisibility({
      nickPrivacyMode: 'main',
      nickOwnerUserId: 'OWNER',
      viewerUserId: 'OWNER',
      requested: 'public', // xin public nhưng phải bị ép private
    });
    expect(r.blocked).toBe(false);
    expect(r.visibility).toBe('private');
    expect(r.forcedPrivate).toBe(true);
  });

  it('nick Thường (sub) → theo lựa chọn sale (public nếu xin public)', () => {
    const r = resolveSavedVisibility({
      nickPrivacyMode: 'sub',
      nickOwnerUserId: 'OWNER',
      viewerUserId: 'SALE_KHAC',
      requested: 'public',
    });
    expect(r.blocked).toBe(false);
    expect(r.visibility).toBe('public');
  });

  it('mặc định fail-closed: không xin gì → private', () => {
    const r = resolveSavedVisibility({
      nickPrivacyMode: 'sub',
      nickOwnerUserId: 'OWNER',
      viewerUserId: 'SALE',
    });
    expect(r.visibility).toBe('private');
  });
});
