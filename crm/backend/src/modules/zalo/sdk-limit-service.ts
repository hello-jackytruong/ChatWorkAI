/**
 * sdk-limit-service.ts — 2026-06-06 (Anh chốt).
 * Nguồn TRẦN SDK Zalo (thay CATEGORY_LIMITS hardcode). Cấu hình tại màn "Quản lý
 * tài khoản Zalo". Quy tắc đọc (Anh chốt):
 *   ưu tiên trần GHI ĐÈ của nick → org DEFAULT → fallback hằng số code.
 * Mọi nơi gọi SDK (zalo-rate-limiter) + UI đọc qua service này.
 */
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import type { OpCategory } from '../../shared/zalo-operations.js';

export interface CategoryLimit {
  daily: number;
  burst: number;
  burstWindowMs: number;
}

// Fallback CUỐI CÙNG nếu DB chưa cấu hình (= giá trị hardcode lịch sử). KHÔNG còn là
// nguồn chính — chỉ dùng khi org chưa có hàng sdk_limits cho category đó.
export const DEFAULT_SDK_LIMITS: Record<OpCategory, CategoryLimit> = {
  message:       { daily: 200,  burst: 20, burstWindowMs: 30_000 },
  reaction:      { daily: 300,  burst: 10, burstWindowMs: 30_000 },
  chat_action:   { daily: 500,  burst: 15, burstWindowMs: 30_000 },
  group_admin:   { daily: 50,   burst: 5,  burstWindowMs: 60_000 },
  group_read:    { daily: 1000, burst: 20, burstWindowMs: 30_000 },
  friend_action: { daily: 30,   burst: 8,  burstWindowMs: 60_000 },
  friend_read:   { daily: 500,  burst: 10, burstWindowMs: 30_000 }, // online/recommend/sent-req còn lại
  profile:       { daily: 10,   burst: 3,  burstWindowMs: 60_000 },
  query:         { daily: 2000, burst: 30, burstWindowMs: 30_000 },
  // 2026-06-06 (Anh chốt) — tách findUser + đồng bộ danh bạ ra khỏi friend_read.
  // friend_lookup CAO (tìm SĐT→UID là việc chính của chiến dịch, cần nhiều).
  // contact_sync THẤP (đồng bộ danh bạ nền chỉ vài lần/ngày khi reconnect).
  friend_lookup: { daily: 1000, burst: 15, burstWindowMs: 30_000 },
  contact_sync:  { daily: 100,  burst: 5,  burstWindowMs: 60_000 },
};

export const ALL_CATEGORIES = Object.keys(DEFAULT_SDK_LIMITS) as OpCategory[];

type LimitChange = { category: OpCategory; limit: CategoryLimit | null };

export function parseSdkLimitChanges(input: unknown, allowReset: boolean): LimitChange[] | string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return 'invalid_limits';
  const changes: LimitChange[] = [];
  for (const [key, value] of Object.entries(input)) {
    const category = ALL_CATEGORIES.find((item) => item === key);
    if (!category) return 'invalid_category';
    if (value === null && allowReset) {
      changes.push({ category, limit: null });
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid_limit';
    const { daily, burst, burstWindowMs = DEFAULT_SDK_LIMITS[category].burstWindowMs } = value;
    if (typeof daily !== 'number' || !Number.isInteger(daily) || daily < 0 || daily > 100_000) return category + '_daily_invalid';
    if (typeof burst !== 'number' || !Number.isInteger(burst) || burst < 0 || burst > 1_000) return category + '_burst_invalid';
    if (typeof burstWindowMs !== 'number' || !Number.isInteger(burstWindowMs) || burstWindowMs < 1_000 ||
        burstWindowMs > 86_400_000) return category + '_window_invalid';
    changes.push({ category, limit: { daily, burst, burstWindowMs } });
  }
  return changes;
}

