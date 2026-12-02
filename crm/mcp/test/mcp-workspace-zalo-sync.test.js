import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createClient, CrmAuthorizationDenied } from '../src/client.ts';
import { registerZaloOperationsTools } from '../src/zalo-operations.ts';

async function setup(t) {
  const calls = [];
  const revokedBeforePreflight = new Set();
  const revokedBeforeDispatch = new Set();
  const key = operation => operation.url.split('/')[4];
  const crm = createClient('https://crm.example.test', async operation => {
    const nick = key(operation);
    calls.push(['exchange', nick, operation.tool, operation.method]);
    if (revokedBeforeDispatch.has(nick)) throw new CrmAuthorizationDenied('Access changed');
    return { 'X-ZaloCRM-MCP-Credential': 'fixture' };
  }, async url => {
    calls.push(['post', url.pathname.split('/')[4]]);
    return Response.json({ operation: { operationId: 'test-op' } });
  }, async operation => {
    const nick = key(operation);
    calls.push(['preflight', nick, operation.tool, operation.method]);
    if (revokedBeforePreflight.has(nick)) throw new CrmAuthorizationDenied('Access changed');
  });
  const server = new McpServer({ name: 'fixture', version: '1' });
  const client = new Client({ name: 'fixture', version: '1' });
  registerZaloOperationsTools(server, crm);
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(() => client.close());
  const sync = (accountIds, target = 'contacts') => client.callTool({ name: 'sync_zalo_nicks',
    arguments: { accountIds, target, confirm: true, idempotencyKey: 'fixture' } });
  return { calls, revokedBeforePreflight, revokedBeforeDispatch, sync };
}

test('a PAT sync with one unauthorized nick never dispatches any batch item', async t => {
  const { calls, revokedBeforePreflight, sync } = await setup(t);
  revokedBeforePreflight.add('other-nick');
  const result = await sync(['authorized-nick', 'other-nick', 'authorized-nick']);
  assert.equal(result.isError, true);
  assert.deepEqual(calls, [
    ['preflight', 'authorized-nick', 'sync_zalo_nicks', 'POST'],
    ['preflight', 'other-nick', 'sync_zalo_nicks', 'POST'],
  ]);
});

test('a PAT sync reauthorizes every item after batch preflight and rejects a changed scope', async t => {
  const { calls, revokedBeforeDispatch, sync } = await setup(t);
  revokedBeforeDispatch.add('second-nick');
  const result = await sync(['authorized-nick', 'second-nick']);
  assert.deepEqual(result.structuredContent, { results: [
    { accountId: 'authorized-nick', operation: { operationId: 'test-op' }, requestStatus: 'accepted' },
    { accountId: 'second-nick', error: 'Access changed', requestStatus: 'rejected' },
  ] });
  assert.deepEqual(calls, [
    ['preflight', 'authorized-nick', 'sync_zalo_nicks', 'POST'],
    ['preflight', 'second-nick', 'sync_zalo_nicks', 'POST'],
    ['exchange', 'authorized-nick', 'sync_zalo_nicks', 'POST'],
    ['exchange', 'second-nick', 'sync_zalo_nicks', 'POST'],
    ['post', 'authorized-nick'],
  ]);
});

test('a PAT cannot start history ingestion through the shared sync tool', async t => {
  const { calls, sync } = await setup(t);
  assert.equal((await sync(['authorized-nick'], 'history')).isError, true);
  assert.deepEqual(calls, []);
});
