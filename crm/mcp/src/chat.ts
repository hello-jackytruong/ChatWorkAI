import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { openAsBlob } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { lookup } from 'mime-types';
import { z } from 'zod';
import { id, segment, tool } from './client.ts';
import type { CrmClient } from './client.ts';

const conv = { conversationId: id.describe('CRM conversation ID') };
const chatPath = (conversationId: string) => '/conversations/' + segment(conversationId);
const text = z.string().min(1).max(10_000);
const mentions = z.array(z.object({
  uid: z.string().regex(/^\d{1,30}$/).describe('Zalo UID of a group member'),
  text: z.string().regex(/^@\S/).max(150).describe('Exact @name text in the content'),
  occurrence: z.number().int().min(1).default(1),
})).max(50).optional();

async function resolveMentions(crm: CrmClient, conversationId: string, content: string, values: z.output<typeof mentions>) {
  if (!values?.length) return undefined;
  const spans = values.map(({ uid, text, occurrence }) => {
    let pos = -1;
    for (let index = 0; index < occurrence; index++) {
      pos = content.indexOf(text, index === 0 ? 0 : pos + text.length);
      if (pos < 0) throw new Error('Mention text occurrence is missing from the message.');
    }
    return { uid, pos, len: text.length };
  }).sort((a, b) => a.pos - b.pos);
  if (spans.some(({ pos }, index) => index > 0 && spans[index - 1].pos + spans[index - 1].len > pos)) {
    throw new Error('Mention positions overlap.');
  }
  const detail = await crm(chatPath(conversationId));
  if (detail.threadType !== 'group') throw new Error('Mentions require a group conversation.');
  const { zaloAccountId, externalThreadId } = z.object({ zaloAccountId: id, externalThreadId: id }).parse(detail);
  const group = await crm('/zalo-accounts/' + segment(zaloAccountId) + '/groups/' + segment(externalThreadId) + '/members');
  const members = new Set(group.members?.map(({ uid }: { uid: string }) => String(uid)));
  if (spans.some(({ uid }) => !members.has(uid))) throw new Error('A mention UID is not a member of this group.');
  return spans;
}

async function attachmentForm(files: string[], caption: string | undefined, directory: string | null | undefined) {
  if (!directory) throw new Error('Set ZALOCRM_UPLOAD_DIR to send local files.');
  const root = await realpath(directory).catch(() => { throw new Error('The configured upload directory is unavailable.'); });
  const form = new FormData();
  if (caption !== undefined) form.set('caption', caption);
  for (const file of files) {
    if (isAbsolute(file)) throw new Error('Use file paths relative to ZALOCRM_UPLOAD_DIR.');
    const filename = await realpath(resolve(root, file)).catch(() => { throw new Error('An upload file was not found.'); });
    const pathFromRoot = relative(root, filename);
    if (pathFromRoot === '..' || pathFromRoot.startsWith('..' + sep) || isAbsolute(pathFromRoot)) {
      throw new Error('Upload files must be inside ZALOCRM_UPLOAD_DIR.');
    }
    const info = await stat(filename);
    if (!info.isFile() || info.size === 0) throw new Error('Upload paths must refer to non-empty files.');
    const type = lookup(filename) || 'application/octet-stream';
    form.append('file', await openAsBlob(filename, { type }), basename(filename));
  }
  return form;
}

