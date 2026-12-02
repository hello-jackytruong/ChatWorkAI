import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { setToolAuthorization } from '../src/client.ts';
import { registerChatbotHistoryTools } from '../src/chatbot-history.ts';

async function setup(t, scopes) {
  const requests = [];
  const toolScopes = new Map();
  const server = new McpServer({ name: 'trace-test', version: '1' });
  setToolAuthorization(server, { scopes: new Set(scopes), toolScopes, resourceMetadata: 'https://crm.example.test/oauth' });
  registerChatbotHistoryTools(server, async (path, options) => {
    requests.push({ path, ...options });
    return options?.method === 'POST' ? { operationId: 'operation', status: 'accepted' } : { items: [] };
  });
  const client = new Client({ name: 'consumer', version: '1' });
  const [requestSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(requestSide);
  t.after(() => client.close());
  t.after(() => server.close());
  return { requests, toolScopes, call: (name, args) => client.callTool({ name, arguments: args }) };
}

test('trace tools pass only scoped requests with explicit paging and opt-in evidence', async t => {
  const { requests, toolScopes, call } = await setup(t, ['crm:read']);
  assert.equal(toolScopes.get('get_chatbot_trace'), 'crm:read');
  assert.equal(toolScopes.get('start_chatbot_replay'), 'crm:write');
  const result = await call('list_chatbot_runs', { accountId: 'nick', conversationId: 'crm-thread', messageId: 'receipt' });
  assert.deepEqual(result.structuredContent, { items: [] });
  assert.deepEqual(requests.shift(), { path: '/chatbot/runs', query: {
    accountId: 'nick', threadId: 'crm-thread', messageId: 'receipt',
  } });
  await call('get_chatbot_trace', { runId: 'run', stepLimit: 2, sourceCursor: '12:1', includeSources: true });
  assert.deepEqual(requests.shift(), {
    path: '/chatbot/runs/run/trace', query: { stepLimit: 2, sourceCursor: '12:1', includeSources: true },
  });
  const denied = await call('start_chatbot_replay', { runId: 'run', idempotencyKey: 'request-1' });
  assert.equal(denied.isError, true);
  assert.equal(requests.length, 0);
});

test('a replay POST carries its caller correlation key and can be polled with read scope', async t => {
  const { requests, call } = await setup(t, ['crm:write', 'crm:read']);
  const accepted = await call('run_chatbot_case', { runId: 'run', caseId: 'regression', idempotencyKey: 'once' });
  assert.deepEqual(accepted.structuredContent, { operationId: 'operation', status: 'accepted' });
  await call('get_chatbot_replay_operation', { operationId: 'operation' });
  assert.deepEqual(requests, [
    { path: '/chatbot/runs/run/cases/regression/replay-operations', method: 'POST', body: { idempotencyKey: 'once' } },
    { path: '/chatbot/replay-operations/operation' },
  ]);
});

test('the replay flag disables execution and keeps polling and trace available', async t => {
  const old = process.env.MCP_CHATBOT_REPLAY_ENABLED;
  process.env.MCP_CHATBOT_REPLAY_ENABLED = 'false';
  t.after(() => {
    if (old === undefined) delete process.env.MCP_CHATBOT_REPLAY_ENABLED;
    else process.env.MCP_CHATBOT_REPLAY_ENABLED = old;
  });
  const { toolScopes } = await setup(t, ['crm:read', 'crm:write']);
  assert.equal(toolScopes.has('start_chatbot_replay'), false);
  assert.equal(toolScopes.has('run_chatbot_case'), false);
  assert.equal(toolScopes.get('get_chatbot_replay_operation'), 'crm:read');
  assert.equal(toolScopes.get('get_chatbot_trace'), 'crm:read');
});
