import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Prisma } from '@prisma/client';
import type { TxClient } from '../../shared/database/prisma-client.js';
import { normalizePhone } from '../../shared/utils/phone.js';

const base = '/api/v1';
const chat = base + '/conversations/:id';
export const textOperation = chat + '/messages';
export const attachmentsOperation = chat + '/attachments';
export const stickerOperation = chat + '/sticker';
export const linkOperation = chat + '/link';
export const cardOperation = chat + '/card';
export const handoffOperation = base + '/chat/send-handoff';
export const mediaTrashOperation = base + '/media/trash/empty';
export const deleteSavedReportOperation = base + '/saved-reports/:id';
export const publishAssistantOperation = base + '/chatbot/assistants/:id/publish';
export const enableBotOperation = base + '/chatbot/bots/:id/enable';
export const disableBotOperation = base + '/chatbot/bots/:id/disable';
export const chatbotPatApprovals: ReadonlySet<string> = new Set([publishAssistantOperation, enableBotOperation, disableBotOperation]);
export const trashEmptyBatch = 500;
const reviewedSends = new Set([textOperation, attachmentsOperation, stickerOperation, linkOperation, cardOperation, handoffOperation]);
const destructiveExceptions = new Set(['/me/preferences/:id', '/filter-presets/:id', '/contacts/:id/crm-tags/:id',
  '/friends/:id/alias', '/friends/:id/tags/:id'].map(path => base + path));
// These handlers constrain PAT inputs and verify the affected CRM rows before changing them.
const boundedPatWrites = new Set([
  `PUT ${base}/organization`,
  `POST ${base}/departments`,
  `POST ${base}/integrations`,
  `POST ${base}/system-notifications/compile-template`,
  `POST ${base}/system-notifications/preview-welcome`,
  `DELETE ${base}/account-folders/:id`,
  `DELETE ${base}/notes/:id`,
  `DELETE ${base}/appointments/:id`,
  `DELETE ${base}/conversations/:id`,
  `POST ${base}/conversations/:id/restore`,
  `DELETE ${base}/media/:id`,
]);
const impactWrites = [
  /^\/api\/v1\/conversations\/:id\/(?:upload-image|forward|send-block|reactions|typing|touch-profile|restore|messages\/:id\/undo)$/,
  /^\/api\/v1\/(?:leads\/stuck\/send-template|settings\/webhook(?:\/test)?|tags\/merge)$/,
  /^\/api\/v1\/media\/(?:bulk|album\/send|:id\/send)$/,
  /^\/api\/v1\/(?:users\/.*|rbac\/users\/.*|departments(?:\/.*)?|permission-groups(?:\/.*)?|organization)$/,
  /^\/api\/v1\/(?:telegram-bridge|integrations|system-notifications)\//,
  /^\/api\/v1\/integrations$/,
  /^\/api\/v1\/zalo-accounts\/(?:bulk-action|sdk-limits\/org|:id\/(?:reconnect|restore|owner|access(?:\/.*)?|proxy|phone|sdk-limits|profile(?:\/.*)?|friends\/(?:requests(?:\/.*)?|:id\/block(?:-feed)?)))$/,
  /^\/api\/v1\/zalo-accounts\/:id\/groups(?!\/:id\/ensure-conversation$)(?:\/.*)?$/,
  /^\/api\/v1\/chatbot\/(?:drafts|assistance|deliveries|runs\/[^/]+\/operations)\/.+\/approve$/,
  /^\/api\/v1\/chatbot\/(?:deliveries\/:id\/reconcile|sessions\/:id\/messages|bots\/:id\/(?:enable|disable)|threads\/:id\/control)$/,
  /^\/api\/v1\/contacts\/(?:duplicates\/:id\/merge|:id\/(?:merge-into|link-parent|unlink-parent)|parent-candidates\/:id\/accept)$/,
  /^\/api\/v1\/customer-lists\/:id\/(?:archive|rescan-zalo|entries\/bulk)$/,
  /^\/api\/v1\/scoring\/(?:seed-defaults|recompute-all)$/,
];

