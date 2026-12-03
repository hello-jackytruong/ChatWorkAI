import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { botOperations } from '../src/modules/mcp-auth/bot-operations.js';
import { crmManagementOperations } from '../src/modules/mcp-auth/crm-management-operations.js';
import { orgOperations } from '../src/modules/mcp-auth/org-operations.js';
import { marketingOperations } from '../src/modules/mcp-auth/marketing-operations.js';
import { zaloOperations } from '../src/modules/mcp-auth/zalo-operations-policy.js';
import { getMcpOperation } from '../src/modules/mcp-auth/operation-policy.js';

import { zaloRoutes } from '../src/modules/zalo/zalo-routes.js';
import { customerListRoutes } from '../src/modules/lists/list-routes.js';
import { customerListEntryRoutes } from '../src/modules/lists/list-entry-routes.js';
import { chatRoutes } from '../src/modules/chat/chat-routes.js';
import { folderRoutes } from '../src/modules/chat/folder-routes.js';
import { presetRoutes } from '../src/modules/chat/preset-routes.js';
import { mediaRoutes } from '../src/modules/media/media-routes.js';
import { contactRoutes } from '../src/modules/contacts/contact-routes.js';
import { customerProfileRoutes } from '../src/modules/customer-profiles/customer-profile-routes.js';
import { statusRoutes } from '../src/modules/contacts/status-routes.js';
import { contactSubResourceRoutes } from '../src/modules/contacts/contact-sub-resource-routes.js';
import { cockpitRoutes } from '../src/modules/contacts/cockpit-routes.js';
import { appointmentRoutes } from '../src/modules/contacts/appointment-routes.js';
import { notesRoutes } from '../src/modules/contacts/notes-routes.js';
import { crmTagRoutes } from '../src/modules/contacts/crm-tag-routes.js';
import { crmTagGroupRoutes } from '../src/modules/contacts/crm-tag-group-routes.js';
import { userPreferenceRoutes } from '../src/modules/auth/user-preference-routes.js';
import { timelineRoutes } from '../src/modules/activity/timeline-routes.js';
import { scoringRoutes } from '../src/modules/scoring/scoring-routes.js';
import { zaloLabelsRoutes } from '../src/modules/zalo/zalo-labels-routes.js';
import { userRoutes } from '../src/modules/auth/user-routes.js';
import { orgRoutes } from '../src/modules/auth/org-routes.js';
import { zaloAccessRoutes } from '../src/modules/zalo/zalo-access-routes.js';
import { zaloSyncRoutes } from '../src/modules/zalo/zalo-sync-routes.js';
import { zaloDashboardRoutes } from '../src/modules/zalo/zalo-dashboard-routes.js';
import { notificationRoutes } from '../src/modules/notifications/notification-routes.js';
import { searchRoutes } from '../src/modules/search/search-routes.js';
import { webhookSettingsRoutes } from '../src/modules/api/webhook-settings-routes.js';
import { integrationRoutes } from '../src/modules/integrations/integration-routes.js';
import { telegramBridgeRoutes } from '../src/modules/integrations/providers/telegram-bridge/telegram-bridge-routes.js';
import { registerBotRoutes } from '../src/modules/chatbot/routes.js';
import { registerCatalogRoutes } from '../src/modules/chatbot/catalog/routes.js';
import { registerEngineRoutes } from '../src/modules/chatbot/engine/routes.js';
import { chatOperationsRoutes } from '../src/modules/chat/chat-operations-routes.js';
import { groupRoutes } from '../src/modules/zalo/group-routes.js';
import { groupScanRoutes } from '../src/modules/zalo/group-scan-routes.js';
import { groupModerationRoutes } from '../src/modules/zalo/group-moderation-routes.js';
import { friendRoutes } from '../src/modules/zalo/friend-routes.js';
import { profileRoutes } from '../src/modules/zalo/profile-routes.js';
import { systemNotifyRoutes } from '../src/modules/system-notifications/system-notify-routes.js';
import { authRoutes } from '../src/modules/auth/auth-routes.js';
import { registerEngagementRoutes } from '../src/modules/engagement/engagement-routes.js';
import { registerDepartmentRoutes } from '../src/modules/rbac/department-routes.js';
import { registerPermissionGroupRoutes } from '../src/modules/rbac/permission-group-routes.js';
import { registerUserAssignmentRoutes } from '../src/modules/rbac/user-assignment-routes.js';
import { registerTagRoutes } from '../src/modules/tags/tag-routes.js';

