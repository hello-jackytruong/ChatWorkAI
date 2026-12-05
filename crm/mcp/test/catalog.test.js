import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/server.ts';
import { chatbotServer } from '../src/chatbot.ts';

const existingTools = new Set(`add_contact_note add_group_deputy add_group_members add_message_reaction assign_contact_tag assign_friend_tag block_group_member create_appointment create_group create_group_poll create_tag edit_message forward_message get_contact get_conversation get_group_details get_group_invite_link get_group_poll list_appointments list_blocked_group_members list_contact_notes list_contact_statuses list_contact_tags list_conversation_messages list_conversations list_friend_tags list_group_members list_group_polls list_groups list_live_zalo_friends list_pending_group_members list_tags list_zalo_accounts list_zalo_friends lock_group_poll lookup_zalo_user_by_phone mark_conversation_read open_direct_conversation open_group_conversation pin_conversation recall_message remove_contact_tag remove_friend_tag remove_group_deputy remove_group_members remove_message_reaction remove_zalo_message_reaction rename_group review_pending_group_members search_contacts search_stickers send_attachments send_contact_card send_link send_message send_sticker set_group_invite_link_enabled transfer_group_ownership unblock_group_member unpin_conversation update_appointment update_appointment_status update_contact_status update_group_settings vote_group_poll`.split(' '));

