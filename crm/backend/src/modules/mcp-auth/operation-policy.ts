import type { Operation } from './credential.js';
import type { McpScope } from './provider.js';
import { botOperations } from './bot-operations.js';
import { orgOperations } from './org-operations.js';
import { crmManagementOperations } from './crm-management-operations.js';
import { zaloOperations } from './zalo-operations-policy.js';
import { marketingOperations } from './marketing-operations.js';

type Family = 'MCP_REPORTS_ENABLED' | 'MCP_ZALO_HEALTH_ENABLED' | 'MCP_INTERNAL_AI_ENABLED' | 'MCP_CHATBOT_HISTORY_ENABLED'
  | 'MCP_CHATBOT_ADMIN_ENABLED' | 'MCP_CHATBOT_DRAFT_ENABLED' | 'MCP_ORGANIZATION_ENABLED'
  | 'MCP_CRM_MANAGEMENT_ENABLED' | 'MCP_CRM_MANAGEMENT_WRITES_ENABLED' | 'MCP_ZALO_OPERATIONS_ENABLED' | 'MCP_MARKETING_ENABLED';
type Rule = { method: string; path: string; route: RegExp; scope: McpScope; parameters: number; family?: Family; chatbot?: true };

const rules: Rule[] = [];
function allow(method: string, scope: McpScope, paths: readonly string[], family?: Family, chatbot?: true) {
  for (const path of paths) {
    const parts = path.split('/');
    const idPattern = path === '/me/preferences/:id' ? '[\\w.:-]{1,160}' : '[\\w:-]{1,160}';
    const segments = parts.map((segment) =>
      segment === ':id' ? idPattern : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    rules.push({
      method,
      path: '/api/v1' + path,
      route: new RegExp('^/api/v1' + segments.join('/') + '$'),
      scope,
      parameters: parts.filter((segment) => segment === ':id').length,
      family,
      chatbot,
    });
  }
}
const read = 'crm:read';
const write = 'crm:write';
const admin = 'crm:admin';
const groupAdmin = 'group:admin';
const tagListQuery = new Set(['scope', 'q', 'cursor', 'limit', 'zaloAccountId']);
const conversation = '/conversations/:id';
const groups = '/zalo-accounts/:id/groups';
const group = groups + '/:id';
const groupPaths = (suffixes: string[]) => suffixes.map((suffix) => group + suffix);

allow('GET', read, [
  '/contacts', '/contacts/:id', '/contacts/:id/notes', '/contacts/:id/crm-tags',
  '/conversations', conversation, conversation + '/messages', '/appointments', '/settings/statuses',
  '/friends/:id/tags', '/tags', '/zalo-sticker-list', '/zalo-accounts',
  '/mcp/approvals/:id',
  '/zalo-accounts/:id/friends-db', '/zalo-accounts/:id/friends', groups,
  ...groupPaths(['', '/members', '/polls', '/polls/:id']),
]);
allow('POST', read, ['/zalo-accounts/:id/friends/lookup-by-phone']);
allow('POST', write, ['/contacts/:id/notes', '/appointments'], undefined, true);
allow('POST', write, [
  '/contacts/:id/crm-tags', '/friends/:id/tags', '/tags', '/friends/:id/ensure-conversation', '/conversations/ensure-by-uid',
  ...['messages', 'attachments', 'sticker', 'link', 'card', 'reactions', 'mark-read', 'forward', 'pin', 'unpin',
    'messages/:id/edit', 'messages/:id/undo'].map((suffix) => conversation + '/' + suffix),
  ...groupPaths(['/ensure-conversation', '/polls/:id/vote']),
]);
allow('DELETE', write, ['/contacts/:id/crm-tags/:id', '/friends/:id/tags/:id', conversation + '/reactions']);
allow('PUT', write, ['/contacts/:id', '/appointments/:id']);
allow('PATCH', write, ['/appointments/:id/status']);
allow('GET', groupAdmin, groupPaths(['/link', '/pending', '/blocked']));
allow('POST', groupAdmin, [groups, ...groupPaths(['/members', '/deputies', '/transfer', '/link/enable',
  '/link/disable', '/pending/review', '/block', '/polls', '/polls/:id/lock'])]);
allow('PATCH', groupAdmin, groupPaths(['/name', '/settings']));
allow('DELETE', groupAdmin, groupPaths(['/members', '/deputies/:id', '/block/:id']));

const reports = 'MCP_REPORTS_ENABLED';
allow('GET', read, [
  ...['kpi', 'message-volume', 'pipeline', 'sources', 'appointments', 'action-hub/me', 'action-hub/team',
    'action-hub/picker/users', 'action-hub/picker/depts'].map((name) => '/dashboard/' + name),
  ...['messages', 'contacts', 'appointments', 'overview', 'nick-fleet', 'sales-performance', 'pipeline',
    'engagement', 'crm-usage', 'export'].map((name) => '/reports/' + name),
  '/analytics/conversion-funnel', '/analytics/team-performance', '/analytics/response-time',
  '/saved-reports', '/saved-reports/:id',
], reports);
allow('GET', admin, ['/reports/audit', '/dashboard/action-hub/system'], reports);
allow('POST', read, ['/analytics/custom', '/saved-reports/:id/run'], reports);
allow('POST', write, ['/saved-reports'], reports);
allow('PUT', write, ['/saved-reports/:id'], reports);
allow('DELETE', write, ['/saved-reports/:id'], reports);

allow('GET', read, ['/zalo-accounts/health', '/zalo-accounts/health/:id', '/zalo-accounts/health-summary',
  '/zalo-accounts/health/:id/sdk-limits'], 'MCP_ZALO_HEALTH_ENABLED');
allow('GET', admin, ['/zalo-accounts/health-sdk-limits'], 'MCP_ZALO_HEALTH_ENABLED');

const ai = 'MCP_INTERNAL_AI_ENABLED';
allow('GET', admin, ['/ai/providers', '/ai/providers/:id/models', '/ai/config', '/ai/usage', '/ai/assistant-config'], ai);
allow('PUT', admin, ['/ai/config', '/ai/assistant-config'], ai);
allow('POST', write, ['/ai/suggest', '/ai/summarize/:id', '/ai/sentiment/:id', '/ai/sales-handoff-message', '/ai/format-rich'], ai);
allow('PATCH', write, ['/contacts/:id/apply-ai-suggestion'], ai);

const chatbot = 'MCP_CHATBOT_HISTORY_ENABLED';
allow('GET', read, ['history/conversations', 'runs', 'stats', 'runs/:id/summary', 'runs/:id/trace',
  'runs/:id/compare', 'runs/:id/cases', 'replay-operations/:id'].map((name) => '/chatbot/' + name), chatbot);
allow('POST', write, ['runs/:id/replay-operations', 'runs/:id/cases',
  'runs/:id/cases/:id/replay-operations'].map((name) => '/chatbot/' + name), chatbot);

type Catalog = Partial<Record<McpScope, Record<string, readonly string[]>>>;
function allowFamily(family: Family, catalog: Catalog) {
  for (const [scope, methods] of Object.entries(catalog)) {
    for (const [method, paths] of Object.entries(methods)) allow(method, scope as McpScope, paths, family);
  }
}

allowFamily('MCP_CHATBOT_ADMIN_ENABLED', botOperations);
allowFamily('MCP_ORGANIZATION_ENABLED', orgOperations);
allowFamily('MCP_CRM_MANAGEMENT_ENABLED', crmManagementOperations);
allowFamily('MCP_ZALO_OPERATIONS_ENABLED', zaloOperations);
allowFamily('MCP_MARKETING_ENABLED', marketingOperations);

// A literal endpoint takes precedence over a parameter route, even when its family is off.
rules.sort((a, b) => a.parameters - b.parameters);

function isEnabled(family: Family | undefined) {
  const setting = family ? process.env[family]?.trim().toLowerCase() : undefined;
  return setting !== '0' && setting !== 'false';
}

export function getMcpOperation(input: Operation, matchedRoute?: string) {
  if (!input || typeof input.url !== 'string' || input.url.length > 8192 || !input.url.startsWith('/api/v1/')) return;
  const url = new URL(input.url, 'http://internal');
  if (url.pathname + url.search !== input.url || /%(?!3A)/i.test(url.pathname)) return;
  const path = url.pathname.replace(/%3A/gi, ':');
  // The web tag endpoints also support maintenance actions on GET.
  if (input.method === 'GET' && path === '/api/v1/tags' &&
      [...url.searchParams.keys()].some((key) => !tagListQuery.has(key))) return;
  if (input.method === 'GET' && path === '/api/v1/crm-tags' && url.search) return;
  // A parameter in a tool path must not authorize a different static Fastify route.
  const template = matchedRoute?.replace(/:[\w]+(?=\/|$)/g, ':id');
  const operation = rules.find(({ method, path: allowedPath, route }) =>
    input.method === method && (!template || template === allowedPath) && route.test(path));
  if (!operation || !isEnabled(operation.family)) return;
  if (operation.family === 'MCP_CRM_MANAGEMENT_ENABLED' && operation.method !== 'GET' &&
      operation.scope !== 'crm:read' && !isEnabled('MCP_CRM_MANAGEMENT_WRITES_ENABLED')) return;
  if (operation.family === 'MCP_CHATBOT_ADMIN_ENABLED' && operation.method === 'POST' &&
      operation.path.endsWith('/draft-replay-operations') &&
      !isEnabled('MCP_CHATBOT_DRAFT_ENABLED')) return;
  return operation;
}
