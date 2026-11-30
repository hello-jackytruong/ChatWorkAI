import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, page, segment, setToolAuthorization, tool } from './client.ts';
import type { CrmClient, ToolAuthorization } from './client.ts';
import { registerChatTools } from './chat.ts';
import { registerGroupTools } from './groups.ts';
import { registerCrmTools } from './crm.ts';
import { listDetail, listSummary } from './list-summary.ts';

export function createMcpServer(crm: CrmClient, authorization?: ToolAuthorization) {
  const server = new McpServer({ name: 'zalocrm', version: '0.1.0' });
  if (authorization) setToolAuthorization(server, authorization);
  const search = z.string().max(300).optional();
  const status = z.string().max(100).optional();
  const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional();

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
  return server;
}