const families = [
  ['MCP_CHATBOT_ADMIN_ENABLED', botOperations],
  ['MCP_ORGANIZATION_ENABLED', orgOperations],
  ['MCP_CRM_MANAGEMENT_ENABLED', crmManagementOperations],
  ['MCP_ZALO_OPERATIONS_ENABLED', zaloOperations],
  ['MCP_MARKETING_ENABLED', marketingOperations],
] as const;

afterEach(() => vi.unstubAllEnvs());

describe('expanded MCP REST policy', () => {
  it.each(families)('matches the declared method, route and scope for %s', (flag, catalog) => {
    vi.stubEnv(flag, '');
    vi.stubEnv('MCP_CHATBOT_DRAFT_ENABLED', '');
    vi.stubEnv('MCP_CRM_MANAGEMENT_WRITES_ENABLED', '');
    const methodsAndPaths = new Set<string>();
    for (const [scope, methods] of Object.entries(catalog)) {
      for (const [method, paths] of Object.entries(methods)) {
        for (const path of paths as readonly string[]) {
          const route = '/api/v1' + path;
          const url = route.replaceAll(':id', 'fixture-1');
          expect(methodsAndPaths.has(method + route)).toBe(false);
          methodsAndPaths.add(method + route);
          expect(getMcpOperation({ method, url }, route)).toMatchObject({ method, path: route, scope, family: flag });
        }
      }
    }
  });

  it.each(families)('disables only the routes in %s', (flag, catalog) => {
    vi.stubEnv(flag, ' FaLsE ');
    for (const methods of Object.values(catalog)) {
      for (const [method, paths] of Object.entries(methods)) {
        for (const path of paths as readonly string[]) {
          const route = '/api/v1' + path;
          expect(getMcpOperation({ method, url: route.replaceAll(':id', 'fixture-1') }, route)).toBeUndefined();
        }
      }
    }
    expect(getMcpOperation({ method: 'GET', url: '/api/v1/contacts' })?.scope).toBe('crm:read');
  });

  it('keeps old scopes and resolves static routes before legacy parameter matches', () => {
    vi.stubEnv('MCP_CRM_MANAGEMENT_ENABLED', '0');
    expect(getMcpOperation({ method: 'GET', url: '/api/v1/contacts/stats' })).toBeUndefined();
    expect(getMcpOperation({ method: 'GET', url: '/api/v1/contacts/contact-1' })?.scope).toBe('crm:read');
    vi.stubEnv('MCP_ORGANIZATION_ENABLED', '');
    expect(getMcpOperation({ method: 'PUT', url: '/api/v1/me/preferences/inbox.default' }, '/api/v1/me/preferences/:key')?.scope)
      .toBe('crm:write');
    expect(getMcpOperation({ method: 'GET', url: '/api/v1/contacts/inbox.default' })).toBeUndefined();
  });

  it('can suspend CRM management writes while keeping existing operations and read-only POST available', () => {
    vi.stubEnv('MCP_CRM_MANAGEMENT_ENABLED', '');
    vi.stubEnv('MCP_CRM_MANAGEMENT_WRITES_ENABLED', 'false');
    expect(getMcpOperation({ method: 'DELETE', url: '/api/v1/contacts/contact-1' })).toBeUndefined();
    expect(getMcpOperation({ method: 'POST', url: '/api/v1/settings/statuses' })).toBeUndefined();
    expect(getMcpOperation({ method: 'GET', url: '/api/v1/contacts/stats' })?.scope).toBe('crm:read');
    expect(getMcpOperation({ method: 'POST', url: '/api/v1/contacts/resolve-by-keys' })?.scope).toBe('crm:read');
    expect(getMcpOperation({ method: 'POST', url: '/api/v1/customer-profiles/search' })?.scope).toBe('crm:read');
    expect(getMcpOperation({ method: 'POST', url: '/api/v1/contacts/contact-1/notes' })?.scope).toBe('crm:write');
  });

  it('stops new draft trials while keeping accepted work and bot administration accessible', () => {
    vi.stubEnv('MCP_CHATBOT_ADMIN_ENABLED', '');
    vi.stubEnv('MCP_CHATBOT_DRAFT_ENABLED', '0');
    expect(getMcpOperation({ method: 'POST', url: '/api/v1/chatbot/bots/bot-1/draft-replay-operations' })).toBeUndefined();
    expect(getMcpOperation({ method: 'GET', url: '/api/v1/chatbot/draft-replay-runs/run-1/trace' })?.scope).toBe('crm:admin');
    expect(getMcpOperation({ method: 'GET', url: '/api/v1/chatbot/draft-replay-operations/op-1' })?.scope).toBe('crm:admin');
    expect(getMcpOperation({ method: 'GET', url: '/api/v1/chatbot/bots' })?.scope).toBe('crm:admin');
  });

  it('offers only explicit authenticated handoffs for secret setup', () => {
    for (const [method, path] of [
      ['POST', '/auth/login'], ['POST', '/chatbot/mcp-secrets'], ['DELETE', '/chatbot/mcp-secrets/ref-1'],
      ['POST', '/zalo-accounts/login-qr'], ['POST', '/zalo-accounts/own/profile/avatar'],
      ['POST', '/not-an-operation'],
    ]) expect(getMcpOperation({ method, url: '/api/v1' + path })).toBeUndefined();
  });
});


