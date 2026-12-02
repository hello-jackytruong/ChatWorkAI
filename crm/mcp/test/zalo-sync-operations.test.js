import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerZaloOperationsTools } from '../src/zalo-operations.ts';

test('sync accepts a durable per-nick operation and treats transport errors as unconfirmed', async t => {
  const server = new McpServer({ name: 'fixture', version: '1' });
  const client = new Client({ name: 'fixture', version: '1' });
  const calls = [];
  registerZaloOperationsTools(server, async (path, request) => {
    calls.push([path, request]);
    if (path.includes('/lost/')) throw new Error('CRM request failed. Check its outcome before retrying.');
    return { operation: { operationId: 'job', accountId: 'nick', target: 'history', status: 'pending' } };
  });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(() => client.close());
  const args = { accountIds: ['nick', 'lost', 'nick'], target: 'history', confirm: true, idempotencyKey: 'fixture-1' };
  const started = await client.callTool({ name: 'sync_zalo_nicks', arguments: args });
  assert.deepEqual(started.structuredContent, { results: [
    { accountId: 'nick', requestStatus: 'accepted', operation: { operationId: 'job', accountId: 'nick', target: 'history', status: 'pending' } },
    { accountId: 'lost', requestStatus: 'unconfirmed', error: 'CRM request failed. Check its outcome before retrying.' },
  ] });
  const status = await client.callTool({ name: 'get_zalo_sync_operation', arguments: { accountId: 'nick', operationId: 'job' } });
  assert.equal(status.structuredContent.operation.status, 'pending');
  await client.callTool({ name: 'get_zalo_sync_operation', arguments: { accountId: 'nick', target: 'history' } });
  assert.deepEqual(calls, [
    ['/zalo-accounts/nick/sync-operations', { method: 'POST', body: { target: 'history', confirm: true, idempotencyKey: 'fixture-1' } }],
    ['/zalo-accounts/lost/sync-operations', { method: 'POST', body: { target: 'history', confirm: true, idempotencyKey: 'fixture-1' } }],
    ['/zalo-accounts/nick/sync-operations/job', undefined],
    ['/zalo-accounts/nick/sync-operations', { query: { target: 'history' } }],
  ]);
});
