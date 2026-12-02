import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CrmAuthorizationDenied, id, page, segment, tool, type CrmClient } from './client.ts';

const nick = { accountId: id };
const zaloUid = z.string().regex(/^\d{1,30}$/).describe('Zalo UID under this specific nick');
const friend = { ...nick, userId: zaloUid };
const group = { ...nick, groupId: id };
const confirm = z.literal(true).describe('Confirm this operation after checking the target and effect.');
const account = (id: string) => '/zalo-accounts/' + segment(id);
const friends = (id: string) => account(id) + '/friends';
const profile = (id: string) => account(id) + '/profile';
const groupPath = (id: string, groupId: string) => account(id) + '/groups/' + segment(groupId);
const scanPath = (id: string) => account(id) + '/group-scans';
const scope = 'crm:admin';
const friendFilters = {
  ...page, kind: z.enum(['all', 'friend', 'stranger', 'ghost']).optional(),
  search: z.string().trim().max(160).optional(), statusId: id.optional(),
  sortBy: z.enum(['recent', 'score-desc', 'score-asc', 'stuck']).optional(),
};
const access = z.enum(['read', 'chat', 'admin']);
const sdkCategories = z.enum(['message', 'reaction', 'chat_action', 'group_admin', 'group_read',
  'friend_action', 'friend_read', 'profile', 'query', 'friend_lookup', 'contact_sync']);
const limit = z.object({
  daily: z.number().int().min(0).max(100_000),
  burst: z.number().int().min(0).max(1000),
  burstWindowMs: z.number().int().min(1000).max(86_400_000).optional(),
});

