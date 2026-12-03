import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { setToolAuthorization } from '../src/client.ts';
import { registerBotAdminTools } from '../src/bot-admin.ts';

async function fixture(t, scopes) {
  const calls = [];
  const server = new McpServer({ name: 'fixture', version: '1.0.0' });
  const toolScopes = new Map();
  setToolAuthorization(server, { scopes: new Set(scopes), toolScopes, resourceMetadata: 'https://crm.example.test/metadata' });
  registerBotAdminTools(server, async (...args) => { calls.push(args); return { ok: true }; });
  const client = new Client({ name: 'fixture', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(() => client.close());
  const run = (name, args = {}) => client.callTool({ name, arguments: args });
  return { run, calls, toolScopes, client };
}

test('bot administration uses settings scope and requires confirmation fields for external effects', async t => {
  const { run, calls, toolScopes, client } = await fixture(t, ['crm:admin', 'crm:write']);
  const tools = (await client.listTools()).tools;
  assert.equal(toolScopes.get('update_chatbot_assistant'), 'crm:admin');
  assert.equal(toolScopes.get('list_chatbot_thread_drafts'), 'crm:read');
  assert.equal(toolScopes.get('approve_chatbot_reply_draft'), 'crm:write');
  assert.equal(tools.find(tool => tool.name === 'approve_chatbot_reply_draft').annotations.readOnlyHint, false);
  assert.equal((await run('approve_chatbot_reply_draft', { draftId: 'd', expectedRevision: 2, expectedEpoch: 1 })).isError, true);
  assert.equal((await run('configure_chatbot_mcp_connection', { connection: { name: 'name', url: 'https://tools.example.test', readOnlyTools: ['lookup'], token: 'secret' } })).isError, true);
  assert.equal((await run('publish_chatbot_assistant', { assistantId: 'assistant', expectedRevision: 2 })).isError, true);
  assert.equal((await run('enable_chatbot_bot', { botId: 'bot', expectedRevision: 3 })).isError, true);
  assert.equal(calls.length, 0);
  await run('approve_chatbot_reply_draft', { draftId: 'd', expectedRevision: 2, expectedEpoch: 1, confirmSend: true });
  await run('publish_chatbot_assistant', { assistantId: 'assistant', expectedRevision: 2, confirmPublish: true });
  await run('enable_chatbot_bot', { botId: 'bot', expectedRevision: 3, confirmRisk: true });
  assert.deepEqual(calls, [
    ['/chatbot/drafts/d/approve', { method: 'POST', body: { expectedRevision: 2, expectedEpoch: 1, confirmSend: true } }],
    ['/chatbot/assistants/assistant/publish', { method: 'POST', body: { expectedRevision: 2, confirmPublish: true } }],
    ['/chatbot/bots/bot/enable', { method: 'POST', body: { expectedRevision: 3, confirmRisk: true } }],
  ]);
});

test('bot policy and versioned dry runs forward typed settings without inventing values', async t => {
  const { run, calls } = await fixture(t, ['crm:admin']);
  const config = {
    audience: 'all', replyWhen: 'auto', automateGroups: true, typing: false, acceptFriends: true,
    replyBehavior: { splitMode: 'contextual', maxMessages: 4, aliases: { silent: '[SKIP]' } },
    skipLabels: ['VIP'], startTime: '22:00', endTime: '06:00', waitSeconds: 5, holdMinutes: 9,
    escalatePrivate: true, staffContact: { accountId: 'nick', chatId: 'staff' }, bellGapMinutes: 10,
    exceptions: [{ accountId: 'nick', chatId: 'vip', waitSeconds: 0 }],
    groups: [{ accountId: 'nick', chatId: 'group' }], people: [], blocked: [],
  };
  assert.equal((await run('update_chatbot_bot', { botId: 'bot', expectedRevision: 5, accountIds: ['nick'], config, confirmRisk: true })).isError, undefined);
  await run('start_chatbot_draft_trial', { botId: 'bot', originRunId: 'origin', expectedRevision: 6, idempotencyKey: 'trial-1' });
  assert.deepEqual(calls, [
    ['/chatbot/bots/bot', { method: 'PATCH', body: { expectedRevision: 5, accountIds: ['nick'], config, confirmRisk: true } }],
    ['/chatbot/bots/bot/draft-replay-operations', { method: 'POST', body: { originRunId: 'origin', expectedRevision: 6, idempotencyKey: 'trial-1' } }],
  ]);
});

test('approval preserves the exact ordered preview, including a reaction without text', async t => {
  const { run, calls } = await fixture(t, ['crm:write']);
  const replyPlan = { version: 1, messages: [], reaction: { kind: 'heart', targetMessageId: 'm2' } };
  const request = { expectedRevision: 3, expectedEpoch: 1, confirmSend: true, replyPlan };
  await run('approve_chatbot_reply_draft', { draftId: 'd', ...request });
  assert.deepEqual(calls[0][1].body, request);
});

test('document upload accepts explicit bounded bytes and uses the permission-checked multipart route', async t => {
  const { run, calls } = await fixture(t, ['crm:admin']);
  assert.equal((await run('upload_chatbot_document', { title: 'Fixture', upload: { type: 'file', filename: 'sample.txt', base64: 'Zml4dHVyZQ==' }, documentId: 'doc' })).isError, undefined);
  const [[path, request]] = calls;
  assert.equal(path, '/chatbot/documents/doc/versions');
  assert.equal(request.method, 'POST');
  assert.equal(request.body.get('title'), 'Fixture');
  assert.equal(request.body.get('file').name, 'sample.txt');
  assert.equal(await request.body.get('file').text(), 'fixture');
});

test('draft rollout hides the start tool and keeps status and trace available', async t => {
  const previous = process.env.MCP_CHATBOT_DRAFT_ENABLED;
  process.env.MCP_CHATBOT_DRAFT_ENABLED = 'false';
  try {
    const { client } = await fixture(t, ['crm:admin']);
    const names = new Set((await client.listTools()).tools.map(tool => tool.name));
    assert.equal(names.has('start_chatbot_draft_trial'), false);
    assert.equal(names.has('get_chatbot_draft_trial'), true);
    assert.equal(names.has('get_chatbot_draft_trial_trace'), true);
  } finally {
    if (previous === undefined) delete process.env.MCP_CHATBOT_DRAFT_ENABLED;
    else process.env.MCP_CHATBOT_DRAFT_ENABLED = previous;
  }
});