export async function saveSdkLimitChanges(orgId: string, zaloAccountId: string | null, changes: LimitChange[]) {
  if (!changes.length) return;
  await tenantTransaction(async (tx) => {
    // The composite unique index cannot serialize first writes to organization defaults with a NULL account ID.
    const lockKey = 'sdk-limits:' + orgId + ':' + (zaloAccountId ?? 'org');
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    const rows = await tx.sdkLimit.findMany({
      where: { orgId, zaloAccountId, category: { in: changes.map(({ category }) => category) } },
      select: { id: true, category: true },
    });
    const byCategory = new Map(rows.map((row) => [row.category, row.id]));
    for (const { category, limit } of changes) {
      const id = byCategory.get(category);
      if (!limit) {
        if (id) await tx.sdkLimit.delete({ where: { id } });
        continue;
      }
      const data = { dailyLimit: limit.daily, burstLimit: limit.burst, burstWindowMs: limit.burstWindowMs };
      if (id) await tx.sdkLimit.update({ where: { id }, data });
      else await tx.sdkLimit.create({ data: { orgId, zaloAccountId, category, ...data } });
    }
  });
  invalidateLimitCache(orgId);
}


// ── Cache: key = `${orgId}:${nickId||'_'}:${category}` → 60s TTL ───────────────
interface CacheEntry { limit: CategoryLimit; expiresAt: number; }
const cache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 60_000;
// nick → orgId (đỡ query lại mỗi lần). TTL dài hơn vì hiếm đổi.
const nickOrgCache = new Map<string, { orgId: string | null; expiresAt: number }>();
const NICK_ORG_TTL_MS = 5 * 60_000;

function cacheKey(orgId: string, nickId: string | null, cat: string): string {
  return `${orgId}:${nickId ?? '_'}:${cat}`;
}

async function resolveOrgId(nickId: string): Promise<string | null> {
  const hit = nickOrgCache.get(nickId);
  if (hit && hit.expiresAt > Date.now()) return hit.orgId;
  let orgId: string | null = null;
  try {
    const nick = await prisma.zaloAccount.findUnique({ where: { id: nickId }, select: { orgId: true } });
    orgId = nick?.orgId ?? null;
  } catch (err) {
    logger.warn(`[sdk-limit] resolveOrgId failed nick=${nickId}:`, err);
  }
  nickOrgCache.set(nickId, { orgId, expiresAt: Date.now() + NICK_ORG_TTL_MS });
  return orgId;
}

/**
 * Trần hiệu lực cho 1 nick + category: nick override → org default → fallback hằng số.
 */
export async function getEffectiveLimit(nickId: string, category: OpCategory): Promise<CategoryLimit> {
  const fallback = DEFAULT_SDK_LIMITS[category] ?? DEFAULT_SDK_LIMITS.message;
  try {
    const orgId = await resolveOrgId(nickId);
    if (!orgId) return fallback;

    const ck = cacheKey(orgId, nickId, category);
    const hit = cache.get(ck);
    if (hit && hit.expiresAt > Date.now()) return hit.limit;

    // 1 query lấy cả override (nick) + default (org) cho category này.
    const rows = await prisma.sdkLimit.findMany({
      where: {
        orgId,
        category,
        OR: [{ zaloAccountId: nickId }, { zaloAccountId: null }],
      },
      select: { zaloAccountId: true, dailyLimit: true, burstLimit: true, burstWindowMs: true },
    });
    const nickRow = rows.find((r) => r.zaloAccountId === nickId);
    const orgRow = rows.find((r) => r.zaloAccountId === null);
    const chosen = nickRow ?? orgRow; // ưu tiên nick, backup org
    const limit: CategoryLimit = chosen
      ? { daily: chosen.dailyLimit, burst: chosen.burstLimit, burstWindowMs: chosen.burstWindowMs }
      : fallback;

    cache.set(ck, { limit, expiresAt: Date.now() + CACHE_TTL_MS });
    return limit;
  } catch (err) {
    logger.warn(`[sdk-limit] getEffectiveLimit failed nick=${nickId} cat=${category}:`, err);
    return fallback;
  }
}

/** Xoá cache (gọi khi admin edit trần). null = xoá tất cả. */
export function invalidateLimitCache(orgId?: string): void {
  if (!orgId) { cache.clear(); return; }
  for (const k of cache.keys()) if (k.startsWith(`${orgId}:`)) cache.delete(k);
}
