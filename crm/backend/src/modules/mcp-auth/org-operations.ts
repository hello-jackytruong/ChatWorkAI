export const orgOperations = {
  'crm:read': {
    GET: ['/profile', '/organization', '/me/preferences', '/me/preferences/:id', '/notifications', '/users',
      '/telegram-bridge/:id/status', '/telegram-bridge/:id/link-handoff'],
  },
  'crm:write': {
    PUT: ['/me/preferences/:id'],
    DELETE: ['/me/preferences/:id'],
    PATCH: ['/me/profile'],
    POST: ['/me/avatar'],
  },
  'crm:admin': {
    GET: [
      '/rbac/users', '/users/creation-handoff', '/departments',
      '/departments/:id/members-tree', '/permission-groups', '/permission-groups/meta', '/permission-groups/:id',
      '/audit-logs', '/system-notifications/settings', '/system-notifications/recipients',
      '/system-notifications/recipients/health', '/system-notifications/org-config', '/system-notifications/logs',
      '/integrations', '/integrations/:id/logs', '/settings/webhook', '/settings/api-key',
      '/settings/api-key/rotation-handoff',
    ],
    POST: [
      '/users/:id/handoff', '/users/bulk-assign', '/departments', '/departments/:id/members',
      '/permission-groups', '/system-notifications/compile-template', '/system-notifications/preview-welcome',
      '/system-notifications/welcome-image', '/system-notifications/test', '/system-notifications/logs/:id/retry',
      '/system-notifications/recipients/:id/check-live', '/system-notifications/recipients/recheck-all',
      '/integrations', '/integrations/:id/sync', '/settings/webhook/test', '/telegram-bridge/provision/:id',
      '/telegram-bridge/disable/:id',
    ],
    PUT: ['/organization', '/users/:id', '/integrations/:id', '/settings/webhook'],
    PATCH: ['/rbac/users/:id/permission-group', '/departments/:id', '/permission-groups/:id',
      '/system-notifications/settings/sender', '/system-notifications/org-config'],
    DELETE: ['/users/:id', '/departments/:id', '/departments/:id/members/:id', '/permission-groups/:id',
      '/integrations/:id'],
  },
} as const;
