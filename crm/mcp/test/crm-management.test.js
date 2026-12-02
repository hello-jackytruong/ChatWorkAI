import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { setToolAuthorization } from '../src/client.ts';
import { registerCrmManagementTools } from '../src/crm-management.ts';

async function setup(t, scopes) {
  const calls = [];
  const server = new McpServer({ name: 'crm-test', version: '1' });
  const toolScopes = new Map();
  setToolAuthorization(server, { scopes: new Set(scopes), toolScopes, resourceMetadata: 'https://crm.test/meta' });
  registerCrmManagementTools(server, async (...args) => {
    calls.push(args);
    return { ok: true };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'crm-test', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(() => client.close());
  return {
    call: (name, args = {}) => client.callTool({ name, arguments: args }),
    calls,
    toolScopes,
  };
}

test('uses the existing REST filters and serializes list values without changing legacy tools', async t => {
  const { call, calls } = await setup(t, ['crm:read']);
  await call('filter_crm_contacts', { statusId: 'status', hasZalo: 'false', relationshipKindAny: ['friend'], sort: 'score' });
  await call('filter_crm_inbox', { accountIds: ['nick-1', 'nick-2'], tab: 'other', limit: 25 });
  assert.deepEqual(calls, [
    ['/contacts', { query: { statusId: 'status', hasZalo: 'false', relationshipKindAny: 'friend', sort: 'score', page: 1, limit: 20 } }],
    ['/conversations', { query: { accountIds: 'nick-1,nick-2', tab: 'other', page: 1, limit: 25 } }],
  ]);
});

test('requires CRM admin scope for taxonomy mutation and explicit confirmation to delete or send', async t => {
  const restricted = await setup(t, ['crm:write']);
  assert.equal(restricted.toolScopes.get('delete_crm_status'), 'crm:admin');
  assert.equal((await restricted.call('delete_crm_status', { statusId: 's', confirm: true })).isError, true);
  const allowed = await setup(t, ['crm:admin', 'crm:write']);
  assert.equal((await allowed.call('delete_crm_status', { statusId: 's' })).isError, true);
  assert.equal((await allowed.call('send_crm_media_album', { assetIds: ['a'], conversationId: 'c' })).isError, true);
  await allowed.call('delete_crm_status', { statusId: 's', confirm: true });
  await allowed.call('send_crm_media_album', { assetIds: ['a'], conversationId: 'c', confirm: true });
  assert.deepEqual(allowed.calls, [
    ['/settings/statuses/s', { method: 'DELETE' }],
    ['/media/album/send', { method: 'POST', body: { assetIds: ['a'], conversationId: 'c' } }],
  ]);
});

test('bounds dates and bulk work before sending a request', async t => {
  const { call, calls } = await setup(t, ['crm:read', 'crm:write']);
  assert.equal((await call('filter_crm_contacts', { dateFrom: '2026-12-02', dateTo: '2025-01-02' })).isError, true);
  assert.equal((await call('save_crm_media_batch', { messageIds: Array.from({ length: 31 }, (_, i) => 'm-' + i) })).isError, true);
  assert.equal((await call('send_crm_media_album', { assetIds: ['dup', 'dup'], conversationId: 'c', confirm: true })).isError, true);
  assert.deepEqual(calls, []);
});

test('validates inline media and workbook bytes and supports an authenticated web handoff', async t => {
  let payload;
  const server = new McpServer({ name: 'crm-artifact-test', version: '1' });
  registerCrmManagementTools(server, async () => payload);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'crm-artifact-test', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(() => client.close());
  const download = () => client.callTool({ name: 'download_crm_media', arguments: { assetId: 'asset' } });
  const exportActivity = () => client.callTool({
    name: 'export_crm_contact_activity', arguments: { contactId: 'contact', from: '2026-11-01', to: '2026-11-02' },
  });
  payload = { filename: 'asset.png', mimeType: 'image/png', size: 3, data: 'YWJj', extra: 'unneeded' };
  assert.deepEqual((await download()).structuredContent, { filename: 'asset.png', mimeType: 'image/png', size: 3, data: 'YWJj' });
  payload = { ...payload, size: 2 };
  assert.equal((await download()).isError, true);
  payload = { assetId: 'asset', webPath: '/media', instruction: 'Download from Media Library.' };
  assert.equal((await download()).structuredContent.webPath, '/media');
  payload = {
    filename: 'contact-activity.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    size: 3, data: 'YWJj',
  };
  assert.equal((await exportActivity()).isError, true);
});

test('write flag keeps read-only CRM tools and suppresses new write tools', async t => {
  const previous = process.env.MCP_CRM_MANAGEMENT_WRITES_ENABLED;
  process.env.MCP_CRM_MANAGEMENT_WRITES_ENABLED = 'false';
  t.after(() => {
    if (previous === undefined) delete process.env.MCP_CRM_MANAGEMENT_WRITES_ENABLED;
    else process.env.MCP_CRM_MANAGEMENT_WRITES_ENABLED = previous;
  });
  const { toolScopes, call, calls } = await setup(t, ['crm:read', 'crm:write', 'crm:admin']);
  assert.equal(toolScopes.has('delete_crm_status'), false);
  assert.equal(toolScopes.has('send_crm_media_album'), false);
  assert.equal(toolScopes.get('resolve_crm_contact'), 'crm:read');
  await call('resolve_crm_contact', { zaloUid: 'customer' });
  assert.deepEqual(calls, [['/contacts/resolve-by-keys', { method: 'POST', body: { zaloUid: 'customer' } }]]);
});
