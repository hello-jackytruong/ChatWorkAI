/**
 * event-buffer.ts — Event batching for typing indicators + reactions.
 * Uses Redis pub/sub when REDIS_URL is set, otherwise in-memory Maps.
 * Aggregates high-frequency Socket.IO events to prevent event storms.
 */
import type { Server } from 'socket.io';
import type { RedisClient } from './redis-client.js';
import { logger } from './utils/logger.js';
import { getRedis } from './redis-client.js';
import { prisma } from './database/prisma-client.js';
import { getTenantContext, withTenant } from './tenant/tenant-context.js';
import { emitNickEvent } from './realtime/emit-scoped.js';

interface TypingEntry {
  userId: string;
  userName: string;
  expiresAt: number;
  orgId: string;
}

const FLUSH_INTERVAL_MS = 1_000;
const TYPING_TTL_MS = 5_000;

// In-memory fallback buffers
const memTyping = new Map<string, Map<string, TypingEntry>>();
const memReactions = new Map<string, { orgId: string; msgId: string; conversationId: string; reactions: Array<{ userId: string; userName: string; reaction: string; action: 'add' | 'remove' }> }>();

let flushTimer: ReturnType<typeof setInterval> | null = null;
let ioRef: Server | null = null;
let redis: RedisClient | null = null;
let flushing = false;

const TYPING_KEY = (convId: string) => `eb:typing:${convId}`;
const REACTION_KEY = (convId: string) => `eb:react:${convId}`;

const REACTION_ALIASES: Record<string, string> = {
  heart: '❤️',
  like: '👍',
  haha: '😆',
  wow: '😮',
  sad: '😭',
  angry: '😡',
};

function normalizeReaction(reaction: string): string {
  return REACTION_ALIASES[reaction.toLowerCase()] ?? reaction;
}

/** Lấy Socket.IO server đã đăng ký (null nếu chưa start). Cho module khác emit
 *  org-scoped event mà không phải truyền io qua nhiều call-site (2026-06-06). */
export function getIo(): Server | null {
  return ioRef;
}

async function start(io: Server): Promise<void> {
  ioRef = io;
  if (flushTimer) return;
  redis = await getRedis();
  flushTimer = setInterval(() => { void flush(); }, FLUSH_INTERVAL_MS);
  logger.info('[event-buffer] Started (mode: %s)', redis ? 'redis' : 'in-memory');
}

function stop(): void {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  memTyping.clear();
  memReactions.clear();
  ioRef = null;
  redis = null;
  logger.info('[event-buffer] Stopped');
}

async function recordTyping(conversationId: string, userId: string, userName: string, orgId: string): Promise<void> {
  const entry: TypingEntry = { userId, userName, orgId, expiresAt: Date.now() + TYPING_TTL_MS };

  if (redis) {
    try {
      await redis.hset(TYPING_KEY(conversationId), userId, JSON.stringify(entry));
      await redis.pexpire(TYPING_KEY(conversationId), TYPING_TTL_MS * 2);
      return;
    } catch { /* fall through to in-memory */ }
  }

  let convTypers = memTyping.get(conversationId);
  if (!convTypers) {
    convTypers = new Map();
    memTyping.set(conversationId, convTypers);
  }
  convTypers.set(userId, entry);
}

async function clearTyping(conversationId: string, userId: string): Promise<void> {
  if (redis) {
    try {
      await redis.hdel(TYPING_KEY(conversationId), userId);
      return;
    } catch { /* fall through */ }
  }

  const convTypers = memTyping.get(conversationId);
  if (convTypers) {
    convTypers.delete(userId);
    if (convTypers.size === 0) memTyping.delete(conversationId);
  }
}

async function recordReaction(
  conversationId: string, msgId: string,
  userId: string, userName: string,
  reaction: string, action: 'add' | 'remove' = 'add',
): Promise<void> {
  const orgId = getTenantContext()?.orgId;
  if (!orgId || orgId === '*') return;
  const entry = JSON.stringify({ userId, userName, reaction: normalizeReaction(reaction), action });

  if (redis) {
    try {
      const key = REACTION_KEY(conversationId);
      await redis.hset(key, { msgId, orgId });
      await redis.rpush(`${key}:list`, entry);
      await redis.pexpire(key, FLUSH_INTERVAL_MS * 3);
      await redis.pexpire(`${key}:list`, FLUSH_INTERVAL_MS * 3);
      return;
    } catch { /* fall through */ }
  }

  let batch = memReactions.get(conversationId);
  if (!batch || batch.msgId !== msgId) {
    batch = { orgId, msgId, conversationId, reactions: [] };
    memReactions.set(conversationId, batch);
  }
  batch.reactions.push({ userId, userName, reaction, action });
}

