import { describe, expect, it } from 'vitest';
import { extractHistoryMedia, historyMediaFailure } from '../src/modules/zalo/zalo-history-media.js';

describe('historical attachment classification', () => {
  it('retains album order and display metadata separately from capability URLs', () => {
    const media = extractHistoryMedia('image', JSON.stringify({ caption: 'Ảnh chứng từ', images: [
      { href: 'https://photo.zadn.vn/first', name: 'Ảnh 1' },
      { href: 'https://photo.zadn.vn/second', name: 'Ảnh 2' },
    ] }));
    expect(media).toMatchObject({
      display: { caption: 'Ảnh chứng từ', historyMedia: [
        { slot: 0, name: 'Ảnh 1', state: 'pending' }, { slot: 1, name: 'Ảnh 2', state: 'pending' },
      ] },
      sources: [{ slot: 0, url: 'https://photo.zadn.vn/first' }, { slot: 1, url: 'https://photo.zadn.vn/second' }],
    });
    expect(JSON.stringify(media?.display)).not.toContain('zadn.vn');
  });

  it('retains missing media slots and refuses unfamiliar destinations', () => {
    const media = extractHistoryMedia('file', JSON.stringify({ name: 'Đính kèm', href: 'https://example.invalid/file' }));
    expect(media).toMatchObject({ display: { historyMedia: [{ slot: 0, name: 'Đính kèm', state: 'unavailable' }] }, sources: [] });
  });

  it('does not guess expiration from HTTP access, missing or gone errors', () => {
    expect([403, 404, 410, 429, 500].map(historyMediaFailure)).toEqual(Array(5).fill('retryable'));
  });
});
