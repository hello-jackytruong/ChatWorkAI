/**
 * aggregate-emit.test.ts — REGRESSION test cho applyFriendAggregate emit friend:updated.
 *
 * 3 critical cases:
 *  1. First message → Friend created → emit với relationshipKind+hasConversation
 *  2. Existing Friend, zaloDisplayName change → emit chỉ field đổi
 *  3. Existing Friend, chỉ increment totalInbound (không identity change) → SKIP emit
 *
 * Nếu test này fail → backend đã break socket live update contract.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const ioMock = {};
const emitNickEventMock = vi.fn();
const updateFriend = vi.fn();
const prismaMock = { conversation: { findUnique: vi.fn() } };
const tenantTransaction = vi.fn();
const contact = {
  findUnique: vi.fn().mockResolvedValue({ fullName: 'Existing contact', avatarUrl: null }),
  update: vi.fn(),
};

vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: prismaMock, tenantTransaction }));
vi.mock('../src/shared/realtime/emit-scoped.js', () => ({ emitNickEvent: emitNickEventMock }));
vi.mock('../src/modules/contacts/contact-scope.js', () => ({ ensureContactCollaborator: vi.fn() }));
vi.mock('../src/shared/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/modules/zalo/friend-event-handler.js', () => ({
  counterDelta: vi.fn().mockReturnValue({ accepted: 0, pending: 0, chatting: 0 }),
  deriveRelationshipKind: vi.fn().mockReturnValue('friend'),
}));
vi.mock('../src/modules/activity/activity-logger.js', () => ({
  logActivity: vi.fn(),
}));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({
  zaloPool: { getIO: vi.fn(() => ioMock) },
}));

const { applyFriendAggregate } = await import('../src/modules/contacts/contact-aggregate.ts');

const BASE_CONV = {
  contactId: 'c1',
  zaloAccountId: 'za1',
  threadType: 'user',
  orgId: 'org-1',
  externalThreadId: 'uid-kh',
};

const BASE_INPUT = {
  conversationId: 'conv-1',
  message: {
    id: 'msg-1',
    content: 'Hi',
    contentType: 'text',
    sentAt: new Date('2026-05-19T10:00:00Z'),
    senderType: 'contact' as const,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('applyFriendAggregate — emit friend:updated', () => {
  it('emits when first message creates Friend row', async () => {
    prismaMock.conversation.findUnique.mockResolvedValue(BASE_CONV);
    tenantTransaction.mockImplementation(async (cb: any) => {
      const tx = {
        friend: {
          findUnique: vi.fn().mockResolvedValue(null), // no existing
          create: vi.fn().mockResolvedValue({}),
          update: updateFriend,
        },
        contact,
      };
      await cb(tx);
    });

    await applyFriendAggregate({
      ...BASE_INPUT,
      contactZaloDisplayName: 'KH An',
      contactZaloAvatarUrl: 'http://a.png',
    });

    expect(emitNickEventMock).toHaveBeenCalledExactlyOnceWith(
      ioMock,
      { orgId: 'org-1', accountId: 'za1' },
      'friend:updated',
      expect.objectContaining({
        contactId: 'c1',
        zaloAccountId: 'za1',
        patch: expect.objectContaining({
          relationshipKind: 'chatting_stranger',
          hasConversation: true,
        }),
      }),
    );
  });

  it('emits with zaloDisplayName patch when KH đổi tên Zalo', async () => {
    prismaMock.conversation.findUnique.mockResolvedValue(BASE_CONV);
    tenantTransaction.mockImplementation(async (cb: any) => {
      const tx = {
        friend: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'f-existing',
            zaloDisplayName: 'Tên Cũ',
            zaloAvatarUrl: null,
            lastInboundAt: new Date('2026-05-19T08:00:00Z'),
            lastOutboundAt: null,
            hasConversation: true,
            friendshipStatus: 'accepted',
            relationshipKind: 'friend',
            firstMessageAt: new Date('2026-05-19T07:00:00Z'),
          }),
          update: updateFriend,
        },
        contact,
      };
      await cb(tx);
    });

    await applyFriendAggregate({
      ...BASE_INPUT,
      contactZaloDisplayName: 'Tên Mới',  // đổi
      contactZaloAvatarUrl: null,
    });

    expect(emitNickEventMock).toHaveBeenCalledExactlyOnceWith(
      ioMock,
      { orgId: 'org-1', accountId: 'za1' },
      'friend:updated',
      { friendId: 'f-existing', contactId: 'c1', zaloAccountId: 'za1', patch: { zaloDisplayName: 'Tên Mới' } },
    );
  });

  it('SKIPS emit when chỉ counter increment, không identity change', async () => {
    prismaMock.conversation.findUnique.mockResolvedValue(BASE_CONV);
    tenantTransaction.mockImplementation(async (cb: any) => {
      const tx = {
        friend: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'f-existing',
            zaloDisplayName: 'Tên Đúng',
            zaloAvatarUrl: 'http://a.png',
            lastInboundAt: new Date('2026-05-19T08:00:00Z'),
            lastOutboundAt: null,
            hasConversation: true,  // không flip
            friendshipStatus: 'accepted',
            relationshipKind: 'friend',
            firstMessageAt: new Date('2026-05-19T07:00:00Z'),
          }),
          update: updateFriend,
        },
        contact,
      };
      await cb(tx);
    });

    await applyFriendAggregate({
      ...BASE_INPUT,
      contactZaloDisplayName: 'Tên Đúng',  // không đổi
      contactZaloAvatarUrl: 'http://a.png',  // không đổi
    });

    // Counter incremented nhưng identity không drift → KHÔNG emit
    expect(updateFriend).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ totalInbound: { increment: 1 } }),
    }));
    expect(emitNickEventMock).not.toHaveBeenCalled();
  });
});
