import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { setToolAuthorization } from '../src/client.ts';
import { registerInternalAiTools } from '../src/internal-ai.ts';

async function fixture(t, scopes, crm) {
  const server = new McpServer({ name: 'fixture', version: '1.0.0' });
  const toolScopes = new Map();
  setToolAuthorization(server, { scopes: new Set(scopes), toolScopes, resourceMetadata: 'https://crm.example.test/metadata' });
  registerInternalAiTools(server, crm);
  const client = new Client({ name: 'fixture', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(() => client.close());
  return { client, toolScopes };
}

const adminTools = ['list_ai_providers', 'list_ai_provider_models', 'get_ai_config', 'update_ai_config', 'get_ai_usage', 'get_ai_assistant_config', 'update_ai_assistant_config'];
const writeTools = ['suggest_ai_reply', 'summarize_ai_conversation', 'analyze_ai_sentiment', 'draft_ai_sales_handoff', 'format_ai_rich_text', 'apply_ai_suggestion'];

test('internal AI tools use Settings admin scope and treat model operations as writes', async (t) => {
  let requested = 0;
  const { client, toolScopes } = await fixture(t, ['crm:read'], async () => { requested++; });
  const { tools } = await client.listTools();
  assert.deepEqual(new Set(tools.map(({ name }) => name)), new Set([...adminTools, ...writeTools]));
  for (const name of adminTools) assert.equal(toolScopes.get(name), 'crm:admin');
  for (const name of writeTools) {
    assert.equal(toolScopes.get(name), 'crm:write');
    assert.equal(tools.find((tool) => tool.name === name).annotations.readOnlyHint, false);
  }
  for (const [name, args] of [['get_ai_config', {}], ['suggest_ai_reply', { conversationId: 'c' }]]) {
    assert.equal((await client.callTool({ name, arguments: args })).isError, true);
  }
  assert.equal(requested, 0);
});

test('internal AI projects credential status, preserves patches, and routes actions exactly once', async (t) => {
  const calls = [];
  const secret = 'credential-fragment';
  const reply = {
    '/ai/providers': [{ id: 'openai', name: 'OpenAI', hasKey: true, keyMask: secret, baseUrl: 'https://private-origin.example.test' }],
    '/ai/providers/openai/models': { models: [], error: secret, code: 'AI_PROVIDER_UNAVAILABLE' },
    '/ai/suggest': { content: 'suggested', confidence: 0.8 },
    '/ai/config': { provider: 'openai', model: 'gpt-4o', enabled: false, maxDaily: 20 },
    '/ai/assistant-config': { ok: true, aiAssistantEnabled: true },
  };
  const { client } = await fixture(t, ['crm:admin', 'crm:write'], async (path, options) => {
    calls.push([path, options]);
    return reply[path] ?? { ok: true };
  });
  const run = (name, args = {}) => client.callTool({ name, arguments: args });
  const listed = await run('list_ai_providers');
  assert.equal(JSON.stringify(listed).includes(secret), false);
  assert.equal(JSON.stringify(listed).includes('private-origin'), false);
  assert.deepEqual(listed.structuredContent.providers, [{ id: 'openai', name: 'OpenAI', configured: true }]);
  const models = await run('list_ai_provider_models', { provider: 'openai' });
  assert.equal(JSON.stringify(models).includes(secret), false);
  assert.equal(models.structuredContent.code, 'AI_PROVIDER_UNAVAILABLE');
  const bad = await run('update_ai_config', { apiKey: secret, baseUrl: 'https://other.example.test' });
  assert.equal(bad.isError, true);
  await run('update_ai_config', { maxDaily: 20, enabled: false });
  await run('update_ai_assistant_config', { aiAssistantPromptTemplate: null, aiAssistantSkipNoisePattern: '' });
  assert.deepEqual((await run('suggest_ai_reply', { conversationId: 'c' })).structuredContent, reply['/ai/suggest']);
  await run('summarize_ai_conversation', { conversationId: 'c' });
  await run('analyze_ai_sentiment', { conversationId: 'c' });
  await run('draft_ai_sales_handoff', { contactId: 'k', targetUserId: 'u', targetZaloAccountId: 'a' });
  await run('format_ai_rich_text', { text: 'Hello' });
  await run('apply_ai_suggestion', { contactId: 'k', messageId: 'm', acceptedFields: [{ field: 'occupation', value: 'Engineer' }] });
  assert.deepEqual(calls, [
    ['/ai/providers', undefined], ['/ai/providers/openai/models', undefined],
    ['/ai/config', { method: 'PUT', body: { maxDaily: 20, enabled: false } }],
    ['/ai/assistant-config', { method: 'PUT', body: { aiAssistantPromptTemplate: null, aiAssistantSkipNoisePattern: '' } }],
    ['/ai/suggest', { method: 'POST', body: { conversationId: 'c' } }],
    ['/ai/summarize/c', { method: 'POST' }], ['/ai/sentiment/c', { method: 'POST' }],
    ['/ai/sales-handoff-message', { method: 'POST', body: { contactId: 'k', targetUserId: 'u', targetZaloAccountId: 'a' } }],
    ['/ai/format-rich', { method: 'POST', body: { text: 'Hello' } }],
    ['/contacts/k/apply-ai-suggestion', { method: 'PATCH', body: { messageId: 'm', acceptedFields: [{ field: 'occupation', value: 'Engineer' }] } }],
  ]);
});