export function approvalDisposition(method: string, operation: string, source?: string): 'allow' | 'approval' | 'deny' {
  if ((method === 'POST' && (reviewedSends.has(operation) || (source === 'pat' && chatbotPatApprovals.has(operation)))) ||
      (method === 'DELETE' && (operation === mediaTrashOperation ||
        (source === 'pat' && operation === deleteSavedReportOperation)))) return 'approval';
  if (method === 'GET') return 'allow';
  if (source === 'pat' && boundedPatWrites.has(method + ' ' + operation)) return 'allow';
  if (impactWrites.some(pattern => pattern.test(operation))) return 'deny';
  if (method === 'DELETE' && !destructiveExceptions.has(operation)) return 'deny';
  return 'allow';
}

type JsonObject = Record<string, Prisma.InputJsonValue>;
const identifier = /^[\w.:-]{1,160}$/;
const cleanText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length <= limit && !/[\u0000\uD800-\uDFFF]/u.test(value);
const record = (input: unknown): Record<string, unknown> | undefined =>
  input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
const hasOnly = (input: Record<string, unknown>, keys: string[]) =>
  Object.keys(input).every(key => key === 'confirm' || keys.includes(key));

export function approvalHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value, (_key, item) => {
    const object = record(item);
    return object ? Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]])) : item;
  })).digest('hex');
}

function mentionsFor(text: string, raw: unknown): JsonObject[] | undefined {
  if (!Array.isArray(raw) || raw.length > 50) return;
  const mentions: JsonObject[] = [];
  let lastEnd = 0;
  for (const value of raw) {
    const mention = record(value);
    if (!mention || !hasOnly(mention, ['uid', 'pos', 'len'])) return;
    const { uid, pos, len } = mention;
    if (typeof uid !== 'string' || !/^(?:-1|\d{1,30})$/.test(uid) ||
        typeof pos !== 'number' || !Number.isSafeInteger(pos) ||
        typeof len !== 'number' || !Number.isSafeInteger(len) || len < 2 ||
        pos < lastEnd || pos + len > text.length || text[pos] !== '@' ||
        (uid === '-1' && text.slice(pos, pos + len).toLowerCase() !== '@all')) return;
    mentions.push({ uid, pos, len });
    lastEnd = pos + len;
  }
  return mentions;
}

const attachmentMax = 512 * 1024;
export type ApprovalAttachment = {
  filename: string;
  mimeType: string;
  size: number;
  sha256: string;
  data: string;
};
const attachmentFileTypes: Record<string, { extension: RegExp; matches(buffer: Buffer): boolean }> = {
  'image/jpeg': { extension: /\.jpe?g$/i, matches: buffer => buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255])) },
  'image/png': { extension: /\.png$/i, matches: buffer => buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  'image/webp': { extension: /\.webp$/i, matches: buffer => buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP' },
  'application/pdf': { extension: /\.pdf$/i, matches: buffer => buffer.toString('ascii', 0, 5) === '%PDF-' },
};

function attachmentFile(filename: unknown, mimeType: unknown, buffer: Buffer): ApprovalAttachment | undefined {
  if (!cleanText(filename, 180) || !filename || /[\/\\\p{Cc}]/u.test(filename) ||
      typeof mimeType !== 'string' || !Object.hasOwn(attachmentFileTypes, mimeType)) return;
  const type = attachmentFileTypes[mimeType];
  if (!buffer.length || buffer.length > attachmentMax || !type.extension.test(filename) || !type.matches(buffer)) return;
  return { filename, mimeType, size: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex'), data: buffer.toString('base64') };
}

export async function readApprovalAttachment(request: FastifyRequest): Promise<JsonObject | undefined> {
  if (!request.isMultipart?.()) return;
  const body: Record<string, unknown> = {};
  let file: ApprovalAttachment | undefined;
  try {
    for await (const part of request.parts({ limits: { files: 1, fields: 2, parts: 4, fileSize: attachmentMax + 1, fieldSize: 40_000 } })) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file' || file) return;
        file = attachmentFile(part.filename, part.mimetype, await part.toBuffer());
        if (!file) return;
      } else {
        if (!['caption', 'mentions'].includes(part.fieldname) || Object.hasOwn(body, part.fieldname) || part.valueTruncated) return;
        body[part.fieldname] = part.fieldname === 'mentions' ? JSON.parse(String(part.value)) : part.value;
      }
    }
  } catch {
    return;
  }
  if (file) return normalizeApprovalInput(attachmentsOperation, { ...file, ...body })?.payload;
}

