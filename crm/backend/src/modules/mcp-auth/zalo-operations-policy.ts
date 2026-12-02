const account = '/zalo-accounts/:id';
const friends = account + '/friends';
const profile = account + '/profile';
const group = account + '/groups/:id';
const scan = account + '/group-scans';

export const zaloOperations = {
  'crm:read': {
    GET: ['/zalo-accounts/archived', '/friends-db/all-nicks', friends + '/online', friends + '/recommendations',
      friends + '/aliases', friends + '/requests/sent', friends + '/requests/:id/status',
      profile, profile + '/avatars', profile + '/last-online/:id', scan + '/:id', scan + '/:id/members',
      account + '/sync-operations', account + '/sync-operations/:id'],
  },
  'crm:write': {
    POST: [account + '/sync-operations', friends + '-db/sync', friends + '/requests',
      friends + '/requests/:id/accept', friends + '/requests/:id/reject', friends + '/:id/block',
      friends + '/:id/block-feed', group + '/polls/:id/share', scan],
    PUT: [friends + '/:id/alias'],
    DELETE: [friends + '/requests/:id', friends + '/:id', friends + '/:id/alias', friends + '/:id/block', friends + '/:id/block-feed'],
  },
  'crm:admin': {
    GET: [account + '/access', account + '/proxy-settings'],
    POST: [account + '/access', account + '/restore', account + '/reconnect', '/zalo-accounts/bulk-action',
      profile + '/avatar-upload', profile + '/avatars/:id/reuse'],
    PATCH: [account + '/owner', account + '/metadata', profile],
    PUT: [account + '/proxy', account + '/phone', account + '/access/:id', account + '/sdk-limits',
      '/zalo-accounts/sdk-limits/org', profile + '/status'],
    DELETE: [account, account + '/purge-empty', account + '/access/:id', account + '/sdk-limits', profile + '/avatars/:id'],
  },
  'group:admin': {
    POST: [account + '/groups/join-link', group + '/leave', group + '/disperse'],
  },
} as const;
