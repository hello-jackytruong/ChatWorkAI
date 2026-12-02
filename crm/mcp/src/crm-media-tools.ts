import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, type CrmClient } from './client.ts';
import { bindCrmTools, confirmation, crmArtifact, ids, limit, maxInlineBytes, nameList, paging, text, title } from './crm-tool-support.ts';

const kind = z.enum(['image', 'video', 'audio', 'file']);
const visibility = z.enum(['private', 'public']);
const asset = { assetId: id };
const media = '/media/:assetId';
const confirm = { confirm: confirmation };
const write = 'crm:write';
const conversationId = id;
const mimeType = z.enum([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/quicktime', 'video/webm',
  'application/pdf', 'application/vnd.ms-excel', 'text/csv', 'application/msword',
  'application/vnd.ms-powerpoint', 'application/zip', 'application/x-zip-compressed',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

export function registerCrmMediaTools(server: McpServer, crm: CrmClient) {
  const { read, action } = bindCrmTools(server, crm);
  read('get_crm_zalo_sticker', 'Read sticker and animation metadata through a specific authorized Zalo nick.',
    '/zalo-accounts/:accountId/stickers/:stickerId', { accountId: id, stickerId: z.number().int().min(1).max(9_999_999_999) });
  read('list_crm_media', 'List authorized media by type, search, tag, folder, owner, size and date.', '/media', {
    q: title.optional(), kind: kind.optional(), visibility: visibility.optional(), tag: title.optional(),
    folderId: id.optional(), ownerUserId: id.optional(), since: z.enum(['7d', '30d', '90d']).optional(),
    sizeMin: z.number().int().min(0).max(1_000_000_000).optional(),
    sizeMax: z.number().int().min(0).max(1_000_000_000).optional(),
    sort: z.enum(['recent', 'newest', 'most_used', 'name']).optional(), ...paging,
  }, 'crm:read', ({ page, limit, sizeMin, sizeMax, ...query }) => {
    if (sizeMin !== undefined && sizeMax !== undefined && sizeMin > sizeMax) throw new Error('The minimum size exceeds the maximum.');
    return { ...query, limit, sizeMin, sizeMax, skip: (page - 1) * limit };
  });
  read('list_crm_media_uploaders', 'List uploaders of visible media.', '/media/uploaders',
    { kind: kind.optional(), visibility: visibility.optional() }, 'crm:read', query => query);
  read('get_crm_media_stats', 'Read your media totals and most frequently used assets.', '/media/stats', {});
  read('list_crm_media_tags', 'Read media tag counts.', '/media/tags', { limit }, 'crm:read', query => query);
  read('list_crm_media_favorites', 'Read your favorite media assets.', '/media/favorites', {});
  read('suggest_crm_media_for_conversation', 'Read suggested media for an authorized conversation.', '/media/suggest',
    { conversationId }, 'crm:read', query => query);
  read('list_crm_media_folders', 'Read media folders visible to you.', '/media/folders', {});
  read('list_crm_media_trash', 'Read media in authorized trash with cursor pagination.', '/media/trash',
    { kind: kind.optional(), limit, cursor: id.optional() }, 'crm:read', query => query);
  read('download_crm_media', 'Download an authorized media asset by ID. Returns at most 512 KiB of base64 data or an authenticated web library path.',
    media + '/download', { ...asset, variant: z.enum(['original', 'watermarked']).optional() },
    'crm:read', ({ variant }) => ({ variant }), crmArtifact('/media', mimeType.options));
  action('upload_crm_media', 'Upload a supported media file up to 512 KiB. Supply filename, MIME type and base64 bytes. Workspace tokens upload privately.',
    '/media/upload', 'POST', {
      filename: title.refine(value => !/[\\/\x00-\x1f\x7f]/.test(value)), mimeType,
      data: z.base64().min(4).max(Math.ceil(maxInlineBytes / 3) * 4),
      visibility: visibility.default('private'), folderId: id.optional(), tagIds: nameList(20).optional(),
      confirmShare: confirmation.optional(),
    }, write, false, args => {
      if (args.visibility === 'public' && !args.confirmShare) throw new Error('Confirm public sharing with confirmShare=true.');
      const bytes = Buffer.from(args.data, 'base64');
      if (bytes.byteLength > maxInlineBytes) throw new Error('Use the CRM media library to upload files larger than 512 KiB.');
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)], { type: args.mimeType }), args.filename);
      form.append('visibility', args.visibility);
      if (args.folderId) form.append('folderId', args.folderId);
      if (args.tagIds) form.append('tagIds', JSON.stringify(args.tagIds));
      return form;
    });
  action('create_crm_media_folder', 'Create a folder in the media library.', '/media/folders', 'POST',
    { name: title, visibility: visibility.default('private') }, write, false, body => body);
  action('save_crm_media_from_chat', 'Save one chat attachment to your private media library.', '/media/save-from-chat', 'POST',
    { messageId: id }, write, false, body => ({ ...body, visibility: 'private' }));
  action('save_crm_media_batch', 'Save up to 30 chat attachments privately. The response gives each result.',
    '/media/save-from-chat-batch', 'POST', { messageIds: ids(30) }, write, false, body => ({ ...body, visibility: 'private' }));
  action('edit_crm_media', 'Rename, move, tag or change visibility of an authorized asset. Confirm to share publicly.', media, 'PATCH', {
    ...asset, name: title.optional(), visibility: visibility.optional(), tagIds: nameList(20).optional(),
    folderId: id.nullable().optional(), confirmShare: confirmation.optional(),
  }, write, false, ({ assetId, ...body }) => {
    if (body.visibility === 'public' && !body.confirmShare) throw new Error('Confirm public sharing with confirmShare=true.');
    return body;
  });
  action('bulk_edit_crm_media', 'Move or tag up to 50 authorized media assets.', '/media/bulk', 'PATCH',
    { ids: ids(), folderId: id.nullable().optional(), addTags: nameList(20).optional() }, write, false, body => body);
  action('toggle_crm_media_favorite', 'Toggle an asset in your favorites. Check its outcome before retrying.', media + '/favorite',
    'POST', asset);
  action('apply_crm_media_watermark', 'Create the watermarked variant of a media asset.', media + '/watermark', 'POST', {
    ...asset, position: z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center']).optional(),
    opacity: z.number().min(0).max(1).optional(),
  }, write, false, ({ assetId, ...body }) => body);
  action('remove_crm_media_watermark', 'Remove the watermarked variant of a media asset.', media + '/watermark', 'DELETE',
    { ...asset, ...confirm }, write, true);
  action('trash_crm_media', 'Move a media asset to the trash.', media, 'DELETE', { ...asset, ...confirm }, write, true);
  action('restore_crm_media', 'Restore a media asset from the trash.', media + '/restore', 'POST', asset);
  action('permanently_delete_crm_media', 'Permanently delete a media asset from trash after explicit confirmation.',
    media + '/permanent', 'DELETE', { ...asset, ...confirm }, write, true);
  action('empty_crm_media_trash', 'Request CRM approval to permanently delete the next batch of assets in authorized trash.',
    '/media/trash/empty', 'DELETE', {
      ...confirm, idempotencyKey: id.optional().describe('Use a unique key for a new approval request and reuse it to check a retry.'),
    }, write, true);
  action('send_crm_media', 'Send an authorized media asset to a Zalo conversation after explicit confirmation.',
    media + '/send', 'POST', { ...asset, conversationId, caption: text(2000).optional(), addTags: nameList(20).optional(), ...confirm },
    write, true, ({ assetId, confirm, ...body }) => body);
  action('send_crm_media_album', 'Send up to twelve images in order as a Zalo album after explicit confirmation.',
    '/media/album/send', 'POST', { assetIds: ids(12), conversationId, caption: text(2000).optional(), ...confirm },
    write, true, ({ confirm, ...body }) => body);
}
