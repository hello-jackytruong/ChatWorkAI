import { describe, it, expect } from 'vitest';
import { parseConfig } from '../src/modules/chatbot/policy.js';
import { friendPolicy, staffAnswer } from '../src/modules/chatbot/assistance.js';
describe('friend and staff intake policy', () => {
  const config = parseConfig({ acceptFriends: true });
  const ctx = {
    accountId: 'nick',
    chatId: 'uid',
    group: false,
    mentioned: false,
    labels: [],
    now: new Date('2026-01-01T10:00:00Z'),
    timezone: 'UTC',
    enabled: true,
    mode: 'auto' as const,
    hold: false,
  };
  it('only accepts an incoming request for an allowed DM and exposes a proposal in draft mode', () => {
    expect(friendPolicy(config, ctx)).toBe('queued');
    expect(friendPolicy(config, { ...ctx, mode: 'draft' })).toBe('proposed');
    for (const c of [
      { acceptFriends: false },
      { permission: 'full' },
      { audience: 'chon' },
      { startTime: '12:00', endTime: '18:00' },
      { blocked: [{ accountId: 'nick', chatId: 'uid' }] },
    ])
      expect(friendPolicy(parseConfig({ ...config, ...c }), ctx)).toBeNull();
    expect(friendPolicy(config, { ...ctx, hold: true })).toBeNull();
  });
  it('requires an explicit request code and nonempty answer', () => {
    const id = 'ab421de0-56c4-4237-bff4-d7b403684c20';
    expect(staffAnswer('Thông tin thiếu mã')).toBeNull();
    expect(staffAnswer('#CRM-' + id)).toBeNull();
    expect(staffAnswer('#CRM-' + id + ' Học phí 1 triệu.')).toEqual({ id, text: 'Học phí 1 triệu.' });
  });
});
