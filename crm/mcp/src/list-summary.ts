import { z } from 'zod';

export const listDetail = z.enum(['summary', 'full']).optional();

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function pick(row: RecordValue, fields: readonly string[]): RecordValue {
  return Object.fromEntries(fields.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]]));
}

function pickNested(value: unknown, fields: readonly string[]) {
  return isRecord(value) ? pick(value, fields) : value;
}

function pickList(value: unknown, fields: readonly string[]) {
  return Array.isArray(value) ? value.map((row) => pickNested(row, fields)) : value;
}

function messageMetadata(value: unknown) {
  if (!isRecord(value)) return value;
  return {
    ...pick(value, ['sendStatus', 'failReason', 'failCode', 'failedAt', 'syncedFromNative']),
    sender: pickNested(value.sender, ['kind', 'name', 'detail']),
  };
}

const pagination = ['total', 'page', 'limit', 'hasMore', 'nextCursor'];
const contactIdentity = ['id', 'fullName', 'crmName', 'phone', 'phone2', 'phone3', 'email',
  'zaloUid', 'zaloGlobalId', 'zaloUsername', 'redacted'];
const messageContent = ['id', 'zaloMsgId', 'senderUid', 'senderName', 'senderType', 'content', 'contentType', 'sentAt',
  'isDeleted', 'deletedAt', 'editedAt', 'redacted', 'attachments', 'quote', 'mentions'];

const projections = {
  contacts: (row: RecordValue) => ({
    ...pick(row, [...contactIdentity, 'status', 'statusId', 'hasZalo', 'displayHasZalo', 'tags', 'source', 'lastActivity',
      'lastInboundAt', 'lastInboundPreview', 'lastInboundMessageId',
      'lastOutboundAt', 'lastOutboundPreview', 'lastOutboundMessageId']),
    statusRef: pickNested(row.statusRef, ['id', 'name']),
    displayStatus: pickNested(row.displayStatus, ['id', 'name']),
  }),
  conversations: (row: RecordValue) => ({
    ...pick(row, ['id', 'contactId', 'zaloAccountId', 'threadType', 'externalThreadId', 'groupName',
      'groupMembersCount', 'lastMessageAt', 'lastMessageContent', 'unreadCount', 'isReplied', 'isPinned', 'isVirtual', 'redacted']),
    contact: pickNested(row.contact, [...contactIdentity, 'statusId']),
    zaloAccount: pickNested(row.zaloAccount, ['id', 'displayName', 'archivedAt']),
    friendship: pickNested(row.friendship, ['id', 'aliasInNick', 'relationshipKind', 'friendshipStatus']),
    messages: pickList(row.messages, messageContent),
  }),
  messages: (row: RecordValue) => ({
    ...pick(row, [...messageContent, 'conversationId', 'sentVia', 'repliedByUserId', 'deliveredAt', 'seenAt',
      'albumKey', 'albumIndex', 'albumTotal', 'isLocal']),
    senderResolved: pickNested(row.senderResolved, ['senderDisplayName', 'senderCrmName', 'senderZaloName']),
    repliedBy: pickNested(row.repliedBy, ['id', 'fullName']),
    reactions: pickList(row.reactions, ['emoji', 'reactorId', 'reactorName', 'reactorSource']),
    metadata: messageMetadata(row.metadata),
  }),
};

export function listSummary(result: unknown, key: keyof typeof projections) {
  if (!isRecord(result)) return result;
  const rows = result[key];
  if (!Array.isArray(rows) || !rows.every(isRecord)) return result;
  return {
    ...pick(result, pagination),
    [key]: rows.map((row) => projections[key](row)),
    detail: 'summary',
  };
}
