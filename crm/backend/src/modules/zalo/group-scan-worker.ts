// ════════════════════════════════════════════════════════════════════════
// E1 Quét group (🟢 Community) — group-scan worker processor.
// ════════════════════════════════════════════════════════════════════════
//
// processGroupScan(scanId): loop từng groupId trong scan.groupIds (resume từ
// resumeCursor) → getGroupInfo (memberIds + totalMember + hasMoreMember +
// currentMems profiles + adminIds) → chunk 50 enrich profile → join Friend theo
// lô → upsert GroupMember (unique [zaloAccountId, groupId, memberUid]).
//
// State machine: queued → running → (completed | partial | failed).
//   - 1 group lỗi → continue group khác → final state=partial.
//   - resumeCursor = groupId xử lý CUỐI (đã xong) → crash/retry skip group đã done.
//
// Rate-limit: zaloOps.getGroupInfo/getGroupMembersInfo đã qua rate-limiter
// (category group_read/query). KHÔNG thêm limiter thứ 2. Burst group_read /
// session-expire ném lỗi → BullMQ retry/backoff (xem group-scan-queue.ts) lo.

import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import { checkZaloAccess } from './zalo-access-middleware.js';
import { runSystemQuery, withTenant } from '../../shared/tenant/tenant-context.js';
import { scanGroupRoster } from './group-roster.js';
import { currentZaloGroupIds } from './zalo-route-helpers.js';
import { authorizeMcpDispatch, type McpProvenance } from '../mcp-auth/workspace-policy.js';
import { recordMcpJobOutcome } from '../mcp-auth/workspace-job-audit.js';

class ScanAccessRevoked extends Error {}

export async function processGroupScan(scanId: string, legacyRequester?: string): Promise<void> {
  const scan = await runSystemQuery(() => prisma.groupScan.findUnique({ where: { id: scanId } }));
  if (!scan) {
    logger.warn(`[group-scan-worker] scan ${scanId} not found — skip`);
    return;
  }
  const { orgId, zaloAccountId } = scan;
  const requestedById = scan.requestedById ?? legacyRequester;
  const provenance = (scan.mcpProvenance as McpProvenance | null) ??
    (requestedById ? { orgId, actorId: requestedById, source: 'worker' as const } : null);
  if (['completed', 'failed', 'partial'].includes(scan.state)) return;
  return withTenant(orgId, async () => {
    const mayScan = async () => {
      if (!requestedById) return true;
      const [actor, account] = await Promise.all([
        prisma.user.findFirst({ where: { id: requestedById, orgId, isActive: true }, select: { role: true } }),
        prisma.zaloAccount.findFirst({ where: { id: zaloAccountId, orgId, archivedAt: null }, select: { id: true } }),
      ]);
      return !!actor && !!account && await checkZaloAccess({
        userId: requestedById, orgId, role: actor.role, zaloAccountId, minPermission: 'read',
      }) === 'ok';
    };
    async function markDenied(reason: string) {
      await prisma.groupScan.update({ where: { id: scanId }, data: {
        state: 'failed', error: reason, completedAt: new Date(),
      } });
      await recordMcpJobOutcome(provenance, scanId, 'group_scan_job', 'denied', reason);
    }
    if (!await mayScan()) {
      await markDenied('access_revoked');
      return;
    }
    const groupIds: string[] = Array.isArray(scan.groupIds)
      ? (scan.groupIds as unknown[]).map(String)
      : [];

    // Resume: bỏ qua group đã xử lý xong (resumeCursor = group cuối đã done).
    let startIdx = 0;
    if (scan.resumeCursor) {
      const idx = groupIds.indexOf(scan.resumeCursor);
      if (idx >= 0) startIdx = idx + 1; // group ở resumeCursor đã xong → bắt đầu sau nó
    }

    const markRunning = (db: Pick<typeof prisma, 'groupScan'>) => db.groupScan.update({
      where: { id: scanId },
      data: { state: 'running', startedAt: scan.startedAt ?? new Date(), totalGroups: groupIds.length },
    });
    if (provenance) {
      const denial = await tenantTransaction(async tx => {
        const denied = await authorizeMcpDispatch(provenance);
        if (!denied) await markRunning(tx);
        return denied;
      });
      if (denial) {
        await markDenied(denial);
        return;
      }
    } else await markRunning(prisma);

    const checkpoint = provenance?.source === 'pat' ? async () => {
      let permitted = false;
      const denial = await authorizeMcpDispatch(provenance, true, ids => { permitted = ids.includes(zaloAccountId); });
      if (denial || !permitted) throw new ScanAccessRevoked(denial ?? 'access_revoked');
    } : undefined;
    let currentGroups: Set<string> | undefined;
    if (checkpoint) {
      try {
        await checkpoint();
        currentGroups = await currentZaloGroupIds(zaloAccountId);
      } catch (error) {
        if (!(error instanceof ScanAccessRevoked)) throw error;
        await markDenied(error.message);
        return;
      }
    }

    let anyFailed = false;
    let anyTruncated = false;

    for (let i = startIdx; i < groupIds.length; i++) {
      if (i > startIdx && !await mayScan()) {
        await markDenied('access_revoked');
        return;
      }
      const denial = provenance ? await authorizeMcpDispatch(provenance) : null;
      if (denial) {
        await markDenied(denial);
        return;
      }
      const groupId = groupIds[i];
      try {
        if (currentGroups && !currentGroups.has(groupId)) throw new Error('group_membership_changed');
        const added = checkpoint
          ? await scanGroupRoster(orgId, zaloAccountId, groupId, checkpoint)
          : await scanGroupRoster(orgId, zaloAccountId, groupId);
        await checkpoint?.();
        if (added.truncated) anyTruncated = true;
        // Cập nhật tiến độ + resumeCursor SAU khi group xong (atomic increment).
        // Member của group truncated VẪN được đếm (đã upsert) — chỉ scan = partial.
        await prisma.groupScan.update({
          where: { id: scanId },
          data: {
            resumeCursor: groupId,
            scannedGroups: { increment: 1 },
            memberCount: { increment: added.members },
            friendCount: { increment: added.friends },
          },
        });
      } catch (err) {
        if (err instanceof ScanAccessRevoked) {
          await markDenied(err.message);
          return;
        }
        anyFailed = true;
        logger.error(
          `[group-scan-worker] scan=${scanId} group=${groupId} failed: ${(err as Error).message}`,
        );
        // Vẫn ghi cursor để resume không lặp lại group lỗi này; group khác tiếp tục.
        await prisma.groupScan.update({
          where: { id: scanId },
          data: { resumeCursor: groupId, error: (err as Error).message.slice(0, 500) },
        });
        // NOTE: KHÔNG re-throw — 1 group lỗi không hủy cả scan (AC #7 → state=partial).
      }
    }

    // partial khi có group lỗi HOẶC roster thiếu (truncated); completed nếu đầy đủ.
    const finalState = anyFailed || anyTruncated ? 'partial' : 'completed';
    await prisma.groupScan.update({
      where: { id: scanId },
      data: { state: finalState, completedAt: new Date() },
    });
    await recordMcpJobOutcome(provenance, scanId, 'group_scan_job', finalState === 'completed' ? 'success' : 'partial');
    logger.info(`[group-scan-worker] scan=${scanId} done state=${finalState}`);
  });
}
