import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/server.ts';

async function setup(t, scopes, respond = () => ({ ok: true })) {
  const calls = [];
  const server = createMcpServer(async (...args) => {
    calls.push(args);
    return respond(...args);
  }, { scopes: new Set(scopes), toolScopes: new Map(), resourceMetadata: 'https://crm.example.test' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'zalo-marketing-fixture', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return { client, calls, call: (name, args = {}) => client.callTool({ name, arguments: args }) };
}

test('MCP reads customer-list data and previews mapped rows without write scope', async t => {
  const { client, call, calls } = await setup(t, ['crm:read'], path => path.endsWith('/dry-run')
    ? { total: 1, valid: 1, internal: 'fixture-metadata' }
    : { total: 1, lists: [{ id: 'list-1', name: 'Fixtures', internal: 'fixture-metadata' }] });
  assert.equal((await call('list_customer_lists')).structuredContent.lists[0].internal, undefined);
  const rows = [{ phone: 'fixture-phone', name: 'Example' }];
  assert.deepEqual((await call('preview_customer_list_import', { rows })).structuredContent, { total: 1, valid: 1 });
  assert.equal((await call('preview_customer_list_import', { rows, rawText: 'extra' })).isError, true);
  assert.equal((await call('import_customer_list', { name: 'Fixtures', rows, sourceType: 'csv', confirm: true })).isError, true);
  assert.equal((await client.listTools()).tools.find(tool => tool.name === 'preview_customer_list_import').annotations.readOnlyHint, true);
  assert.deepEqual(calls[1], ['/customer-lists/dry-run', { method: 'POST', body: { rawText: undefined, rows } }]);
  assert.equal(calls.length, 2);
});

test('operation confirmation and dedicated scopes gate publish effects before REST', async t => {
  const { call, calls } = await setup(t, ['crm:read', 'crm:write']);
  assert.equal((await call('share_zalo_group_poll', { accountId: 'nick', groupId: 'g', pollId: 1 })).isError, true);
  assert.equal((await call('archive_zalo_nick', { accountId: 'nick', confirm: true })).isError, true);
  assert.equal((await call('join_zalo_group', { accountId: 'nick', linkId: 'g', confirm: true })).isError, true);
  assert.equal((await call('find_zalo_for_customer_list_entry', { listId: 'l', entryId: 'e', confirm: true })).isError, true);
  assert.deepEqual(calls, []);
});

test('reports a current scan with no duplicate request and redacts implementation details from reads', async t => {
  const { call, calls } = await setup(t, ['crm:read', 'crm:write'], (_path, options) => options?.method === 'POST'
    ? { alreadyRunning: true, scan: { id: 'scan-1', state: 'running' } }
    : { scan: { id: 'scan-1', state: 'running', error: 'fixture-internal' } });
  assert.equal((await call('start_zalo_group_scan', { accountId: 'nick', all: true, groupIds: ['g'] })).isError, true);
  assert.equal((await call('start_zalo_group_scan', { accountId: 'nick', groupIds: ['g'] })).structuredContent.alreadyRunning, true);
  assert.deepEqual((await call('get_zalo_group_scan', { accountId: 'nick', scanId: 'scan-1' })).structuredContent,
    { scan: { id: 'scan-1', state: 'running' } });
  assert.equal(calls.length, 2);
});