async function flush(): Promise<void> {
  if (!ioRef || flushing) return;
  flushing = true;
  try {
    if (redis) await flushRedis();
    await flushMemory();
  } catch (err) {
    logger.warn('[event-buffer] Flush failed:', err);
  } finally {
    flushing = false;
  }
}

async function emitConversationEvent(orgId: string, conversationId: string, event: string, payload: Record<string, unknown>): Promise<void> {
  if (!ioRef || !orgId || orgId === '*') return;
  const conversation = await withTenant(orgId, () => prisma.conversation.findFirst({
    where: { id: conversationId, orgId },
    select: { zaloAccountId: true },
  }));
  if (conversation) {
    await emitNickEvent(ioRef, { orgId, accountId: conversation.zaloAccountId }, event, { ...payload, conversationId });
  }
}

async function flushMemory(): Promise<void> {
  const now = Date.now();
  for (const [conversationId, typers] of memTyping) {
    const orgId = typers.values().next().value?.orgId;
    for (const [uid, entry] of typers) {
      if (entry.expiresAt <= now || entry.orgId !== orgId) typers.delete(uid);
    }
    if (typers.size === 0) memTyping.delete(conversationId);
    if (orgId) await emitConversationEvent(orgId, conversationId, 'chat:typing', {
      typers: Array.from(typers.values()).map(({ userId, userName }) => ({ userId, userName })),
    });
  }

  // Clear the captured batches before awaiting sends. New reactions can arrive during a flush.
  const batches = Array.from(memReactions.values());
  memReactions.clear();
  for (const batch of batches) {
    if (batch.reactions.length > 0) {
      await emitConversationEvent(batch.orgId, batch.conversationId, 'chat:reactions', {
        msgId: batch.msgId,
        reactions: batch.reactions.map(reaction => ({
          ...reaction,
          reaction: normalizeReaction(reaction.reaction),
        })),
      });
    }
  }
}

async function flushRedis(): Promise<void> {
  if (!redis) return;
  const now = Date.now();

  try {
    // Typing: scan all typing keys
    const typingKeys = await scanKeys('eb:typing:*');
    for (const key of typingKeys) {
      const conversationId = key.replace('eb:typing:', '');
      const entries = await redis.hgetall(key);
      const active: Array<{ userId: string; userName: string }> = [];
      let orgId: string | undefined;

      for (const [uid, raw] of Object.entries(entries)) {
        const entry = JSON.parse(raw as string) as TypingEntry;
        orgId ??= entry.orgId;
        if (!entry.orgId || entry.orgId !== orgId || entry.expiresAt <= now) {
          await redis.hdel(key, uid);
        } else {
          active.push({ userId: entry.userId, userName: entry.userName });
        }
      }

      if (orgId) {
        await emitConversationEvent(orgId, conversationId, 'chat:typing', { typers: active });
      }
    }

    // Reactions: scan all reaction keys
    const reactKeys = await scanKeys('eb:react:*');
    const processed = new Set<string>();
    for (const key of reactKeys) {
      const base = key.replace(/:list$/, '');
      if (processed.has(base)) continue;
      processed.add(base);

      const conversationId = base.replace('eb:react:', '');
      const [msgId, orgId] = await redis.hmget(base, 'msgId', 'orgId');
      const listKey = `${base}:list`;
      const items = await redis.lrange(listKey, 0, -1);

      await redis.del(base, listKey);
      if (orgId && msgId && items.length > 0) {
        const reactions = items.map((i: string) => {
          const parsed = JSON.parse(i) as { userId: string; userName: string; reaction: string; action: 'add' | 'remove' };
          return { ...parsed, reaction: normalizeReaction(parsed.reaction) };
        });
        await emitConversationEvent(orgId, conversationId, 'chat:reactions', { msgId, reactions });
      }
    }
  } catch (err) {
    logger.warn('[event-buffer] Redis flush error, falling back: %s', (err as Error).message);
    redis = null;
  }
}

async function scanKeys(pattern: string): Promise<string[]> {
  if (!redis) return [];
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');
  return keys;
}

export const eventBuffer = { start, stop, recordTyping, clearTyping, recordReaction };
