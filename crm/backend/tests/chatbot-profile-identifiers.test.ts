import { describe, expect, it } from 'vitest';
import { redactCardIdentifiers, redactProfileToolArguments } from '../src/modules/chatbot/profile-identifiers.js';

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
  });

  it('sanitizes nested text and leaves message IDs alone', () => {
    expect(redactCardIdentifiers({ content: '123456001234', ownerId: '123456001234' }))
      .toEqual({ content: '••••••001234', ownerId: '123456001234' });
  });

  it('preserves CRM UUIDs and business dates in model context', () => {
    const text = 'bb453181-9629-47f4-ab8d-2e6b645abb57 được duyệt ngày 2026-12-04, số 123456001234';
    expect(redactCardIdentifiers(text)).toBe('bb453181-9629-47f4-ab8d-2e6b645abb57 được duyệt ngày 2026-12-04, số ••••••001234');
  });

  it('redacts identifiers in card notes and preserves a phone in the contact patch', () => {
    expect(redactProfileToolArguments({
      contact: { phone: '849012345678' }, note: 'CCCD 123456001234',
    })).toEqual({ contact: { phone: '849012345678' }, note: 'CCCD ••••••001234' });
  });
});
