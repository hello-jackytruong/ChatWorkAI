import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, segment, tool, type CrmClient } from './client.ts';

const path = '/zalo-accounts/health';
const account = { accountId: id.describe('CRM Zalo account ID') };

export function registerZaloHealthTools(server: McpServer, crm: CrmClient) {
  tool(server, 'list_zalo_account_health', 'List visible nick statuses with provenance, uptime and activity. Page using nextCursor.', {
    limit: z.number().int().min(1).max(100).default(20), cursor: id.optional(),
    status: z.enum(['connected', 'connecting', 'qr_pending', 'disconnected', 'auth_failed', 'expired', 'error', 'unknown', 'archived']).optional(),
    includeArchived: z.boolean().optional(),
  }, (query) => crm(path, { query }));
  tool(server, 'get_zalo_account_health', 'Inspect one nick’s observed or stored state, reason, uptime and whether login is required.', account,
    ({ accountId }) => crm(path + '/' + segment(accountId)));
  tool(server, 'get_zalo_health_summary', 'Summarize scoped active nicks by state, today’s messages and measured connection uptime.', {},
    () => crm('/zalo-accounts/health-summary'));
  tool(server, 'get_zalo_account_sdk_limits', 'Read effective SDK limits for one visible, active nick.', account,
    ({ accountId }) => crm(path + '/' + segment(accountId) + '/sdk-limits'));
  tool(server, 'get_zalo_org_sdk_limits', 'Read organization defaults for SDK limits. Requires ZaloCRM settings edit permission.', {},
    () => crm('/zalo-accounts/health-sdk-limits'), true, false, 'crm:admin');
}