it('registers a matching production Fastify route for each expanded operation without executing a request', async () => {
  const app = Fastify();
  const registered = new Set<string>();
  app.addHook('onRoute', ({ method, url }) => {
    for (const verb of [method].flat()) {
      const route = url.replace(/:[\w]+(?=\/|$)/g, ':id');
      registered.add(verb + ' ' + route);
    }
  });
  try {
    for (const plugin of [
    zaloRoutes, customerListRoutes, customerListEntryRoutes, chatRoutes, folderRoutes,
    presetRoutes, mediaRoutes, contactRoutes, customerProfileRoutes, statusRoutes, contactSubResourceRoutes,
    cockpitRoutes, appointmentRoutes, notesRoutes, crmTagRoutes, crmTagGroupRoutes,
    userPreferenceRoutes, timelineRoutes, scoringRoutes, zaloLabelsRoutes, userRoutes,
    orgRoutes, zaloAccessRoutes, zaloSyncRoutes, zaloDashboardRoutes, notificationRoutes,
    searchRoutes, webhookSettingsRoutes, integrationRoutes, telegramBridgeRoutes, registerBotRoutes,
    registerCatalogRoutes, registerEngineRoutes, chatOperationsRoutes, groupRoutes, groupScanRoutes,
    groupModerationRoutes, friendRoutes, profileRoutes, systemNotifyRoutes, authRoutes,
    ]) await app.register(plugin);
    await app.register(registerTagRoutes, { prefix: '/api/v1/tags' });
    await registerEngagementRoutes(app);
    await registerDepartmentRoutes(app);
    await registerPermissionGroupRoutes(app);
    await registerUserAssignmentRoutes(app);
    const missing: string[] = [];
    for (const [, catalog] of families) {
      for (const methods of Object.values(catalog)) {
        for (const [method, paths] of Object.entries(methods)) {
          for (const path of paths as readonly string[]) {
            const route = method + ' /api/v1' + path;
            if (!registered.has(route)) missing.push(route);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  } finally {
    await app.close();
  }
});
