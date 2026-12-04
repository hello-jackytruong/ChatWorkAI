import { describe, expect, it } from 'vitest';
import { historyMediaLabel } from './history-media';

describe('historical media labels', () => {
  it('marks only the explicit expired state by attachment type', () => {
    expect(historyMediaLabel('image', 'expired')).toBe('Ảnh đã hết hạn');
    expect(historyMediaLabel('voice', 'expired')).toBe('Tin nhắn thoại đã hết hạn');
    expect(historyMediaLabel('file', 'retryable')).toBe('Chưa tải được');
    expect(historyMediaLabel('image', 'unavailable')).toBe('Zalo không cung cấp ảnh');
  });
});
