import { describe, it, expect } from 'vitest';
import { evaluatePolicy, parseConfig } from '../src/modules/chatbot/policy.js';
import { personalZaloEvent, normalizeInbound, channelKey } from '../src/modules/chatbot/channel.js';

describe('channel contract', () => {
  const raw = {
    accountId: 'A',
    threadId: '42',
    msgId: '8',
    senderUid: '42',
    senderName: 'Bạn',
    content: 'Hi',
    contentType: 'text',
    isSelf: false,
    threadType: 'user' as const,
    timestamp: Date.now(),
  };
  it('keeps the CRM and second-channel thread namespaces distinct and feeds the same policy', () => {
    const zalo = personalZaloEvent(raw)!;
    const oa = normalizeInbound(
      {
        kind: 'zalo_oa',
        accountId: 'A',
        threadId: '42',
        remoteId: '8',
        senderId: '42',
        sentAt: raw.timestamp,
        group: false,
        self: false,
        name: 'Bạn',
        mentionIds: [],
        quoteOwner: null,
        content: 'Hi',
      },
      { authenticated: true, backfill: false },
    )!;
    expect(channelKey('org', zalo)).not.toEqual(channelKey('org', oa));
    for (const event of [zalo, oa]) {
      expect(
        evaluatePolicy(parseConfig({}), {
          accountId: event.accountId,
          chatId: event.threadId,
          group: event.group,
          mentioned: false,
          labels: [],
          timezone: 'Asia/Ho_Chi_Minh',
          now: new Date(),
          enabled: true,
          mode: 'draft',
          hold: false,
        }).decision,
      ).toBe('reply');
    }
    expect(normalizeInbound(oa, { authenticated: false, backfill: false })).toBeNull();
    expect(personalZaloEvent({ ...raw, isBackfill: true })).toBeNull();
  });
});