export function registerChatTools(server: McpServer, crm: CrmClient, uploadDirectory = process.env.ZALOCRM_UPLOAD_DIR as string | null | undefined) {
  tool(server, 'search_stickers', 'Search Zalo stickers by text. Pass stickerId, cateId and type to send_sticker.', {
    keyword: z.string().trim().min(1).max(100),
    limit: z.number().int().min(1).max(40).default(15),
  }, async ({ keyword, limit }) => {
    const result = await crm('/zalo-sticker-list', { query: { keyword } });
    const stickers = z.array(z.object({
      id: z.number().int().positive(),
      catId: z.number().int().nonnegative(),
      type: z.number().int().nonnegative(),
      staticUrl: z.string().optional(),
    }));
    return {
      stickers: stickers.parse(result.stickers).slice(0, limit).map(({ id, catId, type, staticUrl }) => ({
        stickerId: id, cateId: catId, type, previewUrl: staticUrl,
      })),
    };
  });
  tool(server, 'get_conversation', 'Read CRM conversation metadata, including nick, thread type and reply status.', conv,
    async ({ conversationId }) => {
      const { id, zaloAccountId, contactId, threadType, externalThreadId, unreadCount, isReplied, isVirtual, lastMessageAt } =
        await crm(chatPath(conversationId));
      return { id, zaloAccountId, contactId, threadType, externalThreadId, unreadCount, isReplied, isVirtual, lastMessageAt };
    });
  tool(server, 'open_direct_conversation', 'Open or create a 1-to-1 CRM chat without sending a message. Provide a CRM Friend ID, or a nick ID and a Zalo UID obtained with that nick.', {
    friendId: id.optional(),
    accountId: id.optional(),
    zaloUid: z.string().regex(/^\d{1,30}$/).optional(),
    zaloGlobalId: id.optional().describe('Global ID from lookup on the same nick, if available'),
  }, ({ friendId, accountId, zaloUid, zaloGlobalId }) => {
    if (friendId && !accountId && !zaloUid && !zaloGlobalId) {
      return crm('/friends/' + segment(friendId) + '/ensure-conversation', { method: 'POST', body: {} });
    }
    if (!friendId && accountId && zaloUid) {
      return crm('/conversations/ensure-by-uid', {
        method: 'POST', body: { zaloAccountId: accountId, uid: zaloUid, zaloGlobalId },
      });
    }
    throw new Error('Provide friendId, or accountId and zaloUid from the same nick.');
  }, false);
  tool(server, 'send_message', 'Send text or reply to a message. Use a unique echoId per intended message and reuse it when checking a retry.', {
    ...conv, content: text, replyMessageId: id.optional(), echoId: id, mentions,
  }, async ({ conversationId, mentions, ...body }) => {
    if (!body.content.trim()) throw new Error('Message content is required.');
    const spans = await resolveMentions(crm, conversationId, body.content, mentions);
    const result = await crm(chatPath(conversationId) + '/messages', { method: 'POST', body: { ...body, mentions: spans } });
    if ((result.message ?? result).metadata?.sendStatus === 'failed') {
      throw new Error('Zalo rejected the message. Check the failed message in the CRM conversation.');
    }
    return result;
  }, false);
  tool(server, 'send_attachments', 'Send local images, video or documents. Group caption mentions require one JPEG, PNG or WebP image.', {
    ...conv, files: z.array(z.string().min(1).max(1024)).min(1).max(10), caption: text.optional(), mentions,
  }, async ({ conversationId, files, caption, mentions }) => {
    if (mentions?.length && (files.length !== 1 || !['.jpg', '.jpeg', '.png', '.webp'].includes(extname(files[0]).toLowerCase()))) {
      throw new Error('Caption mentions require a single JPEG, PNG or WebP image.');
    }
    const body = await attachmentForm(files, caption, uploadDirectory);
    const spans = await resolveMentions(crm, conversationId, caption ?? '', mentions);
    if (spans) body.set('mentions', JSON.stringify(spans));
    return crm(chatPath(conversationId) + '/attachments', { method: 'POST', body });
  }, false);
  tool(server, 'send_sticker', 'Send a Zalo sticker using its sticker ID.', {
    ...conv, stickerId: z.number().int().positive(), cateId: z.number().int().nonnegative().optional(),
    type: z.number().int().nonnegative().optional(),
  }, ({ conversationId, ...body }) => crm(chatPath(conversationId) + '/sticker', { method: 'POST', body }), false);
  tool(server, 'send_link', 'Send an HTTP(S) link as a Zalo message.', {
    ...conv, url: z.url({ protocol: /^https?$/ }),
  }, ({ conversationId, url }) => crm(chatPath(conversationId) + '/link', { method: 'POST', body: { url } }), false);
  tool(server, 'send_contact_card', 'Send a contact card using the contact’s Zalo UID.', {
    ...conv, zaloUid: id,
  }, ({ conversationId, zaloUid }) => crm(chatPath(conversationId) + '/card', {
    method: 'POST', body: { contactId: zaloUid },
  }), false);
  for (const [name, method, description] of [
    ['add_message_reaction', 'POST', 'React to a CRM message on Zalo. Use reaction keys like and heart for 👍 and ❤️.'],
    ['remove_message_reaction', 'DELETE', 'Remove your reaction from the CRM message record.'],
  ] as const) {
    tool(server, name, description, { ...conv, messageId: id, reaction: z.string().min(1).max(32) },
      ({ conversationId, messageId, reaction }) => crm(chatPath(conversationId) + '/reactions', {
        method, body: { msgId: messageId, reaction },
      }), false, method === 'DELETE');
  }
  tool(server, 'mark_conversation_read', 'Clear the unread count for a CRM conversation.', conv,
    ({ conversationId }) => crm(chatPath(conversationId) + '/mark-read', { method: 'POST' }), false);
  tool(server, 'forward_message', 'Forward a message to conversation IDs on the same nick. Check the forwarded and failed counts.', {
    ...conv, messageId: id, targetConversationIds: z.array(id).min(1).max(20),
  }, ({ conversationId, messageId, targetConversationIds }) => crm(chatPath(conversationId) + '/forward', {
    method: 'POST', body: { msgId: messageId, targetConversationIds: [...new Set(targetConversationIds)] },
  }), false);
  const message = { ...conv, messageId: id };
  const messagePath = (conversationId: string, messageId: string) => chatPath(conversationId) + '/messages/' + segment(messageId);
  tool(server, 'edit_message', 'Edit the CRM copy of a sent message. Recipients on Zalo still see the original.', {
    ...message, content: z.string().trim().min(1).max(10_000),
  }, ({ conversationId, messageId, content }) => crm(messagePath(conversationId, messageId) + '/edit', {
    method: 'POST', body: { content },
  }), false);
  tool(server, 'recall_message', 'Recall a sent message on Zalo. Zalo enforces the recall window.', message,
    ({ conversationId, messageId }) => crm(messagePath(conversationId, messageId) + '/undo', { method: 'POST' }), false, true);
  for (const action of ['pin', 'unpin'] as const) {
    tool(server, action + '_conversation', action === 'pin' ? 'Pin a conversation.' : 'Unpin a conversation.', conv,
      ({ conversationId }) => crm(chatPath(conversationId) + '/' + action, { method: 'POST' }), false);
  }
  tool(server, 'remove_zalo_message_reaction', 'Clear reactions sent by the selected Zalo nick on a message and update the CRM record.', message,
    ({ conversationId, messageId }) => crm(chatPath(conversationId) + '/reactions', {
      method: 'DELETE', body: { msgId: messageId, syncZalo: true },
    }), false, true);
  const scope = z.enum(['crm', 'friend']);
  const tagSource = (scope: 'crm' | 'friend') => scope === 'crm' ? 'manual_crm' : 'manual_per_nick';
  tool(server, 'list_tags', 'Search CRM or per-nick tag definitions.', {
    scope, q: z.string().max(200).optional(), cursor: id.optional(), limit: z.number().int().min(1).max(100).optional(), zaloAccountId: id.optional(),
  }, (query) => crm('/tags', { query }));
  tool(server, 'create_tag', 'Create a manual CRM or per-nick tag definition.', {
    scope, name: z.string().trim().min(1).max(120), color: z.string().regex(/^#[\da-f]{6}$/i).optional(),
  }, (body) => crm('/tags', { method: 'POST', body: { ...body, source: tagSource(body.scope) } }), false);
  tool(server, 'list_contact_tags', 'List tags on a CRM contact.', { contactId: id },
    ({ contactId }) => crm('/contacts/' + segment(contactId) + '/crm-tags'));
  tool(server, 'assign_contact_tag', 'Assign an existing CRM tag to a CRM contact.', { contactId: id, tagId: id },
    ({ contactId, tagId }) => crm('/contacts/' + segment(contactId) + '/crm-tags', {
      method: 'POST', body: { tagId, source: 'manual_crm' },
    }), false);
  tool(server, 'list_friend_tags', 'List tags on a CRM Friend record for one Zalo nick.', { friendId: id },
    ({ friendId }) => crm('/friends/' + segment(friendId) + '/tags'));
  tool(server, 'assign_friend_tag', 'Assign an existing friend tag to a CRM Friend record.', { friendId: id, tagId: id },
    ({ friendId, tagId }) => crm('/friends/' + segment(friendId) + '/tags', {
      method: 'POST', body: { tagId, source: 'manual_per_nick' },
    }), false);
}
