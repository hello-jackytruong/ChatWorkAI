import { createHash } from 'node:crypto';
import { prisma } from '../../shared/database/prisma-client.js';
import { handleIncomingMessage, type IncomingMessage } from '../chat/message-handler.js';
import { loadZaloProfiles } from '../contacts/zalo-profile-capture.js';
import { claimHistoryWriter } from './zalo-history-repository.js';
import { historyMediaUrl } from './zalo-history-media.js';
import { extractAlbumInfo } from './zalo-message-helpers.js';
import type { PhoneArchiveConversation, PhoneArchiveRow } from './zalo-phone-backup.js';
import type { SyncOutcome } from './zalo-sync-operations.js';

type Scope = { orgId: string; accountId: string };
type IdMap = Map<string, Set<string>>;
type ThreadType = IncomingMessage['threadType'];
type PhoneApi = Parameters<typeof loadZaloProfiles>[0] & {
  getNoisedIds(options: { fids?: string[]; gids?: string[] }): Promise<{ fids: string[]; gids: string[] }>;
};
const id = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
const messageId = (value: unknown): value is string => id(value) && BigInt(value) <= 9223372036854775807n;
function* batches<T>(items: T[], size: number) {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

export function phoneConversationIdentity(name: string): { type: ThreadType; owner?: string; peer: string } | null {
  const pkg = /^([34])_([1-9]\d{0,19})_([1-9]\d{0,19})\.db$/.exec(name);
  if (pkg) return { type: pkg[1] === '3' ? 'user' : 'group', owner: pkg[2], peer: pkg[3] };
  const ios = /^(group_)?([1-9]\d{0,19})\.db$/.exec(name);
  return ios ? { type: ios[1] ? 'group' : 'user', peer: ios[2] } : null;
}

function evidence(map: IdMap, raw: string, verified: string) {
  if (!id(raw) || !id(verified)) return;
  const matches = map.get(raw) ?? new Set<string>();
  matches.add(verified);
  map.set(raw, matches);
}

function resolveId(map: IdMap, key: string) {
  const matches = map.get(key);
  return matches?.size === 1 ? [...matches][0] : undefined;
}

function mediaLink(value: unknown) {
  return historyMediaUrl(value)?.href;
}

function fields(value: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(value);
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
  } catch { return {}; }
}

