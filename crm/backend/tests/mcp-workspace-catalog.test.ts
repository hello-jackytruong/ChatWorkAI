import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { availablePatOperations, legacyPatOperationGrants, patAllowsOperation, patOperationGrant,
  patScopes, patToolGroups, publicPatCatalog } from '../src/modules/mcp-auth/token-catalog.js';
import { getMcpOperation } from '../src/modules/mcp-auth/operation-policy.js';
import { isMcpPatInboxEnabled } from '../src/config/features.js';

const sdk = createRequire(new URL('../../mcp/package.json', import.meta.url));
const sessionOnlyRoutes = new Set([
  'GET /api/v1/profile', 'GET /api/v1/organization', 'GET /api/v1/me/preferences', 'GET /api/v1/me/preferences/:id',
  'PATCH /api/v1/me/profile', 'POST /api/v1/me/avatar', 'PUT /api/v1/me/preferences/:id', 'DELETE /api/v1/me/preferences/:id',
]);
const customerProfileOperations = new Map([
  ['list_customer_profiles', 'POST /api/v1/customer-profiles/search'],
  ['get_customer_profile', 'GET /api/v1/customer-profiles/:id'],
  ['list_card_products', 'GET /api/v1/card-products'],
  ['create_customer_profile', 'POST /api/v1/customer-profiles'],
  ['update_customer_profile', 'PATCH /api/v1/customer-profiles/:id'],
]);

it('classifies the complete PAT catalog and cross-checks its callable routes against the MCP registry', async () => {
  const { createMcpServer } = await import('../../mcp/src/server.ts');
  const { Client } = sdk('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = sdk('@modelcontextprotocol/sdk/inMemory.js');
  const toolScopes = new Map();
  const files = await import('node:fs/promises');
  const dir = await files.mkdtemp('/tmp/zcrm-catalog-');
  const server = createMcpServer(async () => { throw new Error('Discovery must not call a CRM tool'); }, {
    scopes: new Set(patScopes), toolScopes, resourceMetadata: '', uploadDirectory: dir,
  });
  const client = new Client({ name: 'mcp-catalog-fixture', version: '1' });
  const [clientPort, serverPort] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverPort);
    await client.connect(clientPort);
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      names.push(...page.tools.map((tool: { name: string }) => tool.name));
      cursor = page.nextCursor;
    } while (cursor);
    expect(names).toHaveLength(436);
    expect(new Set(names).size).toBe(names.length);
    expect(createHash('sha256').update(names.sort().filter(name => !customerProfileOperations.has(name)).join('\n')).digest('hex'))
      .toBe('317d08eb91402b8baff894859c625efd54a9d0547a1a465e4b362bd06f39fdb8');
    const catalog = publicPatCatalog();
    const definitions = patToolGroups.flatMap(group => group.tools);
    expect(new Set(patToolGroups.map(group => group.id)).size).toBe(patToolGroups.length);
    for (const group of patToolGroups) {
      for (const tool of group.tools.filter(tool => !tool.webPath)) {
        expect(Boolean(tool.nick), tool.name).toBe(Boolean(group.accountBound));
      }
    }
    for (const [rollout, count] of [['assistant', 85], ['organization', 194], ['zalo', 89]] as const) {
      expect(patToolGroups.filter(group => group.rollout === rollout).flatMap(group => group.tools), rollout).toHaveLength(count);
    }
    expect(new Set(definitions.map(tool => tool.name)).size).toBe(definitions.length);
    expect(definitions.map(tool => tool.name).sort()).toEqual(names);
    const added = patToolGroups.filter(group => group.rollout === 'inbox').flatMap(group => group.tools);
    expect(added.map(tool => tool.name).sort()).toEqual(
      'add_message_reaction assign_contact_tag assign_friend_tag create_tag delete_saved_report edit_message forward_message get_zalo_health_summary get_zalo_org_sdk_limits list_appointments list_contact_tags list_conversation_messages list_conversations list_friend_tags list_tags list_zalo_account_health mark_conversation_read open_direct_conversation pin_conversation recall_message remove_message_reaction remove_zalo_message_reaction search_contacts search_stickers send_contact_card unpin_conversation'.split(' '));
    const inboxGroupIds = new Set(patToolGroups.filter(group => group.rollout === 'inbox').map(group => group.id));
    expect(catalog.filter(group => inboxGroupIds.has(group.id)).flatMap(group => group.tools.filter(tool => tool.reason === 'web_only')).map(tool => tool.name).sort())
      .toEqual('add_message_reaction forward_message pin_conversation recall_message remove_message_reaction remove_zalo_message_reaction unpin_conversation'.split(' '));
    for (const definition of definitions) {
      expect(toolScopes.get(definition.name), definition.name).toBe(definition.scope);
      if (definition.webPath) {
        expect(definition.webPath).toMatch(/^\/(?!\/)/);
        expect(availablePatOperations(definition.name)).toEqual([]);
        for (const operation of definition.operations) {
          expect(patAllowsOperation({ tools: [definition.name], zaloAccountIds: definition.nick ? ['fixture'] : [],
            operationGrants: [patOperationGrant(definition.name, operation)] }, operation, definition.name,
          operation.split(' ')[1]!.replaceAll(':id', 'fixture')), definition.name).toBe(false);
        }
        continue;
      }
      expect(definition.operations.length, definition.name).toBeGreaterThan(0);
      expect(Boolean(definition.grants.length || definition.anyGrant?.length || definition.organizationAdmin ||
        definition.operations.every(operation => sessionOnlyRoutes.has(operation))), definition.name).toBe(true);
      for (const operation of definition.operations) {
        const [method, path] = operation.split(' ');
        const url = path!.replaceAll(':id', 'fixture');
        const rule = getMcpOperation({ method, url });
        expect(rule?.path, definition.name + ' ' + operation).toBe(path);
        expect(rule?.scope, definition.name + ' ' + operation).toBe(definition.scope);
        const scope = { tools: [definition.name], zaloAccountIds: definition.nick ? ['fixture'] : [],
          operationGrants: [patOperationGrant(definition.name, operation)] };
        expect(patAllowsOperation(scope, operation, definition.name, url), definition.name).toBe(true);
        expect(patAllowsOperation({ ...scope, operationGrants: [] }, operation, definition.name, url)).toBe(false);
      }
      expect(availablePatOperations(definition.name), definition.name).toEqual(definition.operations);
    }

    for (const flag of ['INBOX', 'ASSISTANT', 'ORGANIZATION', 'ZALO']) vi.stubEnv('MCP_PAT_' + flag + '_ENABLED', 'false');
    const disabled = publicPatCatalog().filter(group => group.toolCount > 0);
    expect(disabled).toHaveLength(11);
    expect(disabled.reduce((sum, group) => sum + group.toolCount, 0)).toBe(42);
  } finally {
    vi.unstubAllEnvs();
    await client.close();
    await server.close();
    await files.rm(dir, { recursive: true, force: true });
  }
});

