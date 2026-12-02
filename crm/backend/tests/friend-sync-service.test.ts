/**
 * friend-sync-service.test.ts — Unit tests cho syncFriendsForAccount.
 * Coverage: cooldown gate, SDK fetch error, contact create, diff-then-emit,
 * empty patch skip, identity update emit.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockZaloOps } from './test-helpers.js';

const zaloOpsMock = mockZaloOps();

const prismaMock = {
  $executeRaw: vi.fn().mockResolvedValue(0),
  contact: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
  },
  friend: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
  },
};

const applyFriendTransitionMock = vi.fn().mockResolvedValue(undefined);
const logActivityMock = vi.fn().mockResolvedValue(undefined);
const emitNickEventMock = vi.fn().mockResolvedValue(undefined);

vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: prismaMock }));
vi.mock('../src/shared/zalo-operations.js', () => ({ zaloOps: zaloOpsMock }));
vi.mock('../src/shared/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/modules/zalo/friend-event-handler.js', () => ({
  applyFriendTransition: applyFriendTransitionMock,
}));
vi.mock('../src/modules/activity/activity-logger.js', () => ({
  logActivity: logActivityMock,
}));
vi.mock('../src/shared/realtime/emit-scoped.js', () => ({ emitNickEvent: emitNickEventMock }));

vi.mock('../src/modules/zalo/zalo-labels-routes.js', () => ({
  syncLabelsIfStale: vi.fn().mockResolvedValue(null),
}));

const { logger } = await import('../src/shared/utils/logger.js');
const { syncAccountFully, syncFriendsForAccount } = await import('../src/modules/zalo/friend-sync-service.js');

function mockIO() {
  const toMock = { emit: vi.fn() };
  return {
    to: vi.fn(() => toMock),
    emit: vi.fn(),
    _toMock: toMock,
  } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.contact.findFirst.mockReset();
  prismaMock.contact.create.mockReset();
  prismaMock.friend.findFirst.mockReset().mockResolvedValue(null);
  prismaMock.contact.findUnique.mockReset().mockImplementation(async ({ where }) => ({
    id: where.id, orgId: 'org-1', fullName: 'Existing contact',
  }));
  prismaMock.friend.findMany.mockReset();
  prismaMock.friend.update.mockReset();
  applyFriendTransitionMock.mockReset().mockResolvedValue(undefined);
  zaloOpsMock.getAllFriends.mockReset().mockResolvedValue([]);
  zaloOpsMock.getSentFriendRequests.mockReset().mockResolvedValue([]);
});

describe('syncFriendsForAccount — cooldown gate', () => {
  it('returns skipped=cooldown when manual trigger spammed within 5s', async () => {
    prismaMock.friend.findMany.mockResolvedValue([]);
    // First call → succeed
    const r1 = await syncFriendsForAccount('za-spam', 'org-1', { trigger: 'manual' });
    expect(r1.skipped).toBeNull();
    // Second call immediately → cooldown
    const r2 = await syncFriendsForAccount('za-spam', 'org-1', { trigger: 'manual' });
    expect(r2.skipped).toBe('cooldown');
  });

  it('cron trigger bypasses cooldown', async () => {
    prismaMock.friend.findMany.mockResolvedValue([]);
    await syncFriendsForAccount('za-cron', 'org-1', { trigger: 'manual' });
    const r2 = await syncFriendsForAccount('za-cron', 'org-1', { trigger: 'cron' });
    expect(r2.skipped).toBeNull();
  });

  it('connect trigger bypasses cooldown', async () => {
    prismaMock.friend.findMany.mockResolvedValue([]);
    await syncFriendsForAccount('za-conn', 'org-1', { trigger: 'manual' });
    const r2 = await syncFriendsForAccount('za-conn', 'org-1', { trigger: 'connect' });
    expect(r2.skipped).toBeNull();
  });
});

describe('syncFriendsForAccount — SDK fetch errors', () => {
  it('logs activity error when getAllFriends throws', async () => {
    zaloOpsMock.getAllFriends.mockRejectedValue(new Error('rate_limited'));
    const r = await syncFriendsForAccount('za-err', 'org-1', { trigger: 'cron' });
    expect(r).toMatchObject({ liveCount: 0, errors: 1 });
    expect(logActivityMock).toHaveBeenCalledWith(expect.objectContaining({
      systemSource: 'friend_sync_error',
      details: expect.objectContaining({ operation: 'getAllFriends', error: 'rate_limited' }),
    }));
    expect(zaloOpsMock.getSentFriendRequests).not.toHaveBeenCalled();
    expect(prismaMock.friend.findMany).not.toHaveBeenCalled();
  });

  it('syncs accepted friends and reports a failed sent-request lookup in the full summary', async () => {
    zaloOpsMock.getAllFriends.mockResolvedValue([{ userId: 'uid-a', zaloName: 'Accepted' }]);
    zaloOpsMock.getSentFriendRequests.mockRejectedValue(new Error('code 112'));
    prismaMock.friend.findMany.mockResolvedValue([]);
    prismaMock.contact.create.mockResolvedValue({ id: 'c-a', orgId: 'org-1' });
    prismaMock.friend.update.mockResolvedValue({
      id: 'f-a', contactId: 'c-a', zaloAccountId: 'za-partial', zaloUidInNick: 'uid-a',
    });

    const r = await syncAccountFully('za-partial', 'org-1', { trigger: 'connect', io: mockIO() });

    expect(r.friends).toMatchObject({ liveCount: 1, upsertedFriends: 1, emittedCount: 1, errors: 1 });
    expect(applyFriendTransitionMock).toHaveBeenCalledTimes(1);
    expect(applyFriendTransitionMock).toHaveBeenCalledWith(expect.objectContaining({
      zaloUidInNick: 'uid-a', newFriendshipStatus: 'accepted',
    }));
    expect(logActivityMock).toHaveBeenCalledWith(expect.objectContaining({
      details: expect.objectContaining({ operation: 'getSentFriendRequests', error: 'code 112' }),
    }));
    expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/friend-sync-full:za-partial.*errors=1\b/));
  });
});

describe('syncFriendsForAccount — diff-then-emit', () => {
  it('emits friend:updated only when identity field changed', async () => {
    zaloOpsMock.getAllFriends.mockResolvedValue([
      { userId: 'uid-1', zaloName: 'Anh Tuấn MỚI', avatar: 'http://a.png', globalId: 'g1', username: 'tuan' },
    ]);
    prismaMock.friend.findMany.mockResolvedValue([
      {
        id: 'f1',
        contactId: 'c1',
        zaloUidInNick: 'uid-1',
        zaloDisplayName: 'Anh Tuấn',   // CŨ
        zaloAvatarUrl: 'http://a.png',  // không đổi
        zaloGlobalId: 'g1',
        zaloUsername: 'tuan',
      },
    ]);
    prismaMock.contact.findFirst.mockResolvedValue({ id: 'c1' });
    prismaMock.friend.update.mockResolvedValue({
      id: 'f1', contactId: 'c1', zaloAccountId: 'za-d',
    });
    const io = mockIO();
    const r = await syncFriendsForAccount('za-d', 'org-1', { trigger: 'cron', io });
    expect(r.emittedCount).toBe(1);
    expect(io.to).not.toHaveBeenCalledWith('org:org-1');
    expect(emitNickEventMock).toHaveBeenCalledWith(io, { orgId: 'org-1', accountId: 'za-d' },
      'friend:updated',
      expect.objectContaining({
        friendId: 'f1',
        patch: { zaloDisplayName: 'Anh Tuấn MỚI' },  // chỉ field đổi
      }),
    );
  });

  it('SKIP emit when no field changed (typical cron run)', async () => {
    zaloOpsMock.getAllFriends.mockResolvedValue([
      { userId: 'uid-1', zaloName: 'Anh Tuấn', avatar: 'http://a.png', globalId: 'g1', username: 'tuan' },
    ]);
    prismaMock.friend.findMany.mockResolvedValue([
      {
        id: 'f1',
        contactId: 'c1',
        zaloUidInNick: 'uid-1',
        zaloDisplayName: 'Anh Tuấn',
        zaloAvatarUrl: 'http://a.png',
        zaloGlobalId: 'g1',
        zaloUsername: 'tuan',
      },
    ]);
    prismaMock.contact.findFirst.mockResolvedValue({ id: 'c1' });
    const io = mockIO();
    const r = await syncFriendsForAccount('za-noop', 'org-1', { trigger: 'cron', io });
    expect(r.emittedCount).toBe(0);
    expect(prismaMock.friend.update).not.toHaveBeenCalled();
    expect(io._toMock.emit).not.toHaveBeenCalled();
  });
});

describe('syncFriendsForAccount — contact resolution', () => {
  it('reuses the contact linked to the friend UID in this account', async () => {
    zaloOpsMock.getAllFriends.mockResolvedValue([
      { userId: 'uid-2', zaloName: 'KH Cũ', avatar: '', globalId: '', username: '' },
    ]);
    prismaMock.friend.findMany.mockResolvedValue([]); // no existing friend
    prismaMock.friend.findFirst.mockResolvedValue({ contact: { id: 'c-existing' } });
    prismaMock.friend.update.mockResolvedValue({
      id: 'f-new', contactId: 'c-existing', zaloAccountId: 'za-x',
    });
    const r = await syncFriendsForAccount('za-x', 'org-1', { trigger: 'cron' });
    expect(prismaMock.contact.create).not.toHaveBeenCalled();
    expect(r.createdContacts).toBe(0);
    expect(applyFriendTransitionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        contactId: 'c-existing',
        newFriendshipStatus: 'accepted',
      }),
    );
  });

  it('creates stub Contact when zaloUid not found', async () => {
    zaloOpsMock.getAllFriends.mockResolvedValue([
      { userId: 'uid-3', zaloName: 'KH Mới Tạo', avatar: 'avatar.png', globalId: '', username: '' },
    ]);
    prismaMock.friend.findMany.mockResolvedValue([]);
    prismaMock.contact.findFirst.mockResolvedValue(null);
    prismaMock.contact.create.mockResolvedValue({ id: 'c-new' });
    prismaMock.friend.update.mockResolvedValue({
      id: 'f-new', contactId: 'c-new', zaloAccountId: 'za-y',
    });
    const r = await syncFriendsForAccount('za-y', 'org-1', { trigger: 'cron' });
    expect(r.createdContacts).toBe(1);
    expect(prismaMock.contact.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orgId: 'org-1',
        fullName: 'KH Mới Tạo',
        avatarUrl: 'avatar.png',
        hasZalo: true,
      }),
      select: { id: true, orgId: true },
    });
  });
});

describe('syncFriendsForAccount — pending sent requests', () => {
  it('processes sent requests with pending_sent status', async () => {
    zaloOpsMock.getAllFriends.mockResolvedValue([]);
    zaloOpsMock.getSentFriendRequests.mockResolvedValue([
      { uid: 'uid-p', zaloName: 'KH Pending', avatar: '', globalId: '', username: '' },
    ]);
    prismaMock.friend.findMany.mockResolvedValue([]);
    prismaMock.friend.findFirst.mockResolvedValue({ contact: { id: 'c-p' } });
    prismaMock.friend.update.mockResolvedValue({
      id: 'f-p', contactId: 'c-p', zaloAccountId: 'za-p',
    });
    await syncFriendsForAccount('za-p', 'org-1', { trigger: 'cron' });
    expect(applyFriendTransitionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        newFriendshipStatus: 'pending_sent',
      }),
    );
  });
});
