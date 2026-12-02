import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, page, segment, tool } from './client.ts';
import type { CrmClient } from './client.ts';

const accountPath = (accountId: string) => '/zalo-accounts/' + segment(accountId);
const groupPath = (accountId: string, groupId: string) => accountPath(accountId) + '/groups/' + segment(groupId);
const account = { accountId: id.describe('CRM Zalo account ID') };
const group = { ...account, groupId: id.describe('Zalo group ID') };
const member = id.refine(uid => uid !== '-1').describe('Zalo UID visible to the selected nick');
const members = z.array(member).min(1).max(100);

export function registerGroupTools(server: McpServer, crm: CrmClient) {
  tool(server, 'list_zalo_accounts', 'List available CRM Zalo accounts and their connection status.', {}, async () => {
    const accounts = await crm('/zalo-accounts');
    return { accounts: Array.isArray(accounts) ? accounts.map(({ id, displayName, status, liveStatus }) => ({ id, displayName, status: liveStatus || status })) : [] };
  });
  tool(server, 'list_zalo_friends', 'Find friends of a Zalo account. Use zaloUidInNick for group membership.', {
    ...account, ...page, search: z.string().max(300).optional(),
  }, async ({ accountId, ...query }) => {
    const result = await crm(accountPath(accountId) + '/friends-db', { query: { ...query, kind: 'friend' } });
    if (!Array.isArray(result.friends)) return result;
    const { friends, total, page, limit } = result;
    return { total, page, limit, friends: friends.map(({ id, zaloUidInNick, zaloDisplayName, aliasInNick }: Record<string, unknown>) =>
      ({ id, zaloUidInNick, zaloDisplayName, aliasInNick })) };
  });
  tool(server, 'list_live_zalo_friends', 'List friends from the connected Zalo account for first contact or group membership. Returns Zalo UIDs, not CRM Friend IDs.', {
    ...account, ...page, search: z.string().trim().max(300).optional(),
  }, async ({ accountId, page, limit, search }) => {
    const result = await crm(accountPath(accountId) + '/friends');
    const profiles = z.array(z.object({
      userId: z.string(),
      displayName: z.string().nullish(),
      zaloName: z.string().nullish(),
    })).parse(result.data);
    const query = search?.toLocaleLowerCase('vi') ?? '';
    const friends = profiles
      .map(({ userId, displayName, zaloName }) => ({ zaloUid: userId, displayName: displayName || zaloName || '' }))
      .filter(profile => profile.displayName.toLocaleLowerCase('vi').includes(query) || profile.zaloUid.includes(query));
    return { friends: friends.slice((page - 1) * limit, page * limit), total: friends.length, page, limit };
  });
  tool(server, 'lookup_zalo_user_by_phone', 'Look up one phone number with the selected nick. Use the returned UID with that same nick to open a chat.', {
    ...account, phone: z.string().trim().regex(/^\+?[\d .()-]{9,24}$/)
      .refine(value => /^\d{9,15}$/.test(value.replace(/\D/g, '')), 'Enter a valid phone number'),
  }, ({ accountId, phone }) => crm(accountPath(accountId) + '/friends/lookup-by-phone', {
    method: 'POST', body: { phone },
  }));
  if (crm.preflight) {
    tool(server, 'list_groups', 'List Zalo groups for a CRM Zalo account, with optional name filtering and pagination.', {
      ...account, search: z.string().trim().max(160).optional(),
      page: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(100).optional(),
    }, ({ accountId, ...query }) => crm(accountPath(accountId) + '/groups', { query }));
  } else {
    tool(server, 'list_groups', 'List Zalo groups for a CRM Zalo account.', account,
      ({ accountId }) => crm(accountPath(accountId) + '/groups'));
  }
  tool(server, 'get_group_details', 'Read Zalo group information and settings for the selected nick.', group,
    ({ accountId, groupId }) => crm(groupPath(accountId, groupId)));
  tool(server, 'list_group_members', 'List Zalo member UIDs and display names.', group,
    ({ accountId, groupId }) => crm(groupPath(accountId, groupId) + '/members'));
  tool(server, 'create_group', 'Create a Zalo group. Inspect groupId and errorMembers before retrying.', {
    ...account, name: z.string().trim().min(1).max(150), memberIds: members,
  }, ({ accountId, name, memberIds }) => crm(accountPath(accountId) + '/groups', {
    method: 'POST', body: { name, memberIds: [...new Set(memberIds)] },
  }), false);
  tool(server, 'add_group_members', 'Add members to a Zalo group using their Zalo UIDs.', { ...group, userIds: members },
    ({ accountId, groupId, userIds }) => crm(groupPath(accountId, groupId) + '/members', {
      method: 'POST', body: { userIds: [...new Set(userIds)] },
    }), false);
  tool(server, 'add_group_deputy', 'Grant deputy role to a Zalo group member.', { ...group, userId: member },
    ({ accountId, groupId, userId }) => crm(groupPath(accountId, groupId) + '/deputies', {
      method: 'POST', body: { userId },
    }), false);
  tool(server, 'rename_group', 'Change the name of a Zalo group.', {
    ...group, name: z.string().trim().min(1).max(150),
  }, ({ accountId, groupId, name }) => crm(groupPath(accountId, groupId) + '/name', {
    method: 'PATCH', body: { name },
  }), false);
  tool(server, 'remove_group_members', 'Remove specific members of a Zalo group by UID.', { ...group, userIds: members },
    ({ accountId, groupId, userIds }) => crm(groupPath(accountId, groupId) + '/members', {
      method: 'DELETE', body: { userIds: [...new Set(userIds)] },
    }), false, true);
  tool(server, 'remove_group_deputy', 'Revoke the deputy role from a Zalo group member.', { ...group, userId: member },
    ({ accountId, groupId, userId }) => crm(groupPath(accountId, groupId) + '/deputies/' + segment(userId), {
      method: 'DELETE',
    }), false, true);
  tool(server, 'transfer_group_ownership', 'Transfer Zalo group ownership to a member. This changes who controls the group.', {
    ...group, newOwnerId: member,
  }, ({ accountId, groupId, newOwnerId }) => crm(groupPath(accountId, groupId) + '/transfer', {
    method: 'POST', body: { newOwnerId },
  }), false, true);
  tool(server, 'open_group_conversation', 'Get or create the CRM conversation ID for an existing Zalo group.', group,
    ({ accountId, groupId }) => crm(groupPath(accountId, groupId) + '/ensure-conversation', {
      method: 'POST', body: {},
    }), false);
  for (const [name, path, description] of [
    ['get_group_invite_link', '/link', 'Read the invite link for a Zalo group.'],
    ['list_pending_group_members', '/pending', 'List requests awaiting approval in a Zalo group.'],
    ['list_blocked_group_members', '/blocked', 'List blocked users of a Zalo group.'],
  ] as const) {
    tool(server, name, description, group, ({ accountId, groupId }) => crm(groupPath(accountId, groupId) + path));
  }
  tool(server, 'set_group_invite_link_enabled', 'Enable or disable the invite link for a Zalo group.', {
    ...group, enabled: z.boolean(),
  }, ({ accountId, groupId, enabled }) => crm(groupPath(accountId, groupId) + '/link/' + (enabled ? 'enable' : 'disable'), {
    method: 'POST',
  }), false, true);
  tool(server, 'review_pending_group_members', 'Approve or reject pending join requests. Zalo returns a result per requested UID.', {
    ...group, userIds: members, decision: z.enum(['approve', 'reject']),
  }, ({ accountId, groupId, userIds, decision }) => crm(groupPath(accountId, groupId) + '/pending/review', {
    method: 'POST', body: { userIds: [...new Set(userIds)], approve: decision === 'approve' },
  }), false, true);
  tool(server, 'block_group_member', 'Block a member of a Zalo group.', { ...group, userId: member },
    ({ accountId, groupId, userId }) => crm(groupPath(accountId, groupId) + '/block', {
      method: 'POST', body: { userId },
    }), false, true);
  tool(server, 'unblock_group_member', 'Unblock a member of a Zalo group.', { ...group, userId: member },
    ({ accountId, groupId, userId }) => crm(groupPath(accountId, groupId) + '/block/' + segment(userId), { method: 'DELETE' }), false);
  tool(server, 'update_group_settings', 'Replace the supported Zalo group settings. Fetch get_group_details first and include the current values for settings you intend to keep.', {
    ...group,
    settings: z.strictObject({
      blockName: z.boolean(), signAdminMsg: z.boolean(), setTopicOnly: z.boolean(), enableMsgHistory: z.boolean(),
      joinAppr: z.boolean(), lockCreatePost: z.boolean(), lockCreatePoll: z.boolean(), lockSendMsg: z.boolean(),
      lockViewMember: z.boolean(),
    }),
  }, ({ accountId, groupId, settings }) => crm(groupPath(accountId, groupId) + '/settings', {
    method: 'PATCH', body: settings,
  }), false, true);
  const pollPath = (accountId: string, groupId: string, pollId?: number) =>
    groupPath(accountId, groupId) + '/polls' + (pollId === undefined ? '' : '/' + pollId);
  const poll = { ...group, pollId: z.number().int().positive() };
  tool(server, 'list_group_polls', 'List poll IDs on a Zalo group board. Continue while hasMore is true.', {
    ...group, page: page.page, limit: z.number().int().min(1).max(20).default(20),
  }, ({ accountId, groupId, ...query }) => crm(pollPath(accountId, groupId), { query }));
  tool(server, 'create_group_poll', 'Create a poll in a Zalo group.', {
    ...group, question: z.string().trim().min(1).max(500),
    options: z.array(z.string().trim().min(1).max(200)).min(2).max(20),
    multi: z.boolean().optional(), anonymous: z.boolean().optional(), expireMs: z.number().int().positive().optional(),
  }, ({ accountId, groupId, ...body }) => crm(pollPath(accountId, groupId), { method: 'POST', body }), false);
  tool(server, 'get_group_poll', 'Read a poll and its option IDs.', poll,
    ({ accountId, groupId, pollId }) => crm(pollPath(accountId, groupId, pollId)));
  tool(server, 'vote_group_poll', 'Vote on a Zalo group poll using the option IDs from get_group_poll.', {
    ...poll, optionIds: z.array(z.number().int().nonnegative()).min(1).max(20),
  }, ({ accountId, groupId, pollId, optionIds }) => crm(pollPath(accountId, groupId, pollId) + '/vote', {
    method: 'POST', body: { optionIds: [...new Set(optionIds)] },
  }), false);
  tool(server, 'lock_group_poll', 'Lock a group poll so no further votes can be cast.', poll,
    ({ accountId, groupId, pollId }) => crm(pollPath(accountId, groupId, pollId) + '/lock', { method: 'POST' }), false, true);

}