export function normalizeApprovalInput(operation: string, input: unknown): { payload: JsonObject; echoId?: string } | undefined {
  if (chatbotPatApprovals.has(operation)) {
    const body = record(input);
    const expectedRevision = body?.expectedRevision;
    if (!body || typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return;
    const confirmKey = operation === publishAssistantOperation ? 'confirmPublish' : operation === enableBotOperation ? 'confirmRisk' : undefined;
    if (Object.keys(body).some(key => key !== 'expectedRevision' && key !== confirmKey)) return;
    if (confirmKey && body[confirmKey] !== true) return;
    return { payload: { expectedRevision, ...(confirmKey && { [confirmKey]: true }) } };
  }
  const body = record(input);
  if (operation === deleteSavedReportOperation || operation === mediaTrashOperation) {
    if (input === undefined || (operation === mediaTrashOperation && input === null) || (body && Object.keys(body).length === 0)) {
      return { payload: {} };
    }
    return;
  }
  if (!body) return;
  if (operation === textOperation) {
    const { content, replyMessageId, echoId, clientMessageId, mentions } = body;
    const echo = echoId ?? clientMessageId;
    if (!hasOnly(body, ['content', 'replyMessageId', 'echoId', 'clientMessageId', 'mentions']) ||
        !cleanText(content, 10_000) || !content.trim() ||
        (replyMessageId !== undefined && (typeof replyMessageId !== 'string' || !identifier.test(replyMessageId))) ||
        (echo !== undefined && (typeof echo !== 'string' || !identifier.test(echo)))) return;
    const spans = mentions === undefined ? [] : mentionsFor(content, mentions);
    if (!spans) return;
    return { payload: { content, ...(replyMessageId && { replyMessageId }), ...(spans.length && { mentions: spans }) }, echoId: echo };
  }
  if (operation === attachmentsOperation) {
    const { filename, mimeType, size, sha256, data, caption = '', mentions } = body;
    if (!hasOnly(body, ['filename', 'mimeType', 'size', 'sha256', 'data', 'caption', 'mentions']) ||
        !cleanText(caption, 10_000) || typeof data !== 'string' || data.length > Math.ceil(attachmentMax / 3) * 4) return;
    const file = attachmentFile(filename, mimeType, Buffer.from(data, 'base64'));
    if (!file || file.data !== data || file.size !== size || file.sha256 !== sha256) return;
    const spans = mentions === undefined ? [] : mentionsFor(caption, mentions);
    if (!spans || (spans.length && file.mimeType === 'application/pdf')) return;
    return { payload: { ...file, ...(caption && { caption }), ...(spans.length && { mentions: spans }) } };
  }
  if (operation === stickerOperation) {
    if (!hasOnly(body, ['stickerId', 'cateId', 'type'])) return;
    const { stickerId, cateId = 0, type = 0 } = body;
    const valid = (value: unknown): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;
    if (!valid(stickerId) || !stickerId || !valid(cateId) || !valid(type)) return;
    return { payload: { stickerId, cateId, type } };
  }
  if (operation === linkOperation) {
    if (!hasOnly(body, ['url']) || !cleanText(body.url, 2048) || /\p{Cc}/u.test(body.url) || body.url !== body.url.trim()) return;
    const url = URL.parse(body.url);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
    return { payload: { url: body.url } };
  }
  if (operation === cardOperation) {
    if (!hasOnly(body, ['contactId']) || typeof body.contactId !== 'string' || !/^\d{1,30}$/.test(body.contactId)) return;
    return { payload: { contactId: body.contactId } };
  }
  if (operation === handoffOperation) {
    const { senderZaloAccountId, targetUserId, content } = body;
    if (!hasOnly(body, ['senderZaloAccountId', 'targetUserId', 'content']) ||
        typeof senderZaloAccountId !== 'string' || !identifier.test(senderZaloAccountId) ||
        typeof targetUserId !== 'string' || !identifier.test(targetUserId) ||
        !cleanText(content, 2000) || !content.trim()) return;
    return { payload: { senderZaloAccountId, targetUserId, content } };
  }
}

const accountCanChat = (userId: string) => ({
  OR: [{ ownerUserId: userId }, { access: { some: { userId, permission: { in: ['chat', 'admin'] } } } }],
});

export type ApprovalDestination = { accountId: string; threadId: string; threadType: number };
export type ApprovalResource = {
  version: string;
  preview: JsonObject;
  targetIds?: string[];
  destination?: ApprovalDestination;
  accountIds?: string[];
  handoffNickName?: string | null;
};
type Grants = (userId: string, resource: 'conversation' | 'media' | 'friend', action: 'access' | 'edit' | 'delete' | 'view_all') => Promise<boolean>;

async function readHandoffResource(
  tx: TxClient, orgId: string, senderId: string, actors: string[], payload: JsonObject | undefined,
): Promise<ApprovalResource | undefined> {
  const sender = await tx.zaloAccount.findFirst({
    where: { id: senderId, orgId, archivedAt: null, privacyMode: 'sub', AND: actors.map(accountCanChat) },
    select: { id: true, displayName: true, ownerUserId: true, zaloUid: true, lastConnectedAt: true },
  });
  if (!sender) return;
  if (!payload) return { version: approvalHash(sender), preview: { effect: 'send_handoff' } };
  if (senderId !== payload.senderZaloAccountId || typeof payload.targetUserId !== 'string') return;
  const recipient = await tx.user.findFirst({
    where: { id: payload.targetUserId, orgId, isActive: true },
    select: { id: true, fullName: true },
  });
  if (!recipient) return;
  const nick = await tx.zaloAccount.findFirst({
    where: { orgId, ownerUserId: recipient.id, archivedAt: null, zaloUid: { not: null }, phone: { not: null } },
    orderBy: [{ privacyMode: 'asc' }, { lastConnectedAt: 'desc' }, { id: 'asc' }],
    select: { id: true, displayName: true, phone: true, zaloUid: true },
  });
  const phone = normalizePhone(nick?.phone);
  if (!nick || !phone) return;
  const friends = await tx.friend.findMany({
    where: { orgId, zaloAccountId: senderId, relationshipKind: 'friend', removedAt: null, contact: { orgId, phoneNormalized: phone } },
    select: { id: true, zaloUidInNick: true }, take: 2,
  });
  const [friend] = friends;
  if (friends.length !== 1 || !friend.zaloUidInNick) return;
  return {
    version: approvalHash([sender, recipient, nick, friend]),
    preview: { effect: 'send_handoff', recipient: recipient.fullName, text: payload.content,
      details: { ...(sender.displayName && { sender: sender.displayName }), ...(nick.displayName && { recipientNick: nick.displayName }) } },
    destination: { accountId: senderId, threadId: friend.zaloUidInNick, threadType: 0 }, handoffNickName: nick.displayName,
  };
}

export async function readApprovalResource(
  tx: TxClient,
  grant: Grants,
  orgId: string,
  actorId: string,
  operation: string,
  targetId: string,
  payload: JsonObject | undefined,
  approverId = actorId,
): Promise<ApprovalResource | undefined> {
  const actors = [...new Set([actorId, approverId])];
  if (operation === mediaTrashOperation) {
    for (const id of actors) {
      if (!await grant(id, 'media', 'access') || !await grant(id, 'media', 'delete')) return;
    }
    const actorViewAll = await grant(actorId, 'media', 'view_all');
    const approverViewAll = approverId === actorId || await grant(approverId, 'media', 'view_all');
    if (!actorViewAll && approverId !== actorId && !approverViewAll) return;
    if (actorViewAll && !approverViewAll) return;
    // Keep private-source file names and versions outside MCP, even for workspace-wide approvers.
    const assets = await tx.mediaAsset.findMany({
      where: {
        orgId, archivedAt: { not: null }, ...(actorViewAll ? {} : { ownerUserId: actorId }),
        sourceIsPrivateNick: false,
        OR: [{ sourceZaloAccountId: null }, { sourceZaloAccount: { orgId, privacyMode: 'sub' } }],
      },
      orderBy: [{ archivedAt: 'asc' }, { id: 'asc' }],
      take: trashEmptyBatch,
      select: { id: true, updatedAt: true, archivedAt: true, ownerUserId: true },
    });
    return {
      version: approvalHash([actorViewAll, assets]),
      targetIds: assets.map(asset => asset.id),
      preview: { effect: 'empty_media_trash', recipient: actorViewAll ? 'Workspace media trash' : 'Requester media trash',
        details: { count: assets.length, assetIds: assets.map(asset => asset.id) } },
    };
  }
  if (!reviewedSends.has(operation)) return;
  for (const id of actors) {
    if (!await grant(id, 'conversation', 'access') || !await grant(id, 'conversation', 'edit')) return;
  }
  if (operation === handoffOperation) return readHandoffResource(tx, orgId, targetId, actors, payload);
  const conversation = await tx.conversation.findFirst({
    where: {
      id: targetId, orgId, deletedAt: null, isVirtual: false, externalThreadId: { not: null }, threadType: { in: ['user', 'group'] },
      zaloAccount: { orgId, archivedAt: null, privacyMode: 'sub', AND: actors.map(accountCanChat) },
    },
    select: {
      id: true, externalThreadId: true, threadType: true, groupName: true, contactId: true, zaloAccountId: true,
      contact: { select: { orgId: true, crmName: true, fullName: true } },
      zaloAccount: { select: { displayName: true, ownerUserId: true, zaloUid: true, lastConnectedAt: true } },
    },
  });
  if (!conversation?.externalThreadId || (conversation.contact && conversation.contact.orgId !== orgId)) return;
  const destination = { accountId: conversation.zaloAccountId, threadId: conversation.externalThreadId,
    threadType: conversation.threadType === 'group' ? 1 : 0 };
  const recipient = conversation.threadType === 'group' ? conversation.groupName : conversation.contact?.crmName || conversation.contact?.fullName;
  const details: JsonObject = { accountId: conversation.zaloAccountId, ...(conversation.zaloAccount.displayName && { sender: conversation.zaloAccount.displayName }) };
  let quote;
  if (typeof payload?.replyMessageId === 'string') {
    quote = await tx.message.findFirst({
      where: { id: payload.replyMessageId, conversationId: targetId, isDeleted: false, zaloMsgId: { not: null } },
      select: { id: true, zaloMsgId: true, senderUid: true, content: true, contentType: true, sentAt: true, editedAt: true },
    });
    if (!quote?.zaloMsgId || !quote.senderUid) return;
    details.replyMessageId = quote.id;
    details.replyText = (quote.content ?? '').slice(0, 500);
  }
  const mentions = Array.isArray(payload?.mentions) ? payload.mentions as JsonObject[] : [];
  if (mentions.length && destination.threadType !== 1) return;
  const memberIds = [...new Set(mentions.map(mention => String(mention.uid)).filter(uid => uid !== '-1'))];
  const members = memberIds.length ? await tx.groupMember.findMany({
    where: { orgId, zaloAccountId: destination.accountId, groupId: destination.threadId, leftAt: null, memberUid: { in: memberIds } },
    orderBy: { memberUid: 'asc' },
    select: { memberUid: true, displayName: true, zaloName: true, globalId: true },
  }) : [];
  if (members.length !== memberIds.length) return;
  if (mentions.length) details.mentions = mentions.map(span => {
    if (span.uid === '-1') return { label: '@all' };
    const member = members.find(person => person.memberUid === span.uid);
    return { label: member?.displayName || member?.zaloName || String(span.uid) };
  });
  if (operation === attachmentsOperation && payload) {
    const { filename, mimeType, size, sha256 } = payload;
    Object.assign(details, { filename, mimeType, size, sha256 });
  }
  if (operation === stickerOperation && payload) {
    const { stickerId, cateId, type } = payload;
    Object.assign(details, { stickerId, cateId, type });
  }
  let card;
  if (operation === cardOperation) {
    for (const id of actors) if (!await grant(id, 'friend', 'access')) return;
  }
  if (operation === cardOperation && payload) {
    if (typeof payload.contactId !== 'string') return;
    card = await tx.friend.findFirst({
      where: { orgId, zaloAccountId: destination.accountId, zaloUidInNick: payload.contactId,
        relationshipKind: 'friend', removedAt: null, contact: { orgId } },
      select: { id: true, zaloUidInNick: true, zaloDisplayName: true, aliasInNick: true },
    });
    if (!card) return;
    details.sharedContact = card.aliasInNick || card.zaloDisplayName || card.zaloUidInNick;
  }
  const text = payload?.content ?? payload?.caption ?? payload?.url;
  const effect = operation === attachmentsOperation ? 'send_attachment' : operation === stickerOperation ? 'send_sticker'
    : operation === linkOperation ? 'send_link' : operation === cardOperation ? 'send_contact_card' : 'send_message';
  return {
    version: approvalHash([conversation, quote, members, card]),
    preview: { effect, recipient: recipient || conversation.id, details, ...(typeof text === 'string' && { text }) },
    destination,
  };
}
