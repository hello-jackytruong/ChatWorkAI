import { randomUUID } from 'node:crypto';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';

type Pool = 'bot' | 'sales';
type Tx = Parameters<Parameters<typeof tenantTransaction>[0]>[0];

export class DailyQuotaExceeded extends Error {
  constructor(readonly usedToday: number, readonly maxDaily: number) {
    super('AI daily quota exceeded');
  }
}

async function snapshot(tx: Tx, orgId: string) {
  const [row] = await tx.$queryRaw<
    { bucket: string; timezone: string; maxDaily: number; botDaily: number; enabled: boolean }[]
  >`
    SELECT ((now() AT TIME ZONE CASE WHEN o.timezone ~ '^[+-][0-9]{2}:[0-9]{2}$'
      THEN 'UTC'||translate(o.timezone,'+-','-+') ELSE o.timezone END)::date)::text bucket,
      o.timezone, COALESCE(a.max_daily,500) "maxDaily",COALESCE(a.enabled,true) enabled,
      LEAST(COALESCE(a.max_daily,500),COALESCE(l.bot_daily,floor(COALESCE(a.max_daily,500)*0.6)::int)) "botDaily"
    FROM organizations o LEFT JOIN ai_configs a ON o.id=a.org_id LEFT JOIN chatbot_quota_limits l ON o.id=l.org_id WHERE o.id=${orgId}`;
  if (!row) throw new Error('organization_not_found');
  const [count] = await tx.$queryRaw<{ usedToday: number; botUsed: number }[]>`
    SELECT count(*)::int "usedToday",count(*) FILTER(WHERE pool='bot')::int "botUsed" FROM chatbot_quota
    WHERE org_id=${orgId} AND bucket=${row.bucket}::date AND (state='used' OR (state='reserved' AND expires_at>now()))`;
  return { ...row, ...count };
}
export function readQuota(orgId: string) {
  return tenantTransaction((tx) => snapshot(tx, orgId));
}

// Legacy AI routes are deployed independently of the chatbot engine migration.
async function hasQuotaLedger(tx: Tx) {
  const [schema] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regclass('chatbot_quota_limits') IS NOT NULL
       AND to_regclass('chatbot_quota') IS NOT NULL AS ready`;
  return schema.ready;
}

function legacyUsage(tx: Tx, orgId: string) {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  return tx.aiSuggestion.count({ where: { orgId, createdAt: { gte: startOfDay } } });
}

export function readSalesUsage(orgId: string) {
  return tenantTransaction(async (tx) =>
    (await hasQuotaLedger(tx)) ? (await snapshot(tx, orgId)).usedToday : legacyUsage(tx, orgId),
  );
}

async function reserveInTransaction(tx: Tx, orgId: string, pool: Pool) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'chatbot-quota/' + orgId},0))`;
  await tx.$executeRaw`UPDATE chatbot_quota SET state='released' WHERE org_id=${orgId} AND state='reserved' AND expires_at<=now()`;
  const q = await snapshot(tx, orgId);
  if (!q.enabled) throw new Error('AI is disabled for this organization');
  if (q.usedToday >= q.maxDaily || (pool === 'bot' && q.botUsed >= q.botDaily))
    throw new DailyQuotaExceeded(q.usedToday, q.maxDaily);
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO chatbot_quota(id,org_id,bucket,timezone,pool,state,expires_at)
    VALUES(${id},${orgId},${q.bucket}::date,${q.timezone},${pool},'reserved',now()+interval '2 minutes')`;
  return id;
}

export function reserve(orgId: string, pool: Pool) {
  return tenantTransaction((tx) => reserveInTransaction(tx, orgId, pool));
}

export function settle(orgId: string, id: string, used: boolean) {
  return tenantTransaction(
    (tx) => tx.$executeRaw`UPDATE chatbot_quota SET state=${used ? 'used' : 'released'}
    WHERE id=${id} AND org_id=${orgId} AND state='reserved'`,
  );
}
async function runReserved<T>(orgId: string, id: string, work: () => Promise<T>) {
  let result: T;
  try {
    result = await work();
  } catch (e) {
    await settle(orgId, id, false);
    throw e;
  }
  await settle(orgId, id, true);
  return result;
}

export async function metered<T>(orgId: string, pool: Pool, work: () => Promise<T>) {
  return runReserved(orgId, await reserve(orgId, pool), work);
}

export async function meteredSales<T>(orgId: string, legacyDailyLimit: number | undefined, work: () => Promise<T>) {
  const id = await tenantTransaction(async (tx) => {
    if (await hasQuotaLedger(tx)) return reserveInTransaction(tx, orgId, 'sales');
    if (legacyDailyLimit !== undefined) {
      const usedToday = await legacyUsage(tx, orgId);
      if (usedToday >= legacyDailyLimit) throw new DailyQuotaExceeded(usedToday, legacyDailyLimit);
    }
    return null;
  });
  const result = id === null ? await work() : await runReserved(orgId, id, work);
  return { result, reservationId: id ?? undefined };
}
