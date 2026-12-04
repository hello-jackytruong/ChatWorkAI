/**
 * zalo-history-backfill.ts — initial history seeding for fresh accounts.
 *
 * On first connect (or via manual sync endpoint) fetches:
 *   - All friends → upsert contacts (no message history; zca-js has no 1-1 history API)
 *   - All groups → upsert contact-stub + conversation + recent message history
 *
 * Idempotent: re-running is safe — message-handler dedup guards prevent duplicates.
 * Fire-and-forget callable: errors are logged, not propagated.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import { handleIncomingMessage } from '../chat/message-handler.js';
import { loadZaloProfiles, type NormalizedZaloProfile } from '../contacts/zalo-profile-capture.js';
import { detectContentType, extractAlbumInfo } from './zalo-message-helpers.js';

import { getRedis } from '../../shared/redis-client.js';
import { claimHistoryWriter, type HistoryWriter } from './zalo-history-repository.js';
import { ZaloSyncOperations } from './zalo-sync-operations.js';
import { groupHistoryEntries, scanGroupHistory } from './zalo-history-pages.js';

const INITIAL_GROUP_LIMIT = 50;
const MESSAGES_PER_GROUP = 50;
const INITIAL_DM_PAGES = 50;
const DM_PAGE_TIMEOUT_MS = 15_000;

// ThreadType from zca-js: 0 = User (DM), 1 = Group
const THREAD_TYPE_USER = 0;

export interface BackfillResult {
  friendsSynced: number;
  groupsSynced: number;
  messagesBackfilled: number;
  dmPagesRequested: number;
  errors: number;
  groupPagesRequested?: number;
  groupsRestricted?: number;
  oldestMessageAt?: number;
  newestMessageAt?: number;
}

type StrictBackfill = {
  result: BackfillResult;
  checkpoint: () => Promise<void>;
  fenceCheck?: () => Promise<void>;
  progress?: () => Promise<void>;
  groupCursor?: (groupId: string) => Promise<string | null>;
  saveGroupCursor?: (groupId: string, cursor: string) => Promise<void>;
};
const consumedListeners = new WeakSet<object>();
export const isHistoryPageClaimed = (listener: object, threadType: number) =>
  threadType === THREAD_TYPE_USER && consumedListeners.has(listener);

function recordRange(result: BackfillResult, timestamp: number) {
  result.oldestMessageAt = Math.min(result.oldestMessageAt ?? timestamp, timestamp);
  result.newestMessageAt = Math.max(result.newestMessageAt ?? timestamp, timestamp);
}
interface PumpStats {
  pagesRequested: number; messagesInserted: number; messagesReceived: number; errors: number;
}

/**
 * Drives Zalo's `requestOldMessages` pagination AND directly persists each
 * incoming batch via `handleIncomingMessage`. This bypasses the main listener's
 * `old_messages` handler so insertion is deterministic and counted.
 */
