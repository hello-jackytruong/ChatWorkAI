import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { setToolAuthorization } from '../src/client.ts';
import { registerOrganizationTools } from '../src/organization.ts';

async function fixture(t, scopes, crm) {
  const client = new Client({ name: 'test', version: '1' });
  const server = new McpServer({ name: 'test', version: '1' });
  const toolScopes = new Map();
  setToolAuthorization(server, { scopes: new Set(scopes), toolScopes, resourceMetadata: 'https://crm.example.test/metadata' });
  registerOrganizationTools(server, crm);
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(() => client.close());
  return { toolScopes, call: (name, args = {}) => client.callTool({ name, arguments: args }) };
}

test('organization RPCs apply distinct admin, read and write scopes at invocation', async (t) => {
  const calls = [];
  const { call, toolScopes } = await fixture(t, ['crm:read'], async (path, options) => {
    calls.push([path, options]);
    return { key: 'timeline.categories.visible', value: ['admin'] };
  });
  assert.equal(toolScopes.get('list_crm_integrations'), 'crm:admin');
  assert.equal(toolScopes.get('prepare_crm_api_key_rotation'), 'crm:admin');
  assert.equal(toolScopes.get('get_my_crm_preference'), 'crm:read');
  assert.equal(toolScopes.get('set_my_crm_preference'), 'crm:write');
  assert.equal((await call('list_crm_integrations')).isError, true);
  assert.equal((await call('set_my_crm_preference', { key: 'timeline.categories.visible', value: null })).isError, true);
  assert.deepEqual((await call('get_my_crm_preference', { key: 'timeline.categories.visible' })).structuredContent, {
    key: 'timeline.categories.visible', value: ['admin'],
  });
  assert.deepEqual(calls, [['/me/preferences/timeline.categories.visible', undefined]]);
});

test('sensitive handoffs project safe fields and never call credential issuance', async (t) => {
  const calls = [];
  const secret = 'private-fixture-secret';
  const { call } = await fixture(t, ['crm:admin', 'crm:read'], async (path) => {
    calls.push(path);
    return { configured: true, updatedAt: null, botConfigured: true, linked: false, key: secret, code: secret, settingsPath: secret };
  });
  const key = await call('prepare_crm_api_key_rotation');
  assert.deepEqual(key.structuredContent, { configured: true, updatedAt: null, status: 'requires_web', settingsPath: '/settings/dev/api' });
  const link = await call('prepare_telegram_bridge_link', { zaloAccountId: 'nick-a' });
  assert.deepEqual(link.structuredContent, {
    status: 'requires_web', settingsPath: '/settings/channels/zalo?account=nick-a', botConfigured: true, linked: false,
  });
  assert.equal(JSON.stringify([key, link]).includes(secret), false);
  assert.deepEqual(calls, ['/settings/api-key/rotation-handoff', '/telegram-bridge/nick-a/link-handoff']);
});

test('connector metadata strips arbitrary config and operation retries preserve their ID', async (t) => {
  const calls = [];
  const { call } = await fixture(t, ['crm:admin'], async (path, options) => {
    calls.push([path, options]);
    if (path === '/integrations') return [{
      id: 'int-a', type: 'zapier', name: 'Zapier', enabled: true, configured: true,
      config: { webhookUrl: 'https://example.test/secret' },
      syncLogs: [{ id: 'log-a', status: 'failed', errorMessage: 'private trace' }],
    }];
    return { id: 'log-a', status: 'failed', errorCode: 'CONNECTOR_SYNC_FAILURE', errorMessage: 'private trace' };
  });
  const list = await call('list_crm_integrations');
  assert.equal(list.isError, undefined);
  assert.equal(JSON.stringify(list).includes('private trace'), false);
  assert.equal(JSON.stringify(list).includes('webhookUrl'), false);
  assert.equal((await call('create_crm_integration', {
    type: 'telegram', operationId: 'sync-a', config: { botToken: 'secret-input' },
  })).isError, true);
  assert.equal((await call('sync_crm_integration', { integrationId: 'int-a', operationId: 'sync-a' })).isError, true);
  const sync = await call('sync_crm_integration', { integrationId: 'int-a', operationId: 'sync-a', confirm: true });
  assert.deepEqual(sync.structuredContent, { id: 'log-a', status: 'failed', errorCode: 'CONNECTOR_SYNC_FAILURE' });
  assert.deepEqual(calls, [
    ['/integrations', undefined],
    ['/integrations/int-a/sync', { method: 'POST', body: { operationId: 'sync-a' } }],
  ]);
});
