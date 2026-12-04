import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import type { SyncOperation, SyncOutcome } from './zalo-sync-operations.js';

type Scope = { orgId: string; accountId: string; actorId: string };
type Run = Omit<SyncOperation, 'acceptedAt' | 'finishedAt'> & { acceptedAt: Date; finishedAt: Date | null };

const intentHash = (value: string) => createHash('sha256').update(value).digest('hex');

export async function saveHistoryRun(scope: Scope, key: string, operation: SyncOperation, resumeOf?: string) {
  return tenantTransaction(tx => tx.$executeRaw`
    INSERT INTO zalo_history_runs (id, org_id, account_id, actor_id, request_key, accepted_at, status, resume_of, result, group_cursors)
    SELECT ${operation.operationId}, ${scope.orgId}, ${scope.accountId}, ${scope.actorId}, ${intentHash(key)},
      ${new Date(operation.acceptedAt)}, 'pending', ${resumeOf ?? null}, prior.result, coalesce(prior.group_cursors, '{}'::jsonb)
    FROM (SELECT 1) AS requested
    LEFT JOIN zalo_history_runs prior ON prior.id = ${resumeOf ?? null}
      AND prior.org_id = ${scope.orgId} AND prior.account_id = ${scope.accountId} AND prior.actor_id = ${scope.actorId}
    WHERE ${resumeOf ?? null}::text IS NULL OR prior.id IS NOT NULL
    ON CONFLICT DO NOTHING
  `);
}

export async function readHistoryRun(scope: Scope, filter: { key?: string; operationId?: string; actorOnly?: boolean } = {}): Promise<SyncOperation | null> {
  const where = filter.key
    ? Prisma.sql`AND actor_id = ${scope.actorId} AND request_key = ${intentHash(filter.key)}`
    : filter.operationId ? Prisma.sql`AND id = ${filter.operationId}` : Prisma.empty;
  const [row] = await tenantTransaction(tx => tx.$queryRaw<Run[]>`
    SELECT id AS "operationId", account_id AS "accountId", 'history' AS target, status, code, result,
      accepted_at AS "acceptedAt", finished_at AS "finishedAt"
    FROM zalo_history_runs
    WHERE org_id = ${scope.orgId} AND account_id = ${scope.accountId} ${where}
      ${filter.actorOnly ? Prisma.sql`AND actor_id = ${scope.actorId}` : Prisma.empty}
    ORDER BY accepted_at DESC, id DESC LIMIT 1
  `);
  if (!row) return null;
  return {
    ...row, acceptedAt: row.acceptedAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null,
    ...(row.status === 'pending' && { status: 'interrupted', code: 'ZALO_SYNC_LEASE_EXPIRED' }),
  };
}

export async function updateHistoryRun(scope: Scope, operationId: string, outcome: SyncOutcome | { status: 'pending'; result: Record<string, number> }) {
  await tenantTransaction(tx => tx.$executeRaw`
    UPDATE zalo_history_runs SET status = ${outcome.status}, result = ${JSON.stringify(outcome.result ?? {})}::jsonb,
      code = ${'code' in outcome ? outcome.code ?? null : null},
      finished_at = CASE WHEN ${outcome.status} = 'pending' THEN NULL ELSE now() END
    WHERE org_id = ${scope.orgId} AND account_id = ${scope.accountId} AND id = ${operationId} AND status = 'pending'
  `);
}

export async function historyGroupCursor(scope: Scope, operationId: string, groupId: string) {
  const [row] = await tenantTransaction(tx => tx.$queryRaw<{ cursor: string }[]>`
    SELECT group_cursors ->> ${groupId} AS cursor FROM zalo_history_runs
    WHERE org_id = ${scope.orgId} AND account_id = ${scope.accountId} AND id = ${operationId}
  `);
  return row?.cursor ?? null;
}

export async function saveHistoryGroupCursor(scope: Scope, operationId: string, groupId: string, cursor: string) {
  await tenantTransaction(tx => tx.$executeRaw`
    UPDATE zalo_history_runs SET group_cursors = jsonb_set(group_cursors, ARRAY[${groupId}]::text[], to_jsonb(${cursor}::text))
    WHERE org_id = ${scope.orgId} AND account_id = ${scope.accountId} AND id = ${operationId} AND status = 'pending'
  `);
}

type AccountScope = Omit<Scope, 'actorId'>;
export type HistoryWriter = <T>(persist: (tx: TxClient) => Promise<T>) => Promise<T>;

export async function claimHistoryWriter(scope: AccountScope, checkpoint: () => Promise<void>): Promise<HistoryWriter> {
  const token = randomUUID();
  await tenantTransaction(async tx => {
    const matches = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM zalo_accounts WHERE org_id = ${scope.orgId} AND id = ${scope.accountId} AND archived_at IS NULL FOR UPDATE
    `;
    if (!matches.length) throw new Error('ZALO_SYNC_SCOPE_REVOKED');
    await checkpoint();
    await tx.$executeRaw`
      INSERT INTO zalo_history_writers (account_id, org_id, write_token)
        VALUES (${scope.accountId}, ${scope.orgId}, ${token})
      ON CONFLICT (account_id) DO UPDATE SET write_token=EXCLUDED.write_token
        WHERE zalo_history_writers.org_id=EXCLUDED.org_id
    `;
  });
  return persist => tenantTransaction(async tx => {
    const matches = await tx.$queryRaw<{ id: string }[]>`
      SELECT a.id FROM zalo_accounts a JOIN zalo_history_writers w ON w.account_id = a.id AND w.org_id = a.org_id
      WHERE a.org_id = ${scope.orgId} AND a.id = ${scope.accountId} AND a.archived_at IS NULL
        AND w.write_token = ${token} FOR SHARE OF a, w
    `;
    if (!matches.length) throw new Error('ZALO_SYNC_LEASE_EXPIRED');
    await checkpoint();
    return persist(tx);
  });
}

export async function rememberHistoryRecall(scope: AccountScope, id: string) {
  await tenantTransaction(async tx => {
    const owner = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM zalo_accounts WHERE org_id = ${scope.orgId} AND id = ${scope.accountId} FOR UPDATE
    `;
    if (!owner.length) return;
    await tx.$executeRaw`
      INSERT INTO zalo_history_recalls (org_id, account_id, message_id)
      VALUES (${scope.orgId}, ${scope.accountId}, ${id}) ON CONFLICT DO NOTHING
    `;
  });
}

export async function recalledHistoryAt(tx: TxClient, scope: AccountScope, msgId: string) {
  const [entry] = await tx.$queryRaw<{ recalledAt: Date }[]>`
    SELECT recalled_at AS "recalledAt" FROM zalo_history_recalls
      WHERE org_id = ${scope.orgId} AND account_id = ${scope.accountId} AND message_id = ${msgId}
  `;
  return entry?.recalledAt ?? null;
}