async function pumpOldMessages(api: any, threadType: number, accountId: string, strict?: StrictBackfill, maintenanceCheckpoint?: () => Promise<void>, writer?: HistoryWriter): Promise<PumpStats> {
  return new Promise((resolve, reject) => {
    const checkpoint = strict?.checkpoint ?? maintenanceCheckpoint;
    const stats: PumpStats = { pagesRequested: 0, messagesInserted: 0, messagesReceived: 0, errors: 0 };
    const requestedCursors = new Set<string>();
    const profilesSeen = new Map<string, NormalizedZaloProfile | undefined>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let finished = false;
    let handling = false;

    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      api.listener.off?.('old_messages', onPage);
      consumedListeners.delete(api.listener);
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(stats);
    };

    const resetIdleTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (strict) stats.errors++;
        finish();
      }, DM_PAGE_TIMEOUT_MS);
    };

    const requestPage = async (cursor: string | null): Promise<boolean> => {
      const c = (cursor ?? '').trim();
      if (c && requestedCursors.has(c)) return false;
      if (c) requestedCursors.add(c);
      await checkpoint?.();
      try {
        stats.pagesRequested++;
        resetIdleTimer();
        api.listener.requestOldMessages(threadType, c || null);
        return true;
      } catch (err) {
        logger.warn(`[backfill:${accountId}] requestOldMessages failed:`, err);
        return false;
      }
    };

    const onPage = AsyncLocalStorage.bind(async (messages: any[], type: number, hasMore?: boolean) => {
      if (finished || type !== threadType || handling) return;
      handling = true;
      if (timer) clearTimeout(timer);
      if (!Array.isArray(messages) || messages.length === 0) {
        // The SDK also emits false when the provider marker is absent.
        // An empty page cannot prove that all historical messages were available.
        if (strict || hasMore !== false) stats.errors++;
        finish();
        return;
      }
      try { await checkpoint?.(); } catch (error) { finish(error); return; }

      const threadTypeLabel = threadType === THREAD_TYPE_USER ? 'user' : 'group';
      try {
        if (threadTypeLabel === 'user') {
          const peers = messages.map(m => String(m?.threadId || (m?.isSelf ? m?.data?.idTo : m?.data?.uidFrom) || ''));
          const unseen = [...new Set(peers)].filter(uid => !profilesSeen.has(uid));
          const profiles = await loadZaloProfiles(api, unseen, checkpoint);
          for (const uid of unseen) profilesSeen.set(uid, profiles.get(uid));
        }
      } catch (error) { finish(error); return; }
      stats.messagesReceived += messages.length;
      logger.info(`[backfill:${accountId}] DM page received: ${messages.length} message(s) (received total=${stats.messagesReceived})`);

      // Persist each message directly. Use senderUid as fallback threadId for
      // self messages, since Zalo's payload puts the peer in idTo.
      for (const m of messages) {
        try {
          const isSelf = Boolean(m?.isSelf);
          const senderUid = String(m?.data?.uidFrom || '');
          const threadId = String(m?.threadId || (isSelf ? m?.data?.idTo : senderUid) || '');
          const id = String(m?.data?.msgId ?? '');
          const timestamp = Number(m?.data?.ts);
          if (!threadId || !senderUid || !id || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
            stats.errors++;
            continue;
          }
          await checkpoint?.();

          const rawContent = m?.data?.content;
          const content =
            typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent || '');
          const contentType = detectContentType(m?.data?.msgType, rawContent);
          const album = extractAlbumInfo(contentType, rawContent);
          const profile = profilesSeen.get(threadId);

          const inserted = await handleIncomingMessage({
            accountId,
            senderUid,
            senderName: m?.data?.dName || (!isSelf ? profile?.zaloName : '') || '',
            recipientName: profile?.zaloName ?? undefined,
            contactZaloDisplayName: profile?.zaloName ?? undefined,
            contactZaloAvatarUrl: profile?.avatar ?? undefined,
            content,
            contentType,
            msgId: id,
            cliMsgId: m?.data?.cliMsgId ? String(m.data.cliMsgId) : undefined,
            timestamp,
            isSelf,
            threadId,
            threadType: threadTypeLabel as 'user' | 'group',
            attachments: [],
            quote: m?.data?.quote,
            albumKey: album.albumKey,
            albumIndex: album.albumIndex,
            albumTotal: album.albumTotal,
            isBackfill: true,
            throwOnFailure: !!checkpoint, historyWriter: writer, archiveHistoryMedia: !!strict,
          });
          if (strict) recordRange(strict.result, timestamp);
          if (inserted) {
            stats.messagesInserted++;
            if (strict) strict.result.messagesBackfilled++;
          }
        } catch (err) {
          if (strict) stats.errors++;
          logger.warn(`[backfill:${accountId}] DM insert failed:`, err);
        }
      }

      try {
        if (strict) {
          strict.result.dmPagesRequested = stats.pagesRequested;
          await strict.progress?.();
        }
        if (hasMore === false) {
          if (strict) stats.errors++; // The public event has no request correlation or coverage marker.
          finish();
          return;
        }
        if (hasMore !== true || (!strict && stats.pagesRequested >= INITIAL_DM_PAGES)) {
          stats.errors++;
          finish();
          return;
        }
        // The pinned SDK supplies hasMore, but no correlation or cursor field.
        // Its source-level SDK contract uses the final row's actionId.
        const next = String(messages.at(-1)?.data?.actionId ?? '');
        handling = false;
        if (/^\d+$/.test(next) && await requestPage(next)) return;
        stats.errors++;
        finish();
      } catch (error) {
        finish(error);
      }
    });

    if (consumedListeners.has(api.listener)) {
      resolve({ ...stats, errors: 1 });
      return;
    }
    consumedListeners.add(api.listener);
    api.listener.on('old_messages', onPage);
    void requestPage(null).then(requested => {
      if (requested) return;
      if (strict) stats.errors++;
      finish();
    }, finish);
  });
}

