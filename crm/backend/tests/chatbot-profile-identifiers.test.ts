import { describe, expect, it } from 'vitest';
import { redactCardIdentifiers, parseProfileConfirmation, normalizeProfileSuffix, redactProfileToolArguments } from '../src/modules/chatbot/profile-identifiers.js';

describe('Zalo profile identifiers', () => {
  it('keeps the exact six-character suffix, separators and mention offsets', () => {
    const text = 'CCCD 123 456 001 234, SĐT 0901234567 @Bot';
    const masked = redactCardIdentifiers(text);
    expect(masked).toBe('CCCD ••• ••• 001 234, SĐT 0901234567 @Bot');
    expect(masked.indexOf('@Bot')).toBe(text.indexOf('@Bot'));
    expect(redactCardIdentifiers('123456001234')).toBe('••••••001234');
  });

  it('distinguishes a labeled phone, a labeled CCCD and an ambiguous 84-prefixed number', () => {
    expect(redactCardIdentifiers('SĐT 849012345678')).toBe('SĐT 849012345678');
    expect(redactCardIdentifiers('CCCD 849012345678')).toBe('CCCD ••••••345678');
    expect(redactCardIdentifiers('849012345678')).toBe('??????345678');
    expect(redactCardIdentifiers('CCCD １２３   ４５６ ００１ ２３４')).toBe('CCCD •••   ••• 001 234');
    expect(normalizeProfileSuffix('••• ••• 001 234')).toBe('001234');
    expect(normalizeProfileSuffix('??????001234')).toBe('??????001234');
  });

  it('sanitizes nested text and leaves message IDs alone', () => {
    expect(redactCardIdentifiers({ content: '123456001234', ownerId: '123456001234' }))
      .toEqual({ content: '••••••001234', ownerId: '123456001234' });
  });

  it('preserves CRM UUIDs and business dates in model context', () => {
    const text = 'bb453181-9629-47f4-ab8d-2e6b645abb57 được duyệt ngày 2026-12-04, số 123456001234';
    expect(redactCardIdentifiers(text)).toBe('bb453181-9629-47f4-ab8d-2e6b645abb57 được duyệt ngày 2026-12-04, số ••••••001234');
  });

  it('uses the suffix for the CCCD field and preserves numeric tool parameters', () => {
    expect(redactProfileToolArguments({
      cccdLast6: '123456001234', maxCredit: 123456123456, note: 'CCCD 123456001234',
    })).toEqual({ cccdLast6: '001234', maxCredit: 123456123456, note: 'CCCD ••••••001234' });
  });

  it('accepts only explicit confirmation or cancellation commands', () => {
    expect(parseProfileConfirmation('Xác nhận A1B2C3D4')).toEqual({ approve: true, code: 'a1b2c3d4' });
    expect(parseProfileConfirmation('hủy a1b2c3d4')).toEqual({ approve: false, code: 'a1b2c3d4' });
    expect(parseProfileConfirmation('Tôi chưa xác nhận A1B2C3D4')).toBeNull();
    expect(parseProfileConfirmation(' OK ', '93001')).toEqual({ approve: true, quoteRemoteId: '93001' });
    expect(parseProfileConfirmation('OK')).toBeNull();
    expect(parseProfileConfirmation('OK để em xem lại', '93001')).toBeNull();
  });
});
