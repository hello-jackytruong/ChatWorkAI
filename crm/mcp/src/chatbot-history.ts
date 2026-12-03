import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, segment, tool, type CrmClient } from './client.ts';

const scope = {
  accountId: id.optional(),
  conversationId: id.optional(),
  botId: id.optional(),
  assistantId: id.optional(),
  status: z.enum(['running', 'reply', 'silent', 'needs_staff', 'error']).optional(),
  kind: z.enum(['customer', 'owner', 'simulation', 'replay']).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
};
const pagination = {
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().max(350).optional(),
};
const idempotencyKey = z.string().min(1).max(128).regex(/^[\w.:-]+$/)
  .describe('Reuse this key when retrying the same request after a timeout or reconnect.');
const base = '/chatbot';
const run = (runId: string) => base + '/runs/' + segment(runId);
const cases = (runId: string) => run(runId) + '/cases';

export function registerChatbotHistoryTools(server: McpServer, crm: CrmClient) {
  tool(server, 'list_chatbot_conversations',
    'List chatbot history grouped by conversation, with filters and a cursor for the next page.',
    { ...scope, ...pagination, search: z.string().min(1).max(160).optional() },
    ({ conversationId, ...query }) => crm(base + '/history/conversations', { query: { ...query, threadId: conversationId } }));
  tool(server, 'list_chatbot_runs',
    'List chatbot decisions scoped to your account access. Supply the CRM conversation ID and nick account ID with a message ID to look up its inbox run. List conversation runs without a message ID to find skips, handoffs and replies without receipts.',
    { ...scope, ...pagination, messageId: id.optional() },
    ({ conversationId, messageId, ...query }) => {
      if (messageId && (!conversationId || !query.accountId)) throw new Error('Message lookup requires conversationId and accountId.');
      return crm(base + '/runs', { query: { ...query, threadId: conversationId, messageId } });
    });
  tool(server, 'get_chatbot_run', 'Read a chatbot run summary with outcome, revisions, recorded model and tool usage, draft and delivery status.',
    { runId: id }, ({ runId }) => crm(run(runId) + '/summary'));
  tool(server, 'get_chatbot_trace', 'Read a page of recorded trace steps. Source references, text excerpts and recorded I/O metadata require separate opt-in fields.',
    {
      runId: id,
      stepLimit: z.number().int().min(1).max(50).optional(),
      stepCursor: z.string().regex(/^\d{1,18}$/).optional(),
      sourceLimit: z.number().int().min(1).max(50).optional(),
      sourceCursor: z.string().regex(/^\d{1,18}:\d{1,18}$/).optional(),
      includeSources: z.boolean().optional(),
      includeContent: z.boolean().optional(),
      includeIO: z.boolean().optional(),
    },
    ({ runId, ...query }) => crm(run(runId) + '/trace', { query }));
  tool(server, 'get_chatbot_stats', 'Read customer-run statistics scoped to nick access, status, bot and time filters.',
    scope, ({ conversationId, ...query }) => crm(base + '/stats', { query: { ...query, threadId: conversationId } }));
  tool(server, 'compare_chatbot_runs', 'Compare the recorded configuration, outcome, identifiable sources, tools and answer of two visible runs.',
    { runId: id, otherRunId: id }, ({ runId, otherRunId }) => crm(run(runId) + '/compare', { query: { otherRunId } }));
  tool(server, 'list_chatbot_cases', 'List your saved regression cases and recorded evaluations for a chatbot run.',
    { runId: id }, ({ runId }) => crm(cases(runId)));
  tool(server, 'create_chatbot_case', 'Save at least one verdict, source, tool, required-text or forbidden-text expectation for a chatbot run.',
    {
      runId: id,
      expectedVerdict: z.enum(['reply', 'silent', 'needs_staff']).optional(),
      expectedMessageCount: z.string().regex(/^(?:10|[0-9])$/).optional(),
      expectedReaction: z.enum(['none','heart','like']).optional(),
      expectedReactionTarget: z.string().regex(/^(?:[1-9]|[1-3][0-9]|40)$/).optional(),
      expectedMediaCount: z.string().regex(/^[0-6]$/).optional(),
      expectedMediaPublication: z.string().max(160).optional(),
      expectedSource: z.string().min(1).max(1000).optional(),
      expectedTool: z.string().min(1).max(1000).optional(),
      requiredText: z.string().min(1).max(1000).optional(),
      forbiddenText: z.string().min(1).max(1000).optional(),
    },
    ({ runId, ...body }) => crm(cases(runId), { method: 'POST', body }), false);
  tool(server, 'get_chatbot_replay_operation', 'Poll a replay or regression operation you submitted and get its recorded run ID or case outcome.',
    { operationId: id }, ({ operationId }) => crm(base + '/replay-operations/' + segment(operationId)));

  if (['0', 'false'].includes(process.env.MCP_CHATBOT_REPLAY_ENABLED?.trim().toLowerCase() ?? '')) return;
  tool(server, 'start_chatbot_replay',
    'Queue a dry run of a recorded chatbot decision with its original or currently published configuration. Poll the returned operation ID.',
    { runId: id, revision: z.enum(['original', 'current']).optional(), idempotencyKey },
    ({ runId, ...body }) => crm(run(runId) + '/replay-operations', { method: 'POST', body }), false);
  tool(server, 'run_chatbot_case',
    'Queue an evaluation of a saved regression case against the published configuration. Poll the returned operation ID.',
    { runId: id, caseId: id, idempotencyKey },
    ({ runId, caseId, ...body }) => crm(cases(runId) + '/' + segment(caseId) + '/replay-operations', { method: 'POST', body }),
    false);
}