export async function backfillAccountHistory(api: any, accountId: string, strict?: StrictBackfill, maintenanceCheckpoint?: () => Promise<void>,
  maintenanceFence?: () => Promise<void>,
): Promise<BackfillResult> {
  const checkpoint = strict?.checkpoint ?? maintenanceCheckpoint;
  const result: BackfillResult = strict?.result ?? {
    friendsSynced: 0,
    groupsSynced: 0,
    messagesBackfilled: 0,
    dmPagesRequested: 0,
    errors: 0,
  };

  const account = await prisma.zaloAccount.findUnique({
    where: { id: accountId },
    select: { orgId: true },
  });
  if (!account) {
    if (strict) result.errors++;
    logger.warn(`[backfill:${accountId}] Account not found`);
    return result;
  }

  await checkpoint?.();
  const fence = strict?.fenceCheck ?? maintenanceFence ?? checkpoint;
  const writer = fence ? await claimHistoryWriter({ orgId: account.orgId, accountId }, fence) : undefined;

  // ── 1. Sync friends → contacts ─────────────────────────────────────────
  await checkpoint?.();
  try {
    const friendsRaw = await api.getAllFriends();
    const friends = Array.isArray(friendsRaw) ? friendsRaw : Object.values(friendsRaw || {});
    for (const friend of friends as any[]) {
      await checkpoint?.();
      const uid = String(friend?.userId || friend?.uid || '');
      if (!uid) continue;

      const zaloName = friend?.zaloName || friend?.zalo_name || friend?.displayName || friend?.display_name || '';
      const avatar = friend?.avatar || '';
      const phone = friend?.phoneNumber || '';
      const globalId = friend?.globalId || '';
      const username = friend?.username || '';

      try {
        // Wave 1.5-B (B7 fix): dùng central resolver thay vì Contact.zaloUid only dedup
        const { resolveOrCreateContact } = await import('../contacts/resolve-contact.js');
        await resolveOrCreateContact({
          orgId: account.orgId,
          zaloAccountId: accountId,
          zaloUidInNick: uid,
          zaloGlobalId: globalId || null,
          zaloUsername: username || null,
          phone: phone || null,
          fallbackFullName: zaloName || null,
          fallbackAvatarUrl: avatar || null,
          enrichViaGetUserInfo: false,
        });
        result.friendsSynced++;
      } catch (err) {
        result.errors++;
        logger.warn(`[backfill:${accountId}] Friend ${uid} upsert failed:`, err);
      }
    }
  } catch (err) {
    result.errors++;
    logger.warn(`[backfill:${accountId}] getAllFriends failed:`, err);
  }

  // ── 2. Sync groups → conversations + history ───────────────────────────
  let groups: ReturnType<typeof groupHistoryEntries> = [];
  await checkpoint?.();
  try {
    const groupsRaw = await api.getAllGroups();
    groups = groupHistoryEntries(groupsRaw);
  } catch (err) {
    result.errors++;
    logger.warn(`[backfill:${accountId}] getAllGroups failed:`, err);
  }

  const groupSubset = strict ? groups : groups.slice(0, INITIAL_GROUP_LIMIT);
  for (const group of groupSubset) {
    const groupId = group.groupId;
    if (!groupId) continue;
    await checkpoint?.();

    try {
      const groupName = group.name || group.groupName;
      const groupAvatar = group?.avt || group?.avatar || null;
      const membersCount = group?.totalMember ?? group?.memberCount ?? null;

      const visit = async (messages: any[]) => {
        const beforeErrors = result.errors;
        for (const msg of messages) {
        try {
          const zaloMsgId = String(msg?.data?.msgId ?? '');
          const timestamp = Number(msg?.data?.ts);
          if (!zaloMsgId || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
            result.errors++;
            continue;
          }
          await checkpoint?.();

          const rawContent = msg?.data?.content;
          const content =
            typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent || '');
          const contentType = detectContentType(msg?.data?.msgType, rawContent);
          const album = extractAlbumInfo(contentType, rawContent);

          const inserted = await handleIncomingMessage({
            accountId,
            senderUid: String(msg?.data?.uidFrom || ''),
            senderName: msg?.data?.dName || '',
            content,
            contentType,
            msgId: zaloMsgId,
            timestamp,
            isSelf: Boolean(msg?.isSelf),
            threadId: groupId,
            threadType: 'group',
            groupName,
            groupAvatarUrl: groupAvatar || undefined,
            groupMembersCount: typeof membersCount === 'number' ? membersCount : undefined,
            attachments: [],
            quote: msg?.data?.quote,
            albumKey: album.albumKey,
            albumIndex: album.albumIndex,
            albumTotal: album.albumTotal,
            isBackfill: true,
            throwOnFailure: !!checkpoint, historyWriter: writer, archiveHistoryMedia: !!strict,
          });
          recordRange(result, timestamp);
          if (inserted) result.messagesBackfilled++;
        } catch (err) {
          result.errors++;
          logger.warn(`[backfill:${accountId}] Group ${groupId} message insert failed:`, err);
        }
        }
        if (strict) {
          await strict.progress?.();
          if (result.errors > beforeErrors) throw new Error('ZALO_HISTORY_PAGE_INCOMPLETE');
        }
      };
      if (strict) {
        const cursor = await strict.groupCursor?.(groupId);
        if (cursor === 'done') continue;
        const scan = await scanGroupHistory(async cursor => {
          await strict.checkpoint();
          const page = await api.getGroupChatHistory(groupId, {
            count: MESSAGES_PER_GROUP, maxPages: 1, cursor, useOldEndpoint: cursor !== '0',
          });
          result.groupPagesRequested = (result.groupPagesRequested ?? 0) + 1;
          await strict.checkpoint();
          return page;
        }, visit, {
          cursor: cursor ?? '0',
          save: async next => {
            await strict.checkpoint();
            if (strict.saveGroupCursor && writer) await writer(() => strict.saveGroupCursor!(groupId, next));
          },
        });
        if (!scan.complete) result.errors++;
        if (scan.restricted) result.groupsRestricted = (result.groupsRestricted ?? 0) + 1;
      } else {
        const page = await api.getGroupChatHistory(groupId, MESSAGES_PER_GROUP);
        await visit(page?.groupMsgs || page?.data?.groupMsgs || []);
      }
      result.groupsSynced++;
    } catch (err) {
      result.errors++;
      logger.warn(`[backfill:${accountId}] Group ${groupId} history fetch failed:`, err);
    }
  }

  // ── 3. DM history via requestOldMessages pagination ────────────────────
  // Zalo pushes batches via `old_messages` event; the listener handler in
  // zalo-listener-factory persists them. We only drive cursor pagination.
  let dmReceived = 0;
  await checkpoint?.();
  try {
    if (api?.listener?.requestOldMessages) {
      const stats = await pumpOldMessages(api, THREAD_TYPE_USER, accountId, strict, maintenanceCheckpoint, writer);
      result.dmPagesRequested = stats.pagesRequested;
      dmReceived = stats.messagesReceived;
      result.errors += stats.errors;
      if (!strict) result.messagesBackfilled += stats.messagesInserted;
    } else {
      if (strict) result.errors++;
      logger.warn(`[backfill:${accountId}] api.listener.requestOldMessages unavailable — skipping DM backfill`);
    }
  } catch (err) {
    if (strict) throw err;
    result.errors++;
    logger.warn(`[backfill:${accountId}] DM pump failed:`, err);
  }

  // Sanity check: verify what actually landed in DB for this account
  const dbCounts = await tenantTransaction(async (tx) => {
    const conversations = await tx.conversation.count({ where: { zaloAccountId: accountId } });
    const messages = await tx.message.count({
      where: { conversation: { zaloAccountId: accountId } },
    });
    return [conversations, messages] as [number, number];
  }).catch(() => [0, 0] as [number, number]);

  logger.info(
    `[backfill:${accountId}] Done — friends=${result.friendsSynced} groups=${result.groupsSynced} ` +
    `dmReceived=${dmReceived} dmPages=${result.dmPagesRequested} errors=${result.errors} ` +
    `| DB now has ${dbCounts[0]} conversation(s), ${dbCounts[1]} message(s) for this account`,
  );
  return result;
}

/**
 * Backfill only if account has no conversations yet (first-time login).
 * Returns true if backfill was triggered.
 */
export async function backfillIfEmpty(api: any, accountId: string, isCurrent: () => boolean): Promise<boolean> {
  const existing = await prisma.conversation.count({ where: { zaloAccountId: accountId } });
  if (existing > 0) return false;

  const account = await prisma.zaloAccount.findUnique({ where: { id: accountId }, select: { orgId: true } });
  const redis = await getRedis();
  if (!account || redis?.status !== 'ready') return false;
  const result = await new ZaloSyncOperations(redis).maintain({ orgId: account.orgId, accountId }, async checkpoint => {
    const existing = await prisma.conversation.count({ where: { zaloAccountId: accountId } });
    if (existing > 0) return false;
    await backfillAccountHistory(api, accountId, undefined, async () => {
      await checkpoint();
      if (!isCurrent()) throw new Error('ZALO_SYNC_SESSION_CHANGED');
    });
    return true;
  });
  return result?.value ?? false;
}
