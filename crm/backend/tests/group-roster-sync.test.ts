import { expect, it } from 'vitest';
import { memberChange } from '../src/modules/zalo/group-membership-event.js';

const data = { groupId: 'g', updateMembers: [{ id: '2', dName: 'Lan' }], time: '1730000000000' };
it('reads nested SDK member updates and identifies the affected nick', () => {
  expect(memberChange({ type: 'remove_member', threadId: 'g', isSelf: true, data }, '1')).toMatchObject({ groupId: 'g', action: 'leave', members: data.updateMembers });
  expect(memberChange({ type: 'leave', threadId: 'g', data }, '2')?.action).toBe('revoke');
  expect(memberChange({ type: 'join', threadId: 'g', data }, '2')?.action).toBe('rejoin');
});
it('invalidates ambiguous membership changes and ignores join requests', () => {
  expect(memberChange({ type: 'leave', threadId: 'g', data: {} }, '2')?.action).toBe('invalidate');
  expect(memberChange({ type: 'join_request', threadId: 'g', data }, '2')).toBeNull();
});

it('shares metadata reads between incoming messages and history until invalidation', async () => {
  const { groupInfoCache } = await import('../src/modules/zalo/group-info-cache.js');
  let reads = 0;
  const cache = groupInfoCache(async () => ({ name: 'Group ' + ++reads }));
  await Promise.all(Array.from({ length: 10 }, () => cache.read('group')));
  expect(reads).toBe(1);
  cache.invalidate('group');
  expect((await cache.read('group')).name).toBe('Group 2');
});

it('requires new visibility confirmation when access-related settings change', () => {
  expect(memberChange({ type: 'update_setting', threadId: 'g', data }, '1')?.action).toBe('checkAccess');
});
