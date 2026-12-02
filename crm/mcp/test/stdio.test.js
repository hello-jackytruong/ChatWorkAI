import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const messageText = 'Chào Lan, lịch hẹn lúc 9h thứ Hai. '.repeat(40);
const contactPage = {
  contacts: [{ id: 'k', fullName: 'Lan', crmName: 'Chị Lan', phone: '0901234567', status: 'new', statusId: null,
    hasZalo: null, displayHasZalo: true,
    displayStatus: { id: 's', name: 'Đang tư vấn', color: '#abcabc', order: 2 }, avatarUrl: 'https://example.test/avatar.png',
    friends: [{ id: 'f', zaloUidInNick: '123', zaloAccountId: 'a', lastInboundPreview: '▒▒▒▒' }],
    lastInboundPreview: '▒▒▒▒', redacted: true }],
  total: 2, page: 1, limit: 1,
};
const conversationPage = {
  conversations: [{ id: 'c', contactId: 'k', zaloAccountId: 'a', threadType: 'user', externalThreadId: '123',
    unreadCount: 3, isReplied: false, redacted: true, lastMessageContent: '▒▒▒▒', pins: [{ id: 'pin' }],
    contact: { id: 'k', fullName: 'Lan', avatarUrl: 'https://example.test/avatar.png' },
    zaloAccount: { id: 'a', displayName: 'Sale', ownerUserId: 'owner' },
    friendship: { id: 'f', aliasInNick: 'Lan A', relationshipKind: 'friend', totalInbound: 8 },
    messages: [{ id: 'm', content: '▒▒▒▒', redacted: true, senderName: null }] }],
  total: 1, page: 1, limit: 20,
};
const messagePage = {
  messages: [
    { id: 'm', content: '▒▒▒▒', redacted: true, senderUid: null, senderResolved: null, attachments: [],
      originalContent: '▒▒▒▒' },
    { id: 'm2', zaloMsgId: '42', content: messageText, originalContent: 'Giờ cũ', senderType: 'self',
      seenAt: '2026-11-30T08:30:00Z', quote: { content: 'Hẹn mấy giờ?' },
      attachments: [{ url: 'https://example.test/details.pdf' }], mentions: [{ uid: '123', text: '@Lan' }],
      metadata: { sendStatus: 'failed', failReason: 'Kết nối gián đoạn', failCode: 'DISCONNECTED', internalTrace: 'message trace',
        sender: { kind: 'user_crm', name: 'Sale', avatar: 'https://example.test/avatar.png' } },
      reactions: [{ emoji: '👍', reactorId: 'a', reactorName: 'Sale', reactorSource: 'crm', reactorAvatar: 'https://example.test/avatar.png' }] },
  ],
  total: 4, page: 1, limit: 20,
};

