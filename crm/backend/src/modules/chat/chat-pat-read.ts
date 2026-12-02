import type { Prisma } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { getContactScope } from '../contacts/contact-scope.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { getZaloScope } from '../zalo/zalo-scope.js';
import { zaloContentWhere } from '../zalo/zalo-access-middleware.js';

export async function patContactReadWhere(user: NonNullable<FastifyRequest['user']>): Promise<Prisma.ContactWhereInput | null> {
  if (!await userHasGrant(user.id, 'contact', 'access')) return null;
  const { accessibleContactIds } = await getContactScope(user.id, user.orgId, user.role);
  return {
    orgId: user.orgId, mergedInto: null,
    ...(accessibleContactIds && { id: { in: accessibleContactIds } }),
    friends: { none: { orgId: user.orgId, zaloAccount: { orgId: user.orgId, privacyMode: 'main' } } },
  };
}

export function patConversationContactWhere(contact: Prisma.ContactWhereInput | null): Prisma.ConversationWhereInput {
  return contact ? { OR: [{ isVirtual: false }, { contact }] } : { isVirtual: false };
}

export async function patInboxAccountIds(user: NonNullable<FastifyRequest['user']>, nickIds: readonly string[],
  query: Record<string, string>) {
  const multiple = query.accountIds?.split(',').map(id => id.trim()).filter(Boolean);
  const folder = query.folderId ? await prisma.accountFolder.findFirst({
    where: { id: query.folderId, orgId: user.orgId, userId: user.id },
    select: { members: { select: { zaloAccountId: true } } },
  }) : null;
  const folderIds = folder?.members.map(member => member.zaloAccountId) ?? [];
  return nickIds.filter(id => (!query.accountId || id === query.accountId) &&
    (!multiple || multiple.includes(id)) && (!query.folderId || folderIds.includes(id)));
}