function pick(value: unknown, fields: string[]) {
  if (!value || typeof value !== 'object') return {};
  const row = value as Record<string, unknown>;
  return Object.fromEntries(fields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
}

export function registerZaloOperationsTools(server: McpServer, crm: CrmClient) {
  tool(server, 'update_zalo_nick_name', 'Change the CRM display name of an existing nick.', {
    ...nick, displayName: z.string().trim().min(1).max(160),
  }, ({ accountId, displayName }) => crm(account(accountId) + '/metadata', { method: 'PATCH', body: { displayName } }), false, false, scope);
  tool(server, 'update_zalo_nick_phone', 'Verify or edit the phone on an existing nick. Set force only after reviewing a mismatch. An empty string clears the phone.', {
    ...nick, phone: z.string().trim().max(24), force: z.boolean().default(false), confirm,
  }, ({ accountId, phone, force }) => crm(account(accountId) + '/phone', { method: 'PUT', body: { phone, force } }), false, true, scope);
  tool(server, 'transfer_zalo_nick_owner', 'Transfer an existing nick to another active user in this organization.', {
    ...nick, newOwnerUserId: id, confirm,
  }, ({ accountId, newOwnerUserId }) => crm(account(accountId) + '/owner', { method: 'PATCH', body: { newOwnerUserId } }), false, true, scope);
  tool(server, 'prepare_zalo_proxy_settings', 'Check whether a proxy is configured and open the authenticated web settings to edit it.', nick,
    ({ accountId }) => crm(account(accountId) + '/proxy-settings'), true, false, scope);
  tool(server, 'clear_zalo_proxy', 'Remove the proxy from an existing nick.', { ...nick, confirm },
    ({ accountId }) => crm(account(accountId) + '/proxy', { method: 'PUT', body: { proxyUrl: null } }), false, true, scope);
  tool(server, 'list_archived_zalo_nicks', 'List previously archived nicks in your account management scope.', {}, async () => {
    const { accounts } = await crm('/zalo-accounts/archived');
    return { accounts: Array.isArray(accounts) ? accounts.map(row =>
      pick(row, ['id', 'displayName', 'archivedAt', 'lastConnectedAt', 'restorable', 'conversationCount', 'friendCount'])) : [] };
  });
  tool(server, 'archive_zalo_nick', 'Archive a nick and stop its connection. Conversation history is retained.', { ...nick, confirm },
    ({ accountId }) => crm(account(accountId), { method: 'DELETE' }), false, true, scope);
  tool(server, 'restore_zalo_nick', 'Restore an archived nick to the account list.', nick,
    ({ accountId }) => crm(account(accountId) + '/restore', { method: 'POST' }), false, false, scope);
  tool(server, 'purge_empty_zalo_nick', 'Permanently remove an empty archived nick. The CRM checks that it has no history.', { ...nick, confirm },
    ({ accountId }) => crm(account(accountId) + '/purge-empty', { method: 'DELETE' }), false, true, scope);
  tool(server, 'reconnect_saved_zalo_nick', 'Start reconnect using an eligible saved session. Check nick health for the result. Re-login is completed in ZaloCRM.', nick,
    ({ accountId }) => crm(account(accountId) + '/reconnect', { method: 'POST' }), false, false, scope);
  tool(server, 'run_zalo_nick_bulk_action', 'Reconnect or disconnect nicks. Inspect each returned status and check health for accepted reconnects.', {
    accountIds: z.array(id).min(1).max(50), action: z.enum(['reconnect', 'disable']), confirm,
  }, ({ accountIds, action }) => crm('/zalo-accounts/bulk-action', { method: 'POST', body: { ids: [...new Set(accountIds)], action } }), false, true, scope);
  const syncPath = (accountId: string) => account(accountId) + '/sync-operations';
  const syncTarget = z.enum(['contacts', 'history']);
  const syncDescription = crm.preflight
    ? 'Queue a contacts import for each selected nick. History import is available in ZaloCRM under Settings > Zalo accounts.'
    : 'Queue a contacts or history import for each selected nick.';
  tool(server, 'sync_zalo_nicks', syncDescription + ' Poll its operation ID for the outcome. Reuse the same idempotency key for the same intent and look up the latest status after a timeout.', {
    accountIds: z.array(id).min(1).max(10), target: crm.preflight ? z.literal('contacts') : syncTarget, confirm,
    idempotencyKey: z.string().regex(/^[\w.:-]{1,128}$/),
  }, async ({ accountIds, target, confirm, idempotencyKey }) => {
    const accounts = [...new Set(accountIds)];
    const preflight = crm.preflight;
    if (preflight) await Promise.all(accounts.map(accountId => preflight(syncPath(accountId), { method: 'POST' })));
    return {
      results: await Promise.all(accounts.map(async accountId => {
        try {
          const { operation, requestStatus } = await crm(syncPath(accountId), { method: 'POST', body: { target, confirm, idempotencyKey } });
          if (!operation?.operationId) return { accountId, requestStatus: 'unconfirmed' };
          return { accountId, requestStatus: requestStatus ?? 'accepted', operation };
        } catch (err) {
          const error = err instanceof Error ? err.message : 'Sync request could not be confirmed.';
          const rejected = err instanceof CrmAuthorizationDenied || /^CRM returned HTTP 4\d\d/.test(error);
          return { accountId, requestStatus: rejected ? 'rejected' : 'unconfirmed', error };
        }
      })),
    };
  }, false, true);
  tool(server, 'get_zalo_sync_operation', 'Read a contacts or history sync operation by ID, or the latest record for this nick. Specify a target to filter the latest record.', {
    ...nick, operationId: id.optional(), target: syncTarget.optional(),
  }, ({ accountId, operationId, target }) => operationId
    ? crm(syncPath(accountId) + '/' + segment(operationId))
    : crm(syncPath(accountId), { query: { target } }));
  tool(server, 'list_zalo_nick_access', 'List access grants for a managed nick.', nick,
    ({ accountId }) => crm(account(accountId) + '/access'), true, false, scope);
  tool(server, 'grant_zalo_nick_access', 'Grant a same-organization user access to this nick.', {
    ...nick, userId: id, permission: access, confirm,
  }, ({ accountId, userId, permission }) => crm(account(accountId) + '/access', { method: 'POST', body: { userId, permission } }), false, true, scope);
  tool(server, 'update_zalo_nick_access', 'Change an existing access grant for this nick.', {
    ...nick, accessId: id, permission: access, confirm,
  }, ({ accountId, accessId, permission }) => crm(account(accountId) + '/access/' + segment(accessId), { method: 'PUT', body: { permission } }), false, true, scope);
  tool(server, 'revoke_zalo_nick_access', 'Remove a specific access grant from this nick.', { ...nick, accessId: id, confirm },
    ({ accountId, accessId }) => crm(account(accountId) + '/access/' + segment(accessId), { method: 'DELETE' }), false, true, scope);
  tool(server, 'update_zalo_default_sdk_limit', 'Set a default SDK rate limit by category for the organization.', {
    category: sdkCategories, limit, confirm,
  }, ({ category, limit }) => crm('/zalo-accounts/sdk-limits/org', { method: 'PUT', body: { limits: { [category]: limit } } }), false, true, scope);
  tool(server, 'update_zalo_nick_sdk_limit', 'Set or clear one category of SDK rate limit overrides for this nick.', {
    ...nick, category: sdkCategories, limit: limit.nullable(), confirm,
  }, ({ accountId, category, limit }) => crm(account(accountId) + '/sdk-limits', { method: 'PUT', body: { limits: { [category]: limit } } }), false, true, scope);
  tool(server, 'reset_zalo_nick_sdk_limits', 'Remove all SDK rate limit overrides for this nick.', { ...nick, confirm },
    ({ accountId }) => crm(account(accountId) + '/sdk-limits', { method: 'DELETE' }), false, true, scope);

  tool(server, 'search_zalo_friends', 'Find friends across eligible nicks or on the selected nick, with CRM filters.', {
    ...friendFilters, accountId: id.optional(),
  }, ({ accountId, ...query }) => crm(accountId ? friends(accountId) + '-db' : '/friends-db/all-nicks', { query }));
  tool(server, 'sync_zalo_friends', 'Refresh the CRM friend list for one nick.', { ...nick, confirm },
    ({ accountId }) => crm(friends(accountId) + '-db/sync', { method: 'POST' }), false);
  for (const [name, suffix, label] of [
    ['list_online_zalo_friends', 'online', 'Read online friends'],
    ['list_zalo_friend_recommendations', 'recommendations', 'Read suggested friends'],
    ['list_sent_zalo_friend_requests', 'requests/sent', 'Read sent friend requests'],
  ] as const) {
    tool(server, name, label + ' from this nick.', nick, ({ accountId }) => crm(friends(accountId) + '/' + suffix));
  }
  tool(server, 'list_zalo_friend_aliases', 'Read the nickname aliases managed by this account.',
    { ...nick, ...page }, ({ accountId, page, limit }) => crm(friends(accountId) + '/aliases', { query: { page, count: limit } }));
  tool(server, 'get_zalo_friend_request_status', 'Check the friend request state before sending or retrying.', friend,
    ({ accountId, userId }) => crm(friends(accountId) + '/requests/' + segment(userId) + '/status'));
  tool(server, 'send_zalo_friend_request', 'Send a friend request from the selected nick. Confirm the recipient and any included note.', {
    ...friend, message: z.string().max(150).optional(), confirm,
  }, ({ accountId, userId, message }) => crm(friends(accountId) + '/requests', { method: 'POST', body: { userId, message } }), false, true);
  for (const [name, method, prefix, suffix, description] of [
    ['accept_zalo_friend_request', 'POST', 'requests/', '/accept', 'Accept an incoming friend request.'],
    ['reject_zalo_friend_request', 'POST', 'requests/', '/reject', 'Reject an incoming friend request.'],
    ['cancel_zalo_friend_request', 'DELETE', 'requests/', '', 'Cancel a pending outgoing friend request.'],
    ['remove_zalo_friend', 'DELETE', '', '', 'Remove a friend from this nick.'],
    ['delete_zalo_friend_alias', 'DELETE', '', '/alias', 'Clear the alias for this friend.'],
    ['block_zalo_friend', 'POST', '', '/block', 'Block this Zalo user.'],
    ['unblock_zalo_friend', 'DELETE', '', '/block', 'Unblock this Zalo user.'],
    ['block_zalo_friend_feed', 'POST', '', '/block-feed', 'Block the feed for this Zalo user.'],
    ['unblock_zalo_friend_feed', 'DELETE', '', '/block-feed', 'Unblock the feed for this Zalo user.'],
  ] as const) {
    tool(server, name, description, { ...friend, confirm }, ({ accountId, userId }) =>
      crm(friends(accountId) + '/' + prefix + segment(userId) + suffix, { method }), false, true);
  }
  tool(server, 'update_zalo_friend_alias', 'Set the alias for this friend under one nick.', {
    ...friend, alias: z.string().trim().min(1).max(100),
  }, ({ accountId, userId, alias }) => crm(friends(accountId) + '/' + segment(userId) + '/alias', { method: 'PUT', body: { alias } }), false);
  tool(server, 'get_zalo_nick_profile', 'Read the selected nick’s profile metadata.', nick, async ({ accountId }) => {
    const result = await crm(profile(accountId));
    return { profile: pick(result.profile, ['uid', 'userId', 'name', 'zaloName', 'displayName', 'avatar', 'gender', 'dob', 'status']) };
  });
  tool(server, 'update_zalo_nick_profile', 'Edit the Zalo profile of an authorized nick.', {
    ...nick, name: z.string().trim().min(1).max(100).optional(), gender: z.union([z.literal(0), z.literal(1)]).optional(),
    dob: z.iso.date().optional(),
  }, ({ accountId, ...body }) => crm(profile(accountId), { method: 'PATCH', body }), false, false, scope);
  tool(server, 'get_zalo_user_presence', 'Read presence exposed by Zalo for a user using this nick.', friend,
    ({ accountId, userId }) => crm(profile(accountId) + '/last-online/' + segment(userId)));
  tool(server, 'list_zalo_profile_avatars', 'List previous avatars for this nick.', nick,
    ({ accountId }) => crm(profile(accountId) + '/avatars'));
  tool(server, 'upload_zalo_profile_avatar', 'Upload PNG or JPEG bytes as base64, up to 512 KiB, after confirming the nick.', {
    ...nick, imageBase64: z.string().min(4).max(699_052), confirm,
  }, ({ accountId, imageBase64 }) => crm(profile(accountId) + '/avatar-upload', { method: 'POST', body: { imageBase64 } }), false, true, scope);
  tool(server, 'reuse_zalo_profile_avatar', 'Set a previous avatar as the active profile image.', {
    ...nick, avatarId: id, confirm,
  }, ({ accountId, avatarId }) => crm(profile(accountId) + '/avatars/' + segment(avatarId) + '/reuse', { method: 'POST' }), false, true, scope);
  tool(server, 'delete_zalo_profile_avatar', 'Delete a previous profile avatar.', {
    ...nick, avatarId: id, confirm,
  }, ({ accountId, avatarId }) => crm(profile(accountId) + '/avatars/' + segment(avatarId), { method: 'DELETE' }), false, true, scope);
  tool(server, 'update_zalo_profile_presence', 'Change the selected nick’s online presence setting.', {
    ...nick, status: z.enum(['online', 'offline']), confirm,
  }, ({ accountId, status }) => crm(profile(accountId) + '/status', { method: 'PUT', body: { status } }), false, true, scope);
  tool(server, 'join_zalo_group', 'Join a group using a Zalo group link ID.', { ...nick, linkId: id, confirm },
    ({ accountId, linkId }) => crm(account(accountId) + '/groups/join-link', { method: 'POST', body: { linkId } }), false, true, 'group:admin');
  for (const [operation, title] of [['leave', 'Leave'], ['disperse', 'Disband']] as const) {
    tool(server, operation + '_zalo_group', title + ' the selected Zalo group.', { ...group, confirm },
      ({ accountId, groupId }) => crm(groupPath(accountId, groupId) + '/' + operation, { method: 'POST' }), false, true, 'group:admin');
  }
  tool(server, 'share_zalo_group_poll', 'Share an existing poll from this group board. This action can publish content to the group.', {
    ...group, pollId: z.number().int().positive(), confirm,
  }, ({ accountId, groupId, pollId }) => crm(groupPath(accountId, groupId) + '/polls/' + pollId + '/share', { method: 'POST' }), false, true);

  tool(server, 'start_zalo_group_scan', 'Queue a scan of groups available to this nick. Returns the current scan if one is active.', {
    ...nick, all: z.boolean().optional(), groupIds: z.array(id).min(1).max(5000).optional(),
  }, ({ accountId, all, groupIds }) => {
    if (Boolean(all) === Boolean(groupIds?.length)) throw new Error('Select groupIds or set all=true.');
    return crm(scanPath(accountId), { method: 'POST', body: { all, groupIds } });
  }, false);
  tool(server, 'get_zalo_group_scan', 'Read status and counters for a scan under this nick.', { ...nick, scanId: id },
    async ({ accountId, scanId }) => {
      const { scan, queuePending } = await crm(scanPath(accountId) + '/' + segment(scanId));
      return { scan: pick(scan, ['id', 'scope', 'state', 'totalGroups', 'scannedGroups', 'memberCount', 'friendCount', 'startedAt', 'completedAt']),
        ...(queuePending === true && { queuePending: true }) };
    });
  tool(server, 'list_zalo_group_scan_members', 'Read paginated members of groups covered by this scan. Revoked groups are excluded.', {
    ...nick, scanId: id, ...page, isFriend: z.boolean().optional(),
  }, ({ accountId, scanId, ...query }) => crm(scanPath(accountId) + '/' + segment(scanId) + '/members', { query }));
}