test('MCP stdio tools map scoped REST requests and preserve errors', async (t) => {
  const requests = [];
  const authorizations = [];
  const uploads = await mkdtemp(join(tmpdir(), 'zalocrm-mcp-'));
  t.after(() => rm(uploads, { recursive: true, force: true }));
  await writeFile(join(uploads, 'sample.pdf'), '%PDF-fixture');
  await writeFile(join(uploads, 'sample.png'), 'PNG-fixture');
  await symlink(import.meta.filename, join(uploads, 'external.pdf'));
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (req.url === '/api/v1/mcp/stdio/authorize') {
      assert.equal(req.headers.authorization, 'Bearer fixture-token');
      authorizations.push(JSON.parse(body));
      if (JSON.parse(body).url.includes('/no-mcp-grant/')) {
        res.statusCode = 403;
        res.end(JSON.stringify({ code: 'RBAC_FORBIDDEN' }));
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ credential: 'fixture-credential' }));
      return;
    }
    requests.push({
      method: req.method, url: req.url, token: req.headers.authorization,
      type: req.headers['content-type'], body,
    });
    res.setHeader('content-type', 'application/json');
    if (req.url.includes('/denied/')) {
      res.statusCode = 403;
      res.end(JSON.stringify({ error: 'Forbidden' }));
      return;
    }
    const fixtures = {
      '/api/v1/zalo-sticker-list?keyword=vui+v%E1%BA%BB': {
        stickers: [{ id: 44, catId: 12, type: 1, staticUrl: 'https://example.test/s.webp' }],
      },
      '/api/v1/conversations/ensure-by-uid': { conversationId: 'new-chat', created: true },
      '/api/v1/friends/f/ensure-conversation': { conversationId: 'old-chat', created: false },
      '/api/v1/zalo-accounts/a/friends/lookup-by-phone': { found: true, uid: '123' },
      '/api/v1/zalo-accounts/a/friends': { data: [{ userId: '123', displayName: 'Lan' }] },
      '/api/v1/contacts?page=1&limit=1&search=Lan': contactPage,
      '/api/v1/conversations?page=1&limit=20': conversationPage,
      '/api/v1/conversations/c/messages?page=1&limit=20': messagePage,
      '/api/v1/conversations/empty/messages?page=1&limit=20': { messages: [], total: 0, page: 1, limit: 20 },
      '/api/v1/conversations/c?page=1&limit=20': { threadType: 'group' },
      '/api/v1/conversations/c': { threadType: 'group', zaloAccountId: 'a', externalThreadId: 'g' },
      '/api/v1/zalo-accounts/a/groups/g/members': { members: [{ uid: '123' }] },
      '/api/v1/zalo-accounts/a/groups': { group: { groupId: 'g', errorMembers: ['v'] } },
      '/api/v1/zalo-accounts/a/groups/g/ensure-conversation': { conversationId: 'c' },
    };
    if (req.method === 'POST' && req.url.endsWith('/messages')) {
      const message = JSON.parse(requests.at(-1).body);
      if (message.echoId === 'failed') {
        res.end(JSON.stringify({ metadata: { sendStatus: 'failed' } }));
        return;
      }
      if (message.mentions?.some(({ uid }) => uid === '456')) {
        res.statusCode = 503;
        res.end(JSON.stringify({ code: 'ROSTER_UNAVAILABLE', error: 'Group membership could not be verified' }));
        return;
      }
    }
    res.end(JSON.stringify(fixtures[req.url] ?? { ok: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const client = new Client({ name: 'integration-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL('../src/index.ts', import.meta.url).pathname],
    env: {
      ZALOCRM_URL: 'http://127.0.0.1:' + server.address().port,
      ZALOCRM_TOKEN: 'fixture-token',
      ZALOCRM_UPLOAD_DIR: uploads,
      MCP_REPORTS_ENABLED: 'false',
      MCP_ZALO_HEALTH_ENABLED: 'false',
      MCP_INTERNAL_AI_ENABLED: 'false',
      MCP_CHATBOT_HISTORY_ENABLED: 'false',
      MCP_CHATBOT_ADMIN_ENABLED: 'false',
      MCP_ORGANIZATION_ENABLED: 'false',
      MCP_CRM_MANAGEMENT_ENABLED: 'false',
      MCP_ZALO_OPERATIONS_ENABLED: 'false',
      MCP_MARKETING_ENABLED: 'false',
    },
  });
  t.after(() => client.close());
  await client.connect(transport);
  const names = (await client.listTools()).tools.map(({ name }) => name);
  const call = (name, args) => client.callTool({ name, arguments: args });
  const cases = [
    ['get_contact', { contactId: 'k' }, 'GET', '/api/v1/contacts/k'],
    ['list_contact_notes', { contactId: 'k' }, 'GET', '/api/v1/contacts/k/notes'],
    ['add_contact_note', { contactId: 'k', body: 'Đã tư vấn' }, 'POST', '/api/v1/contacts/k/notes'],
    ['list_contact_statuses', {}, 'GET', '/api/v1/settings/statuses'],
    ['update_contact_status', { contactId: 'k', statusId: 's' }, 'PUT', '/api/v1/contacts/k'],
    ['create_appointment', { contactId: 'k', appointmentDate: '2026-12-01' }, 'POST', '/api/v1/appointments'],
    ['update_appointment', { appointmentId: 'at', appointmentTime: '09:30' }, 'PUT', '/api/v1/appointments/at'],
    ['update_appointment_status', { appointmentId: 'at', status: 'completed' }, 'PATCH', '/api/v1/appointments/at/status'],
    ['remove_contact_tag', { contactId: 'k', tagId: 't' }, 'DELETE', '/api/v1/contacts/k/crm-tags/t'],
    ['remove_friend_tag', { friendId: 'f', tagId: 't' }, 'DELETE', '/api/v1/friends/f/tags/t'],
    ['mark_conversation_read', { conversationId: 'c' }, 'POST', '/api/v1/conversations/c/mark-read'],
    ['forward_message', { conversationId: 'c', messageId: 'm', targetConversationIds: ['d', 'd'] }, 'POST', '/api/v1/conversations/c/forward'],
    ['edit_message', { conversationId: 'c', messageId: 'm', content: 'edited' }, 'POST', '/api/v1/conversations/c/messages/m/edit'],
    ['recall_message', { conversationId: 'c', messageId: 'm' }, 'POST', '/api/v1/conversations/c/messages/m/undo'],
    ['pin_conversation', { conversationId: 'c' }, 'POST', '/api/v1/conversations/c/pin'],
    ['unpin_conversation', { conversationId: 'c' }, 'POST', '/api/v1/conversations/c/unpin'],
    ['remove_zalo_message_reaction', { conversationId: 'c', messageId: 'm' }, 'DELETE', '/api/v1/conversations/c/reactions'],
    ['get_group_invite_link', { accountId: 'a', groupId: 'g' }, 'GET', '/api/v1/zalo-accounts/a/groups/g/link'],
    ['set_group_invite_link_enabled', { accountId: 'a', groupId: 'g', enabled: false }, 'POST', '/api/v1/zalo-accounts/a/groups/g/link/disable'],
    ['list_pending_group_members', { accountId: 'a', groupId: 'g' }, 'GET', '/api/v1/zalo-accounts/a/groups/g/pending'],
    ['review_pending_group_members', { accountId: 'a', groupId: 'g', userIds: ['123'], decision: 'reject' }, 'POST', '/api/v1/zalo-accounts/a/groups/g/pending/review'],
    ['list_blocked_group_members', { accountId: 'a', groupId: 'g' }, 'GET', '/api/v1/zalo-accounts/a/groups/g/blocked'],
    ['block_group_member', { accountId: 'a', groupId: 'g', userId: '123' }, 'POST', '/api/v1/zalo-accounts/a/groups/g/block'],
    ['unblock_group_member', { accountId: 'a', groupId: 'g', userId: '123' }, 'DELETE', '/api/v1/zalo-accounts/a/groups/g/block/123'],
    ['update_group_settings', { accountId: 'a', groupId: 'g', settings: {
      blockName: true, signAdminMsg: false, setTopicOnly: false, enableMsgHistory: true, joinAppr: true,
      lockCreatePost: false, lockCreatePoll: false, lockSendMsg: false, lockViewMember: false,
    } }, 'PATCH', '/api/v1/zalo-accounts/a/groups/g/settings'],
    ['create_group_poll', { accountId: 'a', groupId: 'g', question: 'When?', options: ['Mon', 'Tue'] }, 'POST', '/api/v1/zalo-accounts/a/groups/g/polls'],
    ['list_group_polls', { accountId: 'a', groupId: 'g' }, 'GET', '/api/v1/zalo-accounts/a/groups/g/polls?page=1&limit=20'],
    ['get_group_poll', { accountId: 'a', groupId: 'g', pollId: 51 }, 'GET', '/api/v1/zalo-accounts/a/groups/g/polls/51'],
    ['get_mcp_approval_status', { operationId: 'ef46da9f-af2c-4949-b24c-a3875a619606' }, 'GET', '/api/v1/mcp/approvals/ef46da9f-af2c-4949-b24c-a3875a619606'],
    ['vote_group_poll', { accountId: 'a', groupId: 'g', pollId: 51, optionIds: [1] }, 'POST', '/api/v1/zalo-accounts/a/groups/g/polls/51/vote'],
    ['lock_group_poll', { accountId: 'a', groupId: 'g', pollId: 51 }, 'POST', '/api/v1/zalo-accounts/a/groups/g/polls/51/lock'],
    ['search_stickers', { keyword: 'vui vẻ' }, 'GET', '/api/v1/zalo-sticker-list?keyword=vui+v%E1%BA%BB'],
    ['open_direct_conversation', { accountId: 'a', zaloUid: '123' }, 'POST', '/api/v1/conversations/ensure-by-uid'],
    ['open_direct_conversation', { friendId: 'f' }, 'POST', '/api/v1/friends/f/ensure-conversation'],
    ['lookup_zalo_user_by_phone', { accountId: 'a', phone: '0912345678' }, 'POST', '/api/v1/zalo-accounts/a/friends/lookup-by-phone'],
    ['list_live_zalo_friends', { accountId: 'a', search: 'lan' }, 'GET', '/api/v1/zalo-accounts/a/friends'],
    ['get_conversation', { conversationId: 'c' }, 'GET', '/api/v1/conversations/c'],
    ['get_group_details', { accountId: 'a', groupId: 'g' }, 'GET', '/api/v1/zalo-accounts/a/groups/g'],
    ['rename_group', { accountId: 'a', groupId: 'g', name: 'Tên mới' }, 'PATCH', '/api/v1/zalo-accounts/a/groups/g/name'],
    ['remove_group_members', { accountId: 'a', groupId: 'g', userIds: ['123'] }, 'DELETE', '/api/v1/zalo-accounts/a/groups/g/members'],
    ['remove_group_deputy', { accountId: 'a', groupId: 'g', userId: '123' }, 'DELETE', '/api/v1/zalo-accounts/a/groups/g/deputies/123'],
    ['search_contacts', { search: 'Lan & Tú' }, 'GET', '/api/v1/contacts?page=1&limit=20&search=Lan+%26+T%C3%BA'],
    ['list_conversations', {}, 'GET', '/api/v1/conversations?page=1&limit=20'],
    ['list_conversation_messages', { conversationId: 'c' }, 'GET', '/api/v1/conversations/c/messages?page=1&limit=20'],
    ['list_appointments', {}, 'GET', '/api/v1/appointments?page=1&limit=20'],
    ['send_message', { conversationId: 'c', content: 'Hi', echoId: 'id1' }, 'POST', '/api/v1/conversations/c/messages'],
    ['send_attachments', { conversationId: 'c', files: ['sample.pdf'], caption: 'PDF' }, 'POST', '/api/v1/conversations/c/attachments'],
    ['send_sticker', { conversationId: 'c', stickerId: 1 }, 'POST', '/api/v1/conversations/c/sticker'],
    ['send_link', { conversationId: 'c', url: 'https://example.com/' }, 'POST', '/api/v1/conversations/c/link'],
    ['send_contact_card', { conversationId: 'c', zaloUid: 'u' }, 'POST', '/api/v1/conversations/c/card'],
    ['add_message_reaction', { conversationId: 'c', messageId: 'm', reaction: '👍' }, 'POST', '/api/v1/conversations/c/reactions'],
    ['remove_message_reaction', { conversationId: 'c', messageId: 'm', reaction: '👍' }, 'DELETE', '/api/v1/conversations/c/reactions'],
    ['list_tags', { scope: 'crm' }, 'GET', '/api/v1/tags?scope=crm'],
    ['create_tag', { scope: 'crm', name: 'Test' }, 'POST', '/api/v1/tags'],
    ['list_contact_tags', { contactId: 'k' }, 'GET', '/api/v1/contacts/k/crm-tags'],
    ['assign_contact_tag', { contactId: 'k', tagId: 't' }, 'POST', '/api/v1/contacts/k/crm-tags'],
    ['list_friend_tags', { friendId: 'f' }, 'GET', '/api/v1/friends/f/tags'],
    ['assign_friend_tag', { friendId: 'f', tagId: 't' }, 'POST', '/api/v1/friends/f/tags'],
    ['list_zalo_accounts', {}, 'GET', '/api/v1/zalo-accounts'],
    ['list_zalo_friends', { accountId: 'a' }, 'GET', '/api/v1/zalo-accounts/a/friends-db?page=1&limit=20&kind=friend'],
    ['list_groups', { accountId: 'a' }, 'GET', '/api/v1/zalo-accounts/a/groups'],
    ['list_group_members', { accountId: 'a', groupId: 'g' }, 'GET', '/api/v1/zalo-accounts/a/groups/g/members'],
    ['create_group', { accountId: 'a', name: 'Group', memberIds: ['u','v'] }, 'POST', '/api/v1/zalo-accounts/a/groups'],
    ['add_group_members', { accountId: 'a', groupId: 'g', userIds: ['u'] }, 'POST', '/api/v1/zalo-accounts/a/groups/g/members'],
    ['add_group_deputy', { accountId: 'a', groupId: 'g', userId: 'u' }, 'POST', '/api/v1/zalo-accounts/a/groups/g/deputies'],
    ['transfer_group_ownership', { accountId: 'a', groupId: 'g', newOwnerId: 'u' }, 'POST', '/api/v1/zalo-accounts/a/groups/g/transfer'],
    ['open_group_conversation', { accountId: 'a', groupId: 'g' }, 'POST', '/api/v1/zalo-accounts/a/groups/g/ensure-conversation'],
  ];
  assert.deepEqual(names.sort(), [...new Set(cases.map(([name]) => name))].sort());
  let previousAttempt;
  for (const [name, args, method, url] of cases) {
    const result = await call(name, args);
    assert.equal(result.isError, undefined, JSON.stringify(result));
    const request = requests.at(-1);
    assert.equal(request.method, method);
    assert.equal(request.url, url);
    assert.equal(request.token, 'McpStdio fixture-credential');
    assert.deepEqual(authorizations.at(-1), {
      method: request.method, url: request.url,
      toolAttemptId: authorizations.at(-1).toolAttemptId,
    });
    assert.match(authorizations.at(-1).toolAttemptId, /^[\da-f-]{36}$/i);
    assert.notEqual(authorizations.at(-1).toolAttemptId, previousAttempt);
    previousAttempt = authorizations.at(-1).toolAttemptId;
    if (name === 'update_contact_status') assert.deepEqual(JSON.parse(request.body), { statusId: 's' });
    if (name === 'update_appointment') assert.deepEqual(JSON.parse(request.body), { appointmentTime: '09:30' });
    if (name === 'forward_message') assert.deepEqual(JSON.parse(request.body), { msgId: 'm', targetConversationIds: ['d'] });
    if (name === 'remove_zalo_message_reaction') assert.deepEqual(JSON.parse(request.body), { msgId: 'm', syncZalo: true });
    if (name === 'review_pending_group_members') assert.deepEqual(JSON.parse(request.body), { userIds: ['123'], approve: false });
    if (name === 'search_stickers') {
      assert.deepEqual(result.structuredContent.stickers[0], { stickerId: 44, cateId: 12, type: 1, previewUrl: 'https://example.test/s.webp' });
    }
    if (name === 'open_direct_conversation') {
      assert.deepEqual(result.structuredContent, args.friendId
        ? { conversationId: 'old-chat', created: false }
        : { conversationId: 'new-chat', created: true });
      if (!args.friendId) assert.deepEqual(JSON.parse(request.body), { zaloAccountId: 'a', uid: '123' });
    }
    if (name === 'list_live_zalo_friends') assert.deepEqual(result.structuredContent.friends, [{ zaloUid: '123', displayName: 'Lan' }]);
    if (name === 'list_conversation_messages') assert.equal(result.structuredContent.messages[0].content, '▒▒▒▒');
    if (name === 'create_group') assert.deepEqual(result.structuredContent.group.errorMembers, ['v']);
    if (name === 'send_attachments') {
      assert.match(request.type, /^multipart\/form-data; boundary=/);
      assert.match(request.body, /%PDF-fixture/);
      assert.match(request.body, /application\/pdf/);
    }
  }
  for (const [name, args, fixture, key] of [
    ['search_contacts', { search: 'Lan', limit: 1 }, contactPage, 'contacts'],
    ['list_conversations', {}, conversationPage, 'conversations'],
    ['list_conversation_messages', { conversationId: 'c' }, messagePage, 'messages'],
  ]) {
    const full = await call(name, args);
    const url = requests.at(-1).url;
    assert.deepEqual(full.structuredContent, fixture);
    assert.deepEqual((await call(name, { ...args, detail: 'full' })).structuredContent, fixture);
    assert.equal(requests.at(-1).url, url);

    const result = await call(name, { ...args, detail: 'summary' });
    const summary = result.structuredContent;
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(requests.at(-1).url, url);
    assert.deepEqual(JSON.parse(result.content[0].text), summary);
    assert.equal(summary.detail, 'summary');
    for (const field of ['total', 'page', 'limit']) assert.equal(summary[field], fixture[field]);
    assert.deepEqual(summary[key].map(({ id }) => id), fixture[key].map(({ id }) => id));
    assert.ok(JSON.stringify(summary).length < JSON.stringify(fixture).length);

    if (key === 'contacts') {
      assert.equal(summary.contacts[0].phone, fixture.contacts[0].phone);
      assert.equal(summary.contacts[0].statusId, null);
      assert.equal(summary.contacts[0].displayHasZalo, true);
      assert.deepEqual(summary.contacts[0].displayStatus, { id: 's', name: 'Đang tư vấn' });
      assert.equal(summary.contacts[0].redacted, true);
      assert.equal(summary.contacts[0].lastInboundPreview, '▒▒▒▒');
    } else if (key === 'conversations') {
      assert.equal(summary.conversations[0].contact.fullName, 'Lan');
      assert.equal(summary.conversations[0].friendship.id, 'f');
      assert.equal(summary.conversations[0].isReplied, false);
      assert.deepEqual(summary.conversations[0].messages, fixture.conversations[0].messages);
    } else {
      assert.deepEqual(summary.messages[0], { id: 'm', content: '▒▒▒▒', redacted: true, senderUid: null, senderResolved: null, attachments: [] });
      const visible = summary.messages[1];
      for (const field of ['content', 'attachments', 'mentions', 'quote', 'seenAt']) {
        assert.deepEqual(visible[field], fixture.messages[1][field]);
      }
      assert.equal(visible.reactions[0].emoji, '👍');
      assert.deepEqual(visible.metadata, { sendStatus: 'failed', failReason: 'Kết nối gián đoạn', failCode: 'DISCONNECTED',
        sender: { kind: 'user_crm', name: 'Sale' } });
      assert.equal('originalContent' in visible, false);
    }
  }
  const empty = await call('list_conversation_messages', { conversationId: 'empty', detail: 'summary' });
  assert.deepEqual(empty.structuredContent, { messages: [], total: 0, page: 1, limit: 20, detail: 'summary' });
  assert.equal((await call('list_conversation_messages', { conversationId: 'denied', detail: 'summary' })).isError, true);
  const sentAt = requests.length;
  const result = await call('send_message', {
    conversationId: 'c', content: '😀 @Lan @Lan @All', replyMessageId: 'm2', echoId: 'id2',
    mentions: [{ uid: '123', text: '@Lan', occurrence: 2 }, { uid: '-1', text: '@All' }],
  });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const body = JSON.parse(requests.at(-1).body);
  assert.deepEqual(body.mentions, [{ uid: '123', pos: 8, len: 4 }, { uid: '-1', pos: 13, len: 4 }]);
  assert.equal(body.replyMessageId, 'm2');
  const caption = await call('send_attachments', {
    conversationId: 'c', caption: '😀 @Lan @All', files: ['sample.png'],
    mentions: [{ uid: '123', text: '@Lan' }, { uid: '-1', text: '@All' }],
  });
  assert.equal(caption.isError, undefined, JSON.stringify(caption));
  assert.match(requests.at(-1).body, /"uid":"123","pos":3,"len":4/);
  assert.match(requests.at(-1).body, /"uid":"-1","pos":8,"len":4/);
  assert.ok(requests.slice(sentAt).every(({ url }) => !url.endsWith('/members')));
  assert.equal((await call('send_message', { conversationId: 'c', content: 'test', echoId: 'failed' })).isError, true);
  const unknown = await call('send_message', {
    conversationId: 'c', content: '@Lan', echoId: 'invalid', mentions: [{ uid: '456', text: '@Lan' }],
  });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /HTTP 503.*ROSTER_UNAVAILABLE/);
  assert.equal(requests.at(-1).method, 'POST');
  assert.equal((await call('list_conversation_messages', { conversationId: 'denied' })).isError, true);
  const count = requests.length;
  const authCount = authorizations.length;
  assert.equal((await call('list_conversation_messages', { conversationId: '..' })).isError, true);
  assert.equal((await call('send_attachments', { conversationId: 'c', files: ['external.pdf'] })).isError, true);
  assert.equal((await call('open_direct_conversation', { accountId: 'a' })).isError, true);
  assert.equal((await call('open_direct_conversation', { friendId: 'f', accountId: 'a', zaloUid: '123' })).isError, true);
  assert.equal((await call('create_appointment', { contactId: 'k', appointmentDate: 'tomorrow' })).isError, true);
  assert.equal((await call('update_group_settings', { accountId: 'a', groupId: 'g', settings: { joinAppr: true } })).isError, true);
  for (const invalidMentions of [
    [{ uid: '-2', text: '@Lan' }],
    [{ uid: '123', text: '@Lan', occurrence: 2 }],
    [{ uid: '123', text: '@Lan' }, { uid: '456', text: '@Lan' }],
  ]) {
    assert.equal((await call('send_message', {
      conversationId: 'c', content: '@Lan', echoId: 'bad-span', mentions: invalidMentions,
    })).isError, true);
  }
  assert.equal((await call('remove_group_members', { accountId: 'a', groupId: 'g', userIds: ['-1'] })).isError, true);
  assert.equal(requests.length, count);
  assert.equal(authorizations.length, authCount);
  const denied = await call('list_contact_notes', { contactId: 'no-mcp-grant' });
  assert.equal(denied.isError, true);
  assert.equal(requests.length, count);
  assert.equal(authorizations.length, authCount + 1);
});