export async function listPatConversations(user: NonNullable<FastifyRequest['user']>, nickIds: readonly string[],
  query: Record<string, string>) {
  const { search, threadType, unread, unreplied, tab, statusId, assignedUserId, hasZalo, scoreMin, scoreMax, sortMode,
    dateFrom, dateTo, relationshipKindAny, engagementPattern, stages, stuck, ready, tags, autoTagsAny, zaloLabels } = query;
  const page = Number(query.page ?? 1);
  const limit = Number(query.limit ?? 20);
  const [contactScope, nickScope, filteredNicks] = await Promise.all([
    patContactReadWhere(user),
    getZaloScope(user.id, user.orgId, user.role),
    patInboxAccountIds(user, nickIds, query),
  ]);
  const contains = { contains: search, mode: 'insensitive' } as const;
  const accountIds = filteredNicks.filter(id => nickScope.accessibleIds.includes(id));
  const account: Prisma.ZaloAccountWhereInput = { orgId: user.orgId, archivedAt: null, privacyMode: 'sub', ...zaloContentWhere(user.id) };
  const contactFilters: Prisma.ContactWhereInput[] = [];
  if (statusId) contactFilters.push({ statusId });
  if (stages) contactFilters.push({ statusId: { in: stages.split(',') } });
  if (assignedUserId) contactFilters.push({ assignedUserId });
  if (hasZalo) contactFilters.push({ hasZalo: hasZalo === 'unknown' ? null : hasZalo === 'true' });
  if (engagementPattern) contactFilters.push({ engagementPattern: { in: engagementPattern.split(',') } });
  if (scoreMin || scoreMax || ready === 'true') contactFilters.push({ leadScore: {
    gte: Math.max(scoreMin === undefined ? 0 : Number(scoreMin), ready === 'true' ? 80 : 0), lte: scoreMax === undefined ? 100 : Number(scoreMax),
  } });
  function visibleFriends(condition: Prisma.FriendWhereInput): Prisma.ContactWhereInput {
    return { friends: { some: { orgId: user.orgId, removedAt: null, zaloAccountId: { in: accountIds }, zaloAccount: account,
      ...condition } } };
  }
  if (relationshipKindAny) contactFilters.push(visibleFriends({ relationshipKind: { in: relationshipKindAny.split(',') } }));
  if (stuck === 'true') contactFilters.push(visibleFriends({ stuckSince: { not: null } }));
  if (autoTagsAny) contactFilters.push(visibleFriends({ OR: autoTagsAny.split(',').map(tag => ({ autoTags: { array_contains: [tag] } })) }));
  if (zaloLabels) contactFilters.push(visibleFriends({ OR: zaloLabels.split(',').map(name => ({ zaloLabels: { array_contains: [{ name }] } })) }));
  if (tags) {
    const names = tags.split(',');
    contactFilters.push({ OR: [
      { tags: { array_contains: names } },
      visibleFriends({ OR: [{ crmTagsPerNick: { array_contains: names } },
        ...names.map(name => ({ zaloLabels: { array_contains: [{ name: name.replace(/^🔵\s+/, '') }] } }))] }),
    ] });
  }
  const where: Prisma.ConversationWhereInput = {
    orgId: user.orgId, deletedAt: null,
    zaloAccount: account,
    zaloAccountId: { in: accountIds },
    ...(threadType === 'user' || threadType === 'group' ? { threadType, tab: 'main' } : {}),
    ...(tab === 'main' || tab === 'other' ? { tab } : {}),
    ...((dateFrom || dateTo) && { lastMessageAt: {
      gte: dateFrom ? new Date(dateFrom) : undefined,
      lte: dateTo ? new Date(dateTo + 'T23:59:59.999Z') : undefined,
    } }),
    ...(unread === 'true' && { unreadCount: { gt: 0 } }),
    ...(unreplied === 'true' && { isReplied: false }),
    AND: [patConversationContactWhere(contactScope), ...(contactFilters.length ?
      [contactScope ? { contact: { AND: [contactScope, ...contactFilters] } } : { id: { in: [] } }] : [])],
    ...(search && { OR: [
      { groupName: contains },
      { externalThreadId: contains, isVirtual: false },
      { isVirtual: false, messages: { some: { isDeleted: false, senderType: 'contact', senderName: contains } } },
      ...(contactScope ? [{ contact: { ...contactScope, OR: [{ fullName: contains }, { crmName: contains }, { phone: { contains: search } }] } }] : []),
    ] }),
  };
  const [rows, total] = await Promise.all([
    prisma.conversation.findMany({
      where, orderBy: [...(sortMode === 'unread-first' ? [{ unreadCount: 'desc' as const }] : []),
        { lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
      skip: (page - 1) * limit, take: limit,
      select: {
        id: true, contactId: true, zaloAccountId: true, threadType: true, externalThreadId: true,
        groupName: true, groupMembersCount: true, lastMessageAt: true, unreadCount: true, isReplied: true, isVirtual: true,
        zaloAccount: { select: { id: true, displayName: true, archivedAt: true } },
        pins: { select: { id: true }, take: 1 },
        messages: {
          take: 1, orderBy: [{ zaloMsgIdNum: { sort: 'desc', nulls: 'last' } }, { sentAt: 'desc' }, { id: 'desc' }],
          select: { id: true, zaloMsgId: true, senderType: true, senderName: true, content: true, contentType: true,
            sentAt: true, isDeleted: true, editedAt: true },
        },
      },
    }),
    prisma.conversation.count({ where }),
  ]);
  const contactIds = [...new Set(rows.flatMap(row => row.contactId ? [row.contactId] : []))];
  const contacts = contactScope && contactIds.length ? await prisma.contact.findMany({
    where: { AND: [contactScope, { id: { in: contactIds } }] },
    select: { id: true, fullName: true, crmName: true, statusId: true },
  }) : [];
  const byContactId = new Map(contacts.map(({ id, fullName, crmName, statusId }) => [id, { id, fullName, crmName, statusId }]));
  return {
    conversations: rows.map(row => {
      const contact = row.contactId ? byContactId.get(row.contactId) ?? null : null;
      return {
        id: row.id, contactId: contact?.id ?? null, contact, zaloAccountId: row.zaloAccountId,
        threadType: row.threadType, externalThreadId: row.isVirtual ? null : row.externalThreadId,
        groupName: row.groupName, groupMembersCount: row.groupMembersCount, lastMessageAt: row.lastMessageAt,
        unreadCount: row.unreadCount, isReplied: row.isReplied, isVirtual: row.isVirtual, isPinned: row.pins.length > 0,
        zaloAccount: { id: row.zaloAccount.id, displayName: row.zaloAccount.displayName, archivedAt: row.zaloAccount.archivedAt },
        messages: row.messages.map(message => projectPatMessage(message, row.zaloAccount.displayName)),
      };
    }), total, page, limit,
  };
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function selectScalars(value: unknown, keys: readonly string[]) {
  const row = jsonRecord(value);
  return Object.fromEntries(keys.flatMap(key => {
    const field = row?.[key];
    return ['number', 'string', 'boolean'].includes(typeof field) ? [[key, field]] : [];
  }));
}

function safeMediaUrl(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const relative = value.startsWith('/') && !value.startsWith('//');
  try {
    const url = relative ? new URL(value, 'https://relative.invalid') : new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    if (relative) return url.origin === 'https://relative.invalid' ? url.pathname : undefined;
    return url.origin + url.pathname;
  } catch {
    return undefined;
  }
}

const mediaUrls = ['url', 'href', 'hdUrl', 'normalUrl', 'oriUrl', 'thumb', 'thumbUrl', 'thumbnail', 'stickerUrl', 'stickerSpriteUrl'];
const mediaFields = ['id', 'catId', 'type', 'title', 'caption', 'name', 'fileName', 'size', 'totalSize', 'mime', 'mimeType', 'width', 'height', 'duration', 'action'];

function projectMedia(value: unknown) {
  if (typeof value === 'string') {
    const url = safeMediaUrl(value);
    return url ? { url } : null;
  }
  const row = jsonRecord(value);
  if (!row) return null;
  const urls = Object.fromEntries(mediaUrls.map(key => [key, safeMediaUrl(row[key])]).filter(([, url]) => url !== undefined));
  return { ...selectScalars(row, mediaFields), ...urls };
}

function projectContent(content: string | null, kind: string | undefined) {
  if (!content || kind === 'text') return content;
  if (/^(?:https?:\/\/|\/[^/])/i.test(content)) return safeMediaUrl(content) ?? null;
  if (!/^[\[{]/.test(content.trimStart())) return content;
  try {
    const value: unknown = JSON.parse(content);
    if (Array.isArray(value)) return JSON.stringify(value.map(projectMedia).filter(Boolean));
    return JSON.stringify(projectMedia(value));
  } catch {
    return null;
  }
}

type InboxMessage = {
  id: string; senderType: string; senderName: string | null; zaloMsgId: string | null; content: string | null;
  contentType: string; sentAt: Date; isDeleted: boolean; editedAt: Date | null;
  senderUid?: string | null; sentVia?: string; deliveredAt?: Date | null; seenAt?: Date | null;
  attachments?: unknown; quote?: unknown; metadata?: unknown; mentions?: unknown;
  reactions?: { emoji: string; reactorSource: string | null; reactorId: string; reactorName: string | null }[];
  redacted?: boolean;
};

export function projectPatMessage(message: InboxMessage, nickName: string | null, contactName?: string | null) {
  const senderName = message.redacted ? null : message.senderType === 'self' ? nickName : message.senderName;
  const quote = jsonRecord(message.quote);
  const quoteFields = selectScalars(quote, ['msgId', 'msg_id', 'globalMsgId', 'cliMsgId', 'uidFrom', 'uid_from', 'msgType', 'cliMsgType', 'ts']);
  const quoteText = typeof quote?.content === 'string' ? quote.content : typeof quote?.msg === 'string' ? quote.msg : null;
  const nativeQuoteType = Number(quote?.cliMsgType);
  const quoteType = typeof quote?.msgType === 'string' ? quote.msgType : nativeQuoteType > 1 ? 'media' : 'text';
  return {
    id: message.id, zaloMsgId: message.zaloMsgId, senderType: message.senderType, senderName,
    senderUid: message.senderUid, contentType: message.contentType, sentAt: message.sentAt,
    isDeleted: message.isDeleted, editedAt: message.editedAt, redacted: message.redacted,
    content: message.isDeleted ? null : projectContent(message.content, message.contentType),
    sentVia: message.sentVia, deliveredAt: message.deliveredAt, seenAt: message.seenAt,
    attachments: !message.isDeleted && Array.isArray(message.attachments) ? message.attachments.map(projectMedia).filter(Boolean) : [],
    quote: !message.isDeleted && quote ? { ...quoteFields, content: projectContent(quoteText, quoteType) } : null,
    mentions: !message.isDeleted && Array.isArray(message.mentions) ? message.mentions.map(mention => selectScalars(mention, ['uid', 'pos', 'len', 'type'])) : [],
    reactions: message.reactions?.map(reaction => ({
      emoji: reaction.emoji, reactorSource: reaction.reactorSource,
      reactorId: message.redacted || reaction.reactorSource !== 'zalo' ? null : reaction.reactorId,
      reactorName: message.redacted ? null : reaction.reactorSource === 'zalo' ? reaction.reactorName : nickName,
    })),
    // A CRM name is available only from the recipient's CRM contact read scope.
    senderResolved: message.senderType === 'contact' && !message.redacted ? {
      senderDisplayName: contactName ?? senderName, senderCrmName: contactName ?? null, senderZaloName: senderName,
    } : null,
    metadata: message.metadata ? selectScalars(message.metadata, ['sendStatus', 'failCode', 'failedAt', 'syncedFromNative']) : undefined,
  };
}