async function connect(t, server) {
  const client = new Client({ name: 'catalog-test', version: '1' });
  const [transport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(transport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

test('preserves the 65 established HTTP tool contracts with optional idempotency keys on sends', async (t) => {
  const client = await connect(t, createMcpServer(async () => ({}), {
    scopes: new Set(['crm:read', 'crm:write', 'group:admin']),
    toolScopes: new Map(),
    resourceMetadata: 'https://crm.example.test',
    uploadDirectory: '/not-used',
  }));
  const { tools } = await client.listTools();
  const baseline = tools.filter(tool => existingTools.has(tool.name)).sort((a, b) => a.name.localeCompare(b.name));
  assert.equal(baseline.length, 65);
  const previousSendDescriptions = {
    send_attachments: 'Send local images, video or documents. Group caption mentions require one JPEG, PNG or WebP image.',
    send_contact_card: 'Send a contact card using the contact’s Zalo UID.',
    send_link: 'Send an HTTP(S) link as a Zalo message.',
    send_message: 'Send text or reply to a message. Use a unique echoId per intended message and reuse it when checking a retry.',
    send_sticker: 'Send a Zalo sticker using its sticker ID.',
  };
  for (const tool of baseline) {
    if (!Object.hasOwn(previousSendDescriptions, tool.name)) continue;
    assert.match(tool.description, /^(Send|Share) /);
    if (tool.name !== 'send_message') {
      assert.equal(tool.inputSchema.properties.idempotencyKey?.type, 'string');
      assert.ok(!tool.inputSchema.required?.includes('idempotencyKey'));
      delete tool.inputSchema.properties.idempotencyKey;
    }
    tool.description = previousSendDescriptions[tool.name];
  }
  assert.equal(createHash('sha256').update(JSON.stringify(baseline)).digest('hex'),
    '75e49c878119b655d4b351accc6b5a1840cd26d1fe2b62ec5b882bbbe3328836');
});

test('a chatbot run grant cannot discover or invoke general tools', async (t) => {
  const client = await connect(t, chatbotServer({
    tools: ['add_contact_note', 'create_appointment', 'list_zalo_accounts', 'get_ai_config'],
    execute: async () => ({ saved: true }),
  }, async () => ({})));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['add_contact_note', 'create_appointment']);
  const denied = await client.callTool({ name: 'list_zalo_accounts', arguments: {} });
  assert.equal(denied.isError, true);
});

test('discovers exactly five customer profile tools with the existing CRM runtime flags', async t => {
  const flags = ['MCP_CRM_MANAGEMENT_ENABLED', 'MCP_CRM_MANAGEMENT_WRITES_ENABLED'];
  const original = Object.fromEntries(flags.map(flag => [flag, process.env[flag]]));
  t.after(() => {
    for (const flag of flags) {
      if (original[flag] === undefined) delete process.env[flag];
      else process.env[flag] = original[flag];
    }
  });
  for (const flag of flags) delete process.env[flag];
  async function list(allowedTools) {
    const client = await connect(t, createMcpServer(async () => ({}), {
      scopes: new Set(['crm:read', 'crm:write']), toolScopes: new Map(), resourceMetadata: '', allowedTools,
    }));
    const tools = [];
    let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      tools.push(...page.tools.filter(tool => /customer_profile|card_product/.test(tool.name)));
      cursor = page.nextCursor;
    } while (cursor);
    return new Map(tools.map(tool => [tool.name, tool]));
  }
  const reads = ['get_customer_profile', 'list_card_products', 'list_customer_profiles'];
  const writes = ['create_customer_profile', 'update_customer_profile'];
  const defaults = await list();
  assert.deepEqual([...defaults.keys()].sort(), [...reads, ...writes].sort());
  for (const name of reads) assert.equal(defaults.get(name).annotations.readOnlyHint, true, name);
  for (const name of writes) {
    const tool = defaults.get(name);
    assert.equal(tool.annotations.readOnlyHint, false, name);
    assert.ok(!('confirm' in tool.inputSchema.properties), name);
    for (const oldField of ['approvedOn', 'activatedOn', 'cccdLast6', 'spendingStatus', 'company']) {
      assert.ok(!(oldField in tool.inputSchema.properties), name + ' advertises ' + oldField);
    }
    assert.ok('issuedOn' in tool.inputSchema.properties, name);
  }
  assert.deepEqual([...(await list(new Set(['get_customer_profile']))).keys()], ['get_customer_profile']);
  assert.equal((await list(new Set(['search_contacts']))).size, 0);
  process.env.MCP_CRM_MANAGEMENT_WRITES_ENABLED = 'false';
  assert.deepEqual([...(await list()).keys()].sort(), reads);
  process.env.MCP_CRM_MANAGEMENT_ENABLED = 'false';
  assert.equal((await list()).size, 0);
});

test('expanded tool families default on and can be rolled back independently', async t => {
  const representatives = {
    MCP_CHATBOT_ADMIN_ENABLED: 'list_chatbot_bots',
    MCP_CHATBOT_DRAFT_ENABLED: 'start_chatbot_draft_trial',
    MCP_ORGANIZATION_ENABLED: 'get_crm_organization',
    MCP_CRM_MANAGEMENT_ENABLED: 'filter_crm_contacts',
    MCP_ZALO_OPERATIONS_ENABLED: 'get_zalo_sync_operation',
    MCP_MARKETING_ENABLED: 'list_customer_lists',
  };
  const flags = Object.keys(representatives);
  const original = Object.fromEntries(flags.map(flag => [flag, process.env[flag]]));
  t.after(() => {
    for (const flag of flags) {
      if (original[flag] === undefined) delete process.env[flag];
      else process.env[flag] = original[flag];
    }
  });
  for (const flag of flags) delete process.env[flag];
  async function list() {
    const client = await connect(t, createMcpServer(async () => ({})));
    const names = [];
    let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      names.push(...page.tools.map(tool => tool.name));
      cursor = page.nextCursor;
    } while (cursor);
    return new Set(names);
  }
  const defaults = await list();
  for (const name of Object.values(representatives)) assert.ok(defaults.has(name), name);
  for (const flag of flags) {
    process.env[flag] = ' fAlSe ';
    const disabled = await list();
    delete process.env[flag];
    assert.equal(disabled.has(representatives[flag]), false, flag);
    assert.ok(disabled.has('search_contacts'), flag);
    if (flag === 'MCP_CHATBOT_DRAFT_ENABLED') assert.ok(disabled.has('get_chatbot_draft_trial'));
    if (flag !== 'MCP_MARKETING_ENABLED') assert.ok(disabled.has('list_customer_lists'));
  }
});