test('expanded reports, health, internal AI and replay are available via stdio', async (t) => {
  const calls = [];
  const authorizations = [];
  const routes = {
    'GET /api/v1/saved-reports': { reports: [{ id: 'report-1' }] },
    'GET /api/v1/zalo-accounts/health/nick-1': { id: 'nick-1', status: 'unknown', statusSource: 'unobserved' },
    'GET /api/v1/ai/config': { provider: 'openai', model: 'fixture', maxDaily: 100, enabled: true },
    'GET /api/v1/chatbot/runs/fixture-run/summary': { id: 'fixture-run', decision: 'reply' },
    'POST /api/v1/chatbot/runs/fixture-run/replay-operations': { operationId: 'fixture-operation', status: 'accepted' },
    'GET /api/v1/chatbot/replay-operations/fixture-operation': { operationId: 'fixture-operation', status: 'completed', runId: 'fixture-replay' },
    'POST /api/v1/zalo-accounts/nick-a/sync-operations': { requestStatus: 'accepted', operation: { operationId: 'operation-a' } },
    'POST /api/v1/zalo-accounts/nick-b/sync-operations': { requestStatus: 'accepted', operation: { operationId: 'operation-b' } },
  };
  const server = createServer(async (req, res) => {
    const method = req.method + ' ' + req.url.split('?')[0];
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (method === 'POST /api/v1/mcp/stdio/authorize') {
      assert.equal(req.headers.authorization, 'Bearer fixture-token');
      authorizations.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ credential: 'fixture-credential' }));
      return;
    }
    calls.push({ method, args: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
      authorization: req.headers.authorization });
    res.writeHead(routes[method] ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(routes[method] ?? {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new Client({ name: 'wave1-stdio-test', version: '1' });
  t.after(async () => {
    await client.close();
    server.close();
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [new URL('../src/index.ts', import.meta.url).pathname],
    env: {
      ZALOCRM_URL: 'http://127.0.0.1:' + server.address().port,
      ZALOCRM_TOKEN: 'fixture-token',
      MCP_REPORTS_ENABLED: 'true',
      MCP_ZALO_HEALTH_ENABLED: 'true',
      MCP_INTERNAL_AI_ENABLED: 'true',
      MCP_CHATBOT_HISTORY_ENABLED: 'true',
      MCP_CHATBOT_REPLAY_ENABLED: 'true',
      MCP_ZALO_OPERATIONS_ENABLED: 'true',
    },
  }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return result.structuredContent;
  };
  assert.equal((await call('list_saved_reports')).reports[0].id, 'report-1');
  assert.equal((await call('get_zalo_account_health', { accountId: 'nick-1' })).statusSource, 'unobserved');
  assert.equal((await call('get_ai_config')).model, 'fixture');
  assert.equal((await call('get_chatbot_run', { runId: 'fixture-run' })).decision, 'reply');
  const replay = await call('start_chatbot_replay', { runId: 'fixture-run', revision: 'original', idempotencyKey: 'operation-key' });
  assert.equal((await call('get_chatbot_replay_operation', { operationId: replay.operationId })).runId, 'fixture-replay');
  const sync = await call('sync_zalo_nicks', { accountIds: ['nick-a', 'nick-b'], target: 'contacts', confirm: true,
    idempotencyKey: 'local-retry-key' });
  assert.deepEqual(sync.results.map(entry => entry.requestStatus), ['accepted', 'accepted']);
  assert.deepEqual(calls.map(entry => entry.method).sort(), Object.keys(routes).sort());
  assert.deepEqual(calls[4].args, { revision: 'original', idempotencyKey: 'operation-key' });
  assert(calls.every(entry => entry.authorization === 'McpStdio fixture-credential'));
  assert.equal(authorizations.at(-1).toolAttemptId, authorizations.at(-2).toolAttemptId);
  assert.notEqual(authorizations.at(-1).toolAttemptId, authorizations.at(-3).toolAttemptId);
  assert.doesNotMatch(JSON.stringify(authorizations), /local-retry-key|fixture-token/);
});
