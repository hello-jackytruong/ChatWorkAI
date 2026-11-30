import { describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  createGroup: vi.fn().mockResolvedValue({ groupId: 'g1' }),
  createPoll: vi.fn().mockResolvedValue({ poll_id: 51 }),
  reviewPendingMemberRequest: vi.fn().mockResolvedValue({ '123': 0 }),
  votePoll: vi.fn().mockResolvedValue({}),
  sendCard: vi.fn().mockResolvedValue({}),
}));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({
  zaloPool: { getInstance: () => ({ api, status: 'connected' }) },
}));
vi.mock('../src/modules/zalo/zalo-rate-limiter.js', () => ({
  zaloRateLimiter: { checkLimits: async () => ({ allowed: true }), recordSend: vi.fn() },
}));
vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: {} }));
vi.mock('../src/shared/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { zaloOps } from '../src/shared/zalo-operations.js';

describe('Zalo SDK payloads', () => {
  it('maps REST memberIds to the SDK members option', async () => {
    await expect(zaloOps.createGroup('account', { name: 'Team', memberIds: ['u1', 'u2'] }))
      .resolves.toEqual({ groupId: 'g1' });
    expect(api.createGroup).toHaveBeenCalledWith({ name: 'Team', members: ['u1', 'u2'] });
  });

  it('sends a card with the SDK userId option', async () => {
    await zaloOps.sendCard('account', 'thread', 1, 'u1');
    expect(api.sendCard).toHaveBeenCalledWith({ userId: 'u1' }, 'thread', 1);
  });
  it('maps poll flags and votes to the SDK contract', async () => {
    await zaloOps.createPoll('account', { question: 'Q?', options: ['A', 'B'], multi: true, anonymous: true }, 'group');
    expect(api.createPoll).toHaveBeenCalledWith({
      question: 'Q?', options: ['A', 'B'], allowMultiChoices: true, isAnonymous: true, expiredTime: 0,
    }, 'group');
    await zaloOps.votePoll('account', '51', [12, 13], 'group');
    expect(api.votePoll).toHaveBeenCalledWith(51, [12, 13]);
  });

  it('passes the group and approval decision to the SDK', async () => {
    await expect(zaloOps.reviewPendingGroupMembers('account', 'group', ['123'], false)).resolves.toEqual({ '123': 0 });
    expect(api.reviewPendingMemberRequest).toHaveBeenCalledWith({ members: ['123'], isApprove: false }, 'group');
  });

});