export function phoneMessageContent(row: PhoneArchiveRow, existingType?: string) {
  const network = typeof row.network === 'string' ? row.network : row.network ? Buffer.from(row.network).toString('utf8') : '';
  const start = network.indexOf('{');
  const end = network.lastIndexOf('}');
  const payload = fields(start >= 0 && end >= start ? network.slice(start, end + 1) : network);
  const original = typeof row.content === 'string' ? row.content : '';
  const declared = fields(original);
  const links = [...new Set((network.match(/https:\/\/[A-Za-z0-9.-]+[^\x00-\x20\x7f-\uffff"'<>\\]*/g) ?? [])
    .slice(0, 32).map(mediaLink).filter((link): link is string => !!link))];
  const media: Record<number, string> = { 3: 'image', 6: 'voice', 10: 'sticker', 22: 'file' };
  const kind = existingType ?? media[row.kind] ?? (
    [1, 2, 4, 19, 23].includes(row.kind) && /\.(?:mp4|mov)(?:[?#]|$)/i.test(links[0] ?? '') ? 'video'
    : [1, 2, 4, 19, 23].includes(row.kind) ? 'image'
    : row.kind === 12 && /(?:calltime|misscall|groupcall)/.test(network) ? 'call'
    : row.kind === 12 && /recomm?(?:en|end)ed\.link/.test(network) ? 'link'
    : row.kind === 18 ? 'location' : row.kind === 26 ? 'poll' : 'text');
  if (['image', 'video', 'file', 'voice', 'audio', 'sticker', 'gif'].includes(kind)) {
    const keys = ['hdUrl', 'href', 'normalUrl', 'fileUrl', 'url', 'rawUrl'];
    const url = keys.flatMap(key => [declared[key], payload[key]]).map(mediaLink).find(Boolean)
      ?? mediaLink(original) ?? (links.length === 1 || (kind === 'image' && links.length === 2) ? links[0] : undefined);
    const rawCaption = declared.caption ?? payload.caption ?? declared.description ?? payload.description;
    const rawName = declared.fileName ?? payload.fileName ?? declared.title ?? payload.title;
    const name = typeof rawName === 'string' ? rawName : row.localPath?.split(/[\\/]/).pop();
    const caption = typeof rawCaption === 'string' ? rawCaption :
      kind === 'image' && original && !original.startsWith('[^') && !original.startsWith('{') && !/^https?:/.test(original) ? original : undefined;
    const images = Array.isArray(declared.images) ? declared.images.slice(0, 100).map(item => {
      if (!item || typeof item !== 'object') return { url: mediaLink(item) };
      const image = item as Record<string, unknown>;
      return { url: keys.map(key => mediaLink(image[key])).find(Boolean) };
    }) : undefined;
    const params = typeof declared.params === 'string' ? fields(declared.params) : {};
    const groupKey = params.group_layout_id;
    const index = Number(params.id_in_group);
    const total = Number(params.total_item_in_group);
    const album = params.is_group_layout && typeof groupKey === 'string' && /^[\w.-]{1,100}$/.test(groupKey)
      && Number.isInteger(total) && total > 0 && total <= 100 && Number.isInteger(index) && index >= 0 && index <= total
      ? { is_group_layout: true, group_layout_id: groupKey, total_item_in_group: total, id_in_group: index }
      : undefined;
    return { kind, content: JSON.stringify({ url, caption, name, images, params: album }),
      unsupported: false };
  }
  if (kind === 'text') {
    const system = [15, 20, 24, 36].includes(row.kind);
    return { kind, content: original || (system ? '[Sự kiện Zalo]' : ''), unsupported: row.kind !== 0 && !system };
  }
  const safeFields = ['title', 'description', 'caption', 'address', 'latitude', 'longitude', 'duration', 'callDuration', 'callType'];
  const content: Record<string, string | number> = {};
  for (const key of safeFields) {
    const value = declared[key] ?? payload[key];
    if (typeof value === 'string') content[key] = value.slice(0, 4000);
    else if (typeof value === 'number' && Number.isFinite(value)) content[key] = value;
  }
  if (original && !content.title && !original.startsWith('{')) content.title = original.slice(0, 4000);
  if (kind === 'link') {
    const candidate = declared.href ?? payload.href ?? declared.url ?? payload.url;
    if (typeof candidate === 'string' && candidate.length <= 8192) {
      try {
        const url = new URL(candidate);
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) content.href = url.href;
      } catch { /* Preserve the title when the original link is malformed. */ }
    }
  }
  return { kind, content: JSON.stringify(content), unsupported: !Object.keys(content).length };
}

export async function importPhoneHistory(scope: Scope, api: PhoneApi, ownId: string, conversations: PhoneArchiveConversation[],
  unreadable: number, checkpoint: () => Promise<void>, progress: (result: Record<string, number>) => Promise<void>): Promise<SyncOutcome> {
  const result: Record<string, number> = { messagesFound: 0, messagesImported: 0, messagesDuplicate: 0,
    messagesUnmapped: 0, messagesUnavailable: 0, messagesTimed: 0, messagesUnsupported: 0,
    filesUnrecognized: unreadable, writeErrors: 0 };
  const items = conversations.map(({ key, rows }) => ({ identity: phoneConversationIdentity(key), rows }));
  const fids: IdMap = new Map();
  const gids: IdMap = new Map();
  type Match = { zaloCliMsgId: string | null; senderUid: string | null; senderType: string; contentType: string; isDeleted: boolean; sentAt: Date;
    conversation: { externalThreadId: string | null; threadType: string } };
  const existing = new Map<string, Match[]>();
  const globalIds = [...new Set(items.flatMap(({ rows }) => rows.map(row => row.globalId).filter(messageId)))];
  for (const batch of batches(globalIds, 500)) {
    await checkpoint();
    const matches = await prisma.message.findMany({
      where: { zaloMsgId: { in: batch }, conversation: { orgId: scope.orgId, zaloAccountId: scope.accountId } },
      select: { zaloMsgId: true, zaloCliMsgId: true, senderUid: true, senderType: true, contentType: true, isDeleted: true, sentAt: true,
        conversation: { select: { externalThreadId: true, threadType: true } } },
    });
    for (const match of matches) {
      if (!match.zaloMsgId) continue;
      const prior = existing.get(match.zaloMsgId) ?? [];
      prior.push(match);
      existing.set(match.zaloMsgId, prior);
    }
  }
  const withoutGlobal = [...new Set(items.flatMap(({ rows }) => rows.filter(row => !messageId(row.globalId)).map(row => row.cliId).filter(id)))];
  const byExistingCli = new Map<string, Match[]>();
  for (const batch of batches(withoutGlobal, 500)) {
    await checkpoint();
    const matches = await prisma.message.findMany({
      where: { zaloCliMsgId: { in: batch }, conversation: { orgId: scope.orgId, zaloAccountId: scope.accountId } },
      select: { zaloCliMsgId: true, senderUid: true, senderType: true, contentType: true, isDeleted: true, sentAt: true,
        conversation: { select: { externalThreadId: true, threadType: true } } },
    });
    for (const match of matches) {
      if (!match.zaloCliMsgId) continue;
      const prior = byExistingCli.get(match.zaloCliMsgId) ?? [];
      prior.push(match);
      byExistingCli.set(match.zaloCliMsgId, prior);
    }
  }
  const rawUsers = new Set<string>();
  const rawGroups = new Set<string>();
  for (const { identity, rows } of items) {
    if (!identity || (identity.owner && identity.owner !== ownId)) continue;
    if (!identity.owner) (identity.type === 'user' ? rawUsers : rawGroups).add(identity.peer);
    for (const row of rows) {
      if (id(row.senderId)) rawUsers.add(row.senderId);
      if (!id(row.cliId) || !messageId(row.globalId) || !id(row.senderId)) continue;
      const matched = existing.get(row.globalId)?.filter(entry => entry.zaloCliMsgId === row.cliId
        && entry.conversation.threadType === identity.type && id(entry.conversation.externalThreadId));
      if (matched?.length !== 1) continue;
      const match = matched[0];
      if (identity.type === 'group' || row.senderId === identity.peer || match.senderType === 'self') {
        evidence(identity.type === 'user' ? fids : gids, identity.peer, match.conversation.externalThreadId!);
        if (match.senderType === 'self') evidence(fids, row.senderId, ownId);
        else if (id(match.senderUid)) evidence(fids, row.senderId, match.senderUid);
      }
    }
  }
  for (const [raw, map, field] of [[rawUsers, fids, 'fids'], [rawGroups, gids, 'gids']] as const) {
    const safe = [...raw].filter(value => Number.isSafeInteger(Number(value)) && !map.has(value));
    for (const batch of batches(safe, 100)) {
      await checkpoint();
      const response = await api.getNoisedIds({ [field]: batch }).catch(() => null);
      if (!Array.isArray(response?.[field]) || response[field].length !== batch.length) continue;
      for (const [index, candidate] of response[field].entries()) evidence(map, batch[index], candidate);
    }
  }
  const threads = items.map(({ identity, rows }) => {
    const mapping = identity?.type === 'group' ? gids : fids;
    const threadId: string | undefined = identity && (!identity.owner || identity.owner === ownId)
      ? mapping.has(identity.peer) ? resolveId(mapping, identity.peer) : identity.owner ? identity.peer : undefined
      : undefined;
    return { identity, rows, threadId };
  });
  const profiles = await loadZaloProfiles(api, threads.flatMap(({ identity, threadId }) =>
    identity?.type === 'user' && threadId && threadId !== ownId ? [threadId] : []), checkpoint);
  const writer = await claimHistoryWriter(scope, checkpoint);
  for (const { identity, rows, threadId } of threads) {
    result.messagesFound += rows.length;
    if (!identity || !threadId) { result.messagesUnmapped += rows.length; continue; }
    const profile = identity.type === 'user' ? profiles.get(threadId) : undefined;
    const byCli = new Map<string, PhoneArchiveRow | null>();
    for (const row of rows) if (id(row.cliId)) byCli.set(row.cliId, byCli.has(row.cliId) ? null : row);
    for (const row of rows) {
      await checkpoint();
      const timestamp = Number(row.timestamp);
      const ttl = Number(row.ttl);
      const plaintext = row.encrypted === '' || row.encrypted === 0 || row.encrypted === '0';
      if (Number.isSafeInteger(ttl) && ttl > 0) {
        result.messagesTimed++; result.messagesUnavailable++; continue;
      }
      if (!plaintext || !Number.isSafeInteger(timestamp) || timestamp < 946684800000 ||
          timestamp > Date.now() + 86400000 || !Number.isSafeInteger(ttl) || ttl !== 0) {
        result.messagesUnavailable++; continue;
      }
      const senderUid: string | undefined = id(row.senderId) ? resolveId(fids, row.senderId)
        ?? (identity.owner && (row.senderId === ownId || (identity.type === 'user' && row.senderId === threadId)) ? row.senderId : undefined) : undefined;
      if (!senderUid || (identity.type === 'user' && senderUid !== ownId && senderUid !== threadId)) {
        result.messagesUnmapped++; continue;
      }
      if (!messageId(row.globalId) && id(row.cliId)) {
        const match = byExistingCli.get(row.cliId)?.filter(entry =>
          entry.conversation.externalThreadId === threadId && entry.conversation.threadType === identity.type
          && (entry.senderUid === senderUid || (entry.senderType === 'self' && senderUid === ownId))
          && Math.abs(entry.sentAt.getTime() - timestamp) <= 60_000 && (row.status >= 0 || entry.isDeleted));
        if (match?.length === 1) { result.messagesDuplicate++; continue; }
      }
      if (row.status < 0) { result.messagesUnsupported++; continue; }
      const stableSystem = [15, 20, 24, 36].includes(row.kind) && id(row.cliId);
      const globalId = messageId(row.globalId) ? row.globalId : stableSystem
        ? 'phone:' + createHash('sha256').update(JSON.stringify([threadId, senderUid, row.cliId, timestamp])).digest('hex')
        : null;
      if (!globalId) { result.messagesUnsupported++; continue; }
      const known = existing.get(globalId);
      const prior = known?.find(entry => entry.conversation.externalThreadId === threadId && entry.conversation.threadType === identity.type);
      if (known?.length && !prior) { result.messagesUnmapped++; continue; }
      if (prior?.isDeleted) { result.messagesDuplicate++; continue; }
      const normalized = phoneMessageContent(row, prior?.contentType);
      if ((normalized.unsupported || !normalized.content) && !prior) { result.messagesUnsupported++; continue; }
      const quoted = id(row.reference) ? byCli.get(row.reference) : undefined;
      const quote = quoted && messageId(quoted.globalId) && Number(quoted.ttl) <= 0 && quoted.status >= 0
        ? { globalMsgId: quoted.globalId, cliMsgId: quoted.cliId }
        : undefined;
      const album = extractAlbumInfo(normalized.kind, fields(normalized.content));
      try {
        const inserted = await handleIncomingMessage({
          accountId: scope.accountId, senderUid, senderName: senderUid === ownId ? '' : profile?.zaloName ?? '',
          recipientName: profile?.zaloName ?? undefined, contactZaloDisplayName: profile?.zaloName ?? undefined,
          contactZaloAvatarUrl: profile?.avatar ?? undefined, content: normalized.content,
          contentType: normalized.kind, msgId: globalId, cliMsgId: id(row.cliId) ? row.cliId : undefined,
          timestamp, isSelf: senderUid === ownId, threadType: identity.type, threadId, quote, ...album,
          isBackfill: true, archiveHistoryMedia: true, historyWriter: writer, historyCheckpoint: checkpoint, throwOnFailure: true,
        });
        if (inserted) result.messagesImported++;
        else result.messagesDuplicate++;
      } catch { result.writeErrors++; }
    }
    await progress({ ...result });
  }
  const partial = result.writeErrors || result.messagesUnmapped || result.messagesUnavailable > result.messagesTimed ||
    result.messagesUnsupported || unreadable;
  return partial ? { status: 'partial', code: 'ZALO_PHONE_IMPORT_PARTIAL', result }
    : { status: 'completed', result };
}
