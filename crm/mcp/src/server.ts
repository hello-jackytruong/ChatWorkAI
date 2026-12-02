import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, mcpScopes, page, segment, setToolAuthorization, tool } from './client.ts';
import type { CrmClient, ToolAuthorization } from './client.ts';
import { registerChatTools } from './chat.ts';
import { registerGroupTools } from './groups.ts';
import { registerCrmTools } from './crm.ts';
import { registerReportTools } from './reports.ts';
import { registerZaloHealthTools } from './zalo-health.ts';
import { registerInternalAiTools } from './internal-ai.ts';
import { registerChatbotHistoryTools } from './chatbot-history.ts';
import { registerBotAdminTools } from './bot-admin.ts';
import { registerOrganizationTools } from './organization.ts';
import { registerCrmManagementTools } from './crm-management.ts';
import { registerZaloOperationsTools } from './zalo-operations.ts';
import { registerCustomerListTools } from './customer-lists.ts';
import { listDetail, listSummary } from './list-summary.ts';

export function createMcpServer(crm: CrmClient, authorization?: ToolAuthorization, approvalStatus = false) {
  const server = new McpServer({ name: 'zalocrm', version: '0.1.0' });
  if (authorization) setToolAuthorization(server, authorization);
  const search = z.string().max(300).optional();
  const status = z.string().max(100).optional();
  const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional();
  if (approvalStatus) tool(server, 'get_mcp_approval_status', 'Check the status of a previously requested CRM approval without attempting the action again.', {
    operationId: z.uuid(),
  }, ({ operationId }) => crm('/mcp/approvals/' + segment(operationId)), true, false,
  mcpScopes.find(scope => authorization?.scopes.has(scope)) ?? 'crm:read');

  tool(server, 'search_contacts', 'Find CRM contacts. Use detail: summary for matches, IDs and statuses; use full for other fields.', {
    ...page, search, status, detail: listDetail,
  }, async ({ detail, ...query }) => {
    const result = await crm('/contacts', { query });
    return detail === 'summary' ? listSummary(result, 'contacts') : result;
  });
  tool(server, 'list_conversations', 'List CRM conversations. Use detail: summary to find conversation IDs and latest messages; use full for other fields.', {
    ...page, search, detail: listDetail, accountId: id.optional(), unread: z.boolean().optional(),
    unreplied: z.boolean().optional(), threadType: z.enum(['user', 'group']).optional(),
  }, async ({ detail, ...query }) => {
    const result = await crm('/conversations', { query });
    return detail === 'summary' ? listSummary(result, 'conversations') : result;
  });
  tool(server, 'list_conversation_messages', 'Read a CRM conversation. Use detail: summary for complete message text, IDs, receipts and reactions; use full for audit metadata. CRM privacy masking applies.', {
    conversationId: id, ...page, detail: listDetail,
  }, async ({ conversationId, detail, ...query }) => {
    const result = await crm('/conversations/' + segment(conversationId) + '/messages', { query });
    return detail === 'summary' ? listSummary(result, 'messages') : result;
  });
  tool(server, 'list_appointments', 'List visible appointments for a contact or date range.', {
    ...page, contactId: id.optional(), status, dateFrom: date, dateTo: date,
  }, (query) => {
    if (query.dateFrom && query.dateTo && Date.parse(query.dateFrom) > Date.parse(query.dateTo)) {
      throw new Error('dateFrom must be at or before dateTo.');
    }
    return crm('/appointments', { query });
  });

  registerChatTools(server, crm, authorization?.uploadDirectory ?? (authorization ? null : undefined));
  registerGroupTools(server, crm);
  registerCrmTools(server, crm);
  if (familyEnabled('MCP_REPORTS_ENABLED')) registerReportTools(server, crm);
  if (familyEnabled('MCP_ZALO_HEALTH_ENABLED')) registerZaloHealthTools(server, crm);
  if (familyEnabled('MCP_INTERNAL_AI_ENABLED')) registerInternalAiTools(server, crm);
  if (familyEnabled('MCP_CHATBOT_HISTORY_ENABLED')) registerChatbotHistoryTools(server, crm);
  registerBotAdminTools(server, crm);
  if (familyEnabled('MCP_ORGANIZATION_ENABLED')) registerOrganizationTools(server, crm);
  if (familyEnabled('MCP_CRM_MANAGEMENT_ENABLED')) registerCrmManagementTools(server, crm);
  if (familyEnabled('MCP_ZALO_OPERATIONS_ENABLED')) registerZaloOperationsTools(server, crm);
  if (familyEnabled('MCP_MARKETING_ENABLED')) registerCustomerListTools(server, crm);
  return server;
}

function familyEnabled(flag: string) {
  return !['0', 'false'].includes(process.env[flag]?.trim().toLowerCase() ?? '');
}
