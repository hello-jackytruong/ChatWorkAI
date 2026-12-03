import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createClient, createToolAttempt, mcpToolAttempt, setToolAuthorization } from '../src/client.ts';
import { registerCrmManagementTools } from '../src/crm-management.ts';

async function setup(t, scopes, respond = () => ({ ok: true })) {
  const calls = [];
  const server = new McpServer({ name: 'crm-test', version: '1' });
  const toolScopes = new Map();
  setToolAuthorization(server, { scopes: new Set(scopes), toolScopes, resourceMetadata: 'https://crm.test/meta' });
  registerCrmManagementTools(server, async (...args) => {
    calls.push(args);
    return respond(...args);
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

test('reads customer profiles through their guarded routes and minimizes list data', async t => {
  const profile = {
    id: 'profile-1', contact: { id: 'contact-1', fullName: null, phone: '0900000001', email: 'fixture@example.test' },
    company: 'Synthetic Company', cccdLast6: '001234', creditLimit: 10_000_000, cardProductId: 'card-1', cardProductName: 'Synthetic Card',
    status: 'APPROVED', activationStatus: 'PENDING', activationDueOn: '2026-12-18', submittedOn: '2026-11-18',
  };
  const counts = { SUBMITTED: 0, NEEDS_INFO: 0, APPROVED: 1, REJECTED: 0 };
  const products = { items: [{ id: 'card-1', name: 'Synthetic Card', activationDays: 30, annualFeeWaiverMonths: 12 }] };
  const { call, calls, toolScopes } = await setup(t, ['crm:read'], path => {
    if (path === '/card-products') return products;
    if (path === '/customer-profiles/search') return { items: [profile], total: 1, counts, privateMetadata: 'synthetic' };
    return profile;
  });
  const filters = { q: 'Synthetic', cccdLast6: '001234', contactId: 'contact-1', cardProductId: 'card-1', status: 'APPROVED', activationStatus: 'PENDING', page: 2, limit: 10 };
  assert.deepEqual((await call('list_customer_profiles', filters)).structuredContent, {
    items: [{ id: 'profile-1', contact: { id: 'contact-1', fullName: null }, cardProductName: 'Synthetic Card',
      status: 'APPROVED', activationStatus: 'PENDING', activationDueOn: '2026-12-18' }], total: 1, counts,
  });
  assert.deepEqual((await call('get_customer_profile', { profileId: 'profile-1' })).structuredContent, profile);
  assert.deepEqual((await call('list_card_products')).structuredContent, products);
  assert.deepEqual(calls, [
    ['/customer-profiles/search', { method: 'POST', body: filters, readOnly: true }], ['/customer-profiles/profile-1', undefined], ['/card-products', undefined],
  ]);
  for (const name of ['list_customer_profiles', 'get_customer_profile', 'list_card_products']) assert.equal(toolScopes.get(name), 'crm:read');
});

test('requires explicit confirmation and valid customer profile fields before CRM writes', async t => {
  const { call, calls, toolScopes } = await setup(t, ['crm:read', 'crm:write']);
  const create = { fullName: 'Synthetic Customer', phone: '0900000001' };
  const update = { profileId: 'profile-1', status: 'APPROVED', approvedOn: '2026-11-18', creditLimit: 10_000_000, company: null };
  const rejected = [
    ['create_customer_profile', create],
    ['create_customer_profile', { ...create, confirm: false }],
    ['create_customer_profile', { ...create, confirm: true, cccdLast6: '999999001234' }],
    ['create_customer_profile', { ...create, confirm: true, creditLimit: 100.5 }],
    ['create_customer_profile', { ...create, confirm: true, submittedOn: '2026-02-29' }],
    ['update_customer_profile', update],
    ['update_customer_profile', { ...update, confirm: false }],
    ['update_customer_profile', { profileId: 'profile-1', confirm: true }],
    ['update_customer_profile', { ...update, confirm: true, activatedOn: '2026-11-28T00:00:00Z' }],
    ['list_customer_profiles', { cccdLast6: '999999001234' }],
  ];
  for (const [name, input] of rejected) {
    const error = await call(name, input);
    assert.equal(error.isError, true, name);
    assert.ok(!JSON.stringify(error).includes('999999001234'));
  }
  assert.deepEqual(calls, []);
  assert.deepEqual((await call('create_customer_profile', { ...create, confirm: true })).structuredContent, { ok: true });
  assert.deepEqual((await call('update_customer_profile', { ...update, confirm: true })).structuredContent, { ok: true });
  const { profileId, ...fields } = update;
  assert.deepEqual(calls, [
    ['/customer-profiles', { method: 'POST', body: { ...create, confirm: true } }],
    ['/customer-profiles/' + profileId, { method: 'PATCH', body: { ...fields, confirm: true } }],
  ]);
  assert.equal(toolScopes.get('create_customer_profile'), 'crm:write');
  assert.equal(toolScopes.get('update_customer_profile'), 'crm:write');
  const readOnly = await setup(t, ['crm:read']);
  const denied = await readOnly.call('create_customer_profile', { ...create, confirm: true });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /requires the crm:write scope/);
  assert.deepEqual(readOnly.calls, []);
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
  assert.deepEqual(calls, [['/contacts/resolve-by-keys', { method: 'POST', body: { zaloUid: 'customer' }, readOnly: true }]]);
});

test('handles failures from a read-only POST as failed lookups', async () => {
  const crm = createClient('https://crm.test', 'fixture', async () => { throw new Error('offline'); });
  const path = '/customer-profiles/search';
  const attempt = createToolAttempt('list_customer_profiles');
  await assert.rejects(
    mcpToolAttempt.run(attempt, () => crm(path, { method: 'POST', body: { cccdLast6: '001234' }, readOnly: true })),
    /CRM is unreachable or the request timed out/,
  );
  assert.deepEqual(attempt.rest, [{ mutating: false, outcome: 'failed', reason: 'rest_unavailable' }]);
});