it('requires paired PAT grants for the five customer profile operations and follows the CRM flags', () => {
  const catalog = publicPatCatalog().filter(group => group.id.startsWith('customer-card-profiles-'));
  expect(catalog.map(group => group.id)).toEqual(['customer-card-profiles-read', 'customer-card-profiles-write']);
  expect(new Set(catalog.flatMap(group => group.tools.map(tool => tool.name)))).toEqual(new Set(customerProfileOperations.keys()));
  expect(catalog.every(group => !group.requiresAccountRestriction)).toBe(true);
  const tools = catalog.flatMap(group => group.tools);
  expect(tools.find(tool => tool.name === 'create_customer_profile')).toMatchObject({
    requiredGrants: ['contact.access'], anyGrants: ['contact.create', 'contact.edit'],
  });
  expect(tools.find(tool => tool.name === 'update_customer_profile')?.requiredGrants).toEqual(['contact.access', 'contact.edit']);
  for (const [name, operation] of customerProfileOperations) {
    const url = operation.split(' ')[1]!.replace(':id', 'fixture');
    const grants = { tools: [name], operationGrants: [patOperationGrant(name, operation)], zaloAccountIds: [] };
    expect(availablePatOperations(name)).toEqual([operation]);
    expect(patAllowsOperation(grants, operation, name, url)).toBe(true);
    expect(patAllowsOperation({ ...grants, tools: ['get_contact'] }, operation, name, url)).toBe(false);
    expect(patAllowsOperation({ ...grants, operationGrants: [] }, operation, name, url)).toBe(false);
    expect(patAllowsOperation({ ...grants, zaloAccountIds: ['test-nick'] }, operation, name, url)).toBe(false);
  }
  expect(legacyPatOperationGrants([...customerProfileOperations.keys()], [...customerProfileOperations.values()])).toEqual([]);
  expect(getMcpOperation({ method: 'DELETE', url: '/api/v1/customer-profiles/fixture' })).toBeUndefined();
  expect(getMcpOperation({ method: 'POST', url: '/api/v1/card-products' })).toBeUndefined();
  try {
    vi.stubEnv('MCP_CRM_MANAGEMENT_WRITES_ENABLED', 'false');
    for (const [name, operation] of customerProfileOperations) {
      expect(availablePatOperations(name)).toEqual(operation.startsWith('GET ') || name === 'list_customer_profiles' ? [operation] : []);
    }
    vi.stubEnv('MCP_CRM_MANAGEMENT_ENABLED', 'false');
    for (const name of customerProfileOperations.keys()) expect(availablePatOperations(name)).toEqual([]);
    vi.stubEnv('MCP_CRM_MANAGEMENT_ENABLED', 'true');
    vi.stubEnv('MCP_CRM_MANAGEMENT_WRITES_ENABLED', 'true');
    vi.stubEnv('MCP_PAT_ORGANIZATION_ENABLED', 'false');
    for (const name of customerProfileOperations.keys()) expect(availablePatOperations(name)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('keeps legacy grants frozen and binds an explicit capability to its own route', () => {
  const health = 'GET /api/v1/zalo-accounts/health/:id';
  const sdk = health + '/sdk-limits';
  const digest = 'DELETE /api/v1/saved-reports/:id';
  expect(legacyPatOperationGrants(['get_zalo_account_health', 'delete_saved_report'], [health, sdk, digest]))
    .toEqual([patOperationGrant('get_zalo_account_health', health)]);
  const scope = { zaloAccountIds: ['test-nick'], tools: ['get_zalo_account_health', 'get_zalo_account_sdk_limits'],
    operationGrants: [patOperationGrant('get_zalo_account_health', health)] };
  expect(patAllowsOperation(scope, health, 'get_zalo_account_health', '/api/v1/zalo-accounts/health/test-nick')).toBe(true);
  expect(patAllowsOperation(scope, sdk, 'get_zalo_account_sdk_limits', '/api/v1/zalo-accounts/health/test-nick/sdk-limits')).toBe(false);
  expect(patAllowsOperation(scope, health, 'get_zalo_account_sdk_limits', '/api/v1/zalo-accounts/health/test-nick')).toBe(false);
  expect(patAllowsOperation(scope, health, 'get_zalo_account_health', '/api/v1/zalo-accounts/health/other-nick')).toBe(false);
});

it('keeps PAT availability consistent with report and nick-health runtime flags', () => {
  expect(isMcpPatInboxEnabled({})).toBe(true);
  expect(isMcpPatInboxEnabled({ MCP_PAT_INBOX_ENABLED: 'invalid' })).toBe(false);
  expect(isMcpPatInboxEnabled({ MCP_PAT_INBOX_ENABLED: 'true' })).toBe(true);
  vi.stubEnv('MCP_REPORTS_ENABLED', 'false');
  vi.stubEnv('MCP_ZALO_HEALTH_ENABLED', 'false');
  try {
    for (const name of ['get_crm_report', 'delete_saved_report', 'get_zalo_account_health', 'get_zalo_health_summary']) {
      expect(availablePatOperations(name), name).toEqual([]);
      expect(publicPatCatalog().flatMap(group => group.tools).find(tool => tool.name === name)?.available).toBe(false);
    }
    expect(availablePatOperations('search_contacts')).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('stops issuing and executing new chatbot jobs when runtime is off while preserving history reads', () => {
  vi.stubEnv('MCP_CHATBOT_REPLAY_ENABLED', 'false');
  try {
    expect(availablePatOperations('start_chatbot_replay')).toEqual([]);
    expect(availablePatOperations('run_chatbot_case')).toEqual([]);
    expect(availablePatOperations('get_chatbot_replay_operation')).toHaveLength(1);
    expect(availablePatOperations('start_chatbot_draft_trial')).toHaveLength(1);
    vi.stubEnv('CHATBOT_ENABLED', 'false');
    expect(availablePatOperations('start_chatbot_draft_trial')).toEqual([]);
    expect(availablePatOperations('enable_chatbot_bot')).toEqual([]);
    expect(availablePatOperations('disable_chatbot_bot')).toHaveLength(1);
    expect(availablePatOperations('get_chatbot_trace')).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
  }
});
