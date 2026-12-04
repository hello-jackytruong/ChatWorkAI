import { describe, expect, it, vi } from 'vitest';
import { importPhoneHistory, phoneConversationIdentity, phoneMessageContent } from '../src/modules/zalo/zalo-phone-import.js';
import type { PhoneArchiveRow } from '../src/modules/zalo/zalo-phone-backup.js';

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), insert: vi.fn() }));
vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: { message: { findMany: mocks.findMany } } }));
vi.mock('../src/modules/chat/message-handler.js', () => ({ handleIncomingMessage: mocks.insert }));
vi.mock('../src/modules/zalo/zalo-history-repository.js', () => ({ claimHistoryWriter: async () => vi.fn() }));

const row = (values: Partial<PhoneArchiveRow> = {}): PhoneArchiveRow => ({
  senderId: '123456789', cliId: '200', globalId: '9199999999999999000', status: 3, kind: 0,
  timestamp: '1780000000000', ttl: '0', content: 'Nội dung thử', reference: null, network: null, localPath: null,
  encrypted: '', ...values,
});

describe('Zalo phone history import', () => {
  it('retains string IDs, deduplicates across sources and does not make timed messages permanent', async () => {
    mocks.findMany.mockResolvedValue([{
      zaloMsgId: '9199999999999999000', zaloCliMsgId: '200', senderUid: '1999999999999999993',
      senderType: 'contact', contentType: 'text', isDeleted: false,
      conversation: { externalThreadId: '1999999999999999993', threadType: 'user' },
    }]);
    mocks.insert.mockResolvedValueOnce(null).mockResolvedValueOnce({ message: { id: 'inserted' } });
    const getUserInfo = vi.fn().mockResolvedValue({
      changed_profiles: { '1999999999999999993_0': { zaloName: 'Unknown', displayName: 'Khách thử', avatar: 'https://photo.zdn.vn/test' } },
    });
    const outcome = await importPhoneHistory({ orgId: 'org', accountId: 'nick' },
      { getNoisedIds: vi.fn(), getUserInfo }, '1999999999999999991', [{
        key: '123456789.db', rows: [
          row(), row({ globalId: '9199999999999999001', cliId: '201' }),
          row({ globalId: '9199999999999999002', cliId: '202', ttl: '86400000' }),
        ],
      }], 0, async () => {}, async () => {});
    expect(outcome.result).toMatchObject({ messagesFound: 3, messagesImported: 1, messagesDuplicate: 1, messagesUnavailable: 1 });
    expect(getUserInfo).toHaveBeenCalledExactlyOnceWith(['1999999999999999993']);
    expect(mocks.insert).toHaveBeenNthCalledWith(2, expect.objectContaining({
      accountId: 'nick', threadId: '1999999999999999993', senderUid: '1999999999999999993',
      msgId: '9199999999999999001', isBackfill: true,
      senderName: 'Khách thử', recipientName: 'Khách thử', contactZaloAvatarUrl: 'https://photo.zdn.vn/test',
    }));
  });

  it('recognizes both observed and documented file names and keeps missing media as a typed item', () => {
    expect(phoneConversationIdentity('group_123456789.db')).toEqual({ type: 'group', peer: '123456789' });
    expect(phoneConversationIdentity('3_111_222.db')).toEqual({ type: 'user', owner: '111', peer: '222' });
    expect(phoneConversationIdentity('unknown.db')).toBeNull();
    const image = phoneMessageContent(row({ kind: 3, content: 'Chú thích', localPath: '/private/media/example.jpg' }));
    expect(image.kind).toBe('image');
    expect(JSON.parse(image.content)).toEqual({ caption: 'Chú thích', name: 'example.jpg' });
  });
});
