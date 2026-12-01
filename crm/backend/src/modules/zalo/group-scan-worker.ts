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

import { prisma } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import { scanGroupRoster } from './group-roster.js';

export async function processGroupScan(scanId: string): Promise<void> {
  const scan = await prisma.groupScan.findUnique({ where: { id: scanId } });
  if (!scan) {
    logger.warn(`[group-scan-worker] scan ${scanId} not found — skip`);
    return;
  }
  const { orgId, zaloAccountId } = scan;
  const groupIds: string[] = Array.isArray(scan.groupIds)
    ? (scan.groupIds as unknown[]).map(String)
    : [];

  // Resume: bỏ qua group đã xử lý xong (resumeCursor = group cuối đã done).
  let startIdx = 0;
  if (scan.resumeCursor) {
    const idx = groupIds.indexOf(scan.resumeCursor);
    if (idx >= 0) startIdx = idx + 1; // group ở resumeCursor đã xong → bắt đầu sau nó
  }

  await prisma.groupScan.update({
    where: { id: scanId },
    data: {
      state: 'running',
      startedAt: scan.startedAt ?? new Date(),
      totalGroups: groupIds.length,
    },
  });

  let anyFailed = false;
  let anyTruncated = false;

  for (let i = startIdx; i < groupIds.length; i++) {
    const groupId = groupIds[i];
    try {
      const added = await scanGroupRoster(orgId, zaloAccountId, groupId);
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
  logger.info(`[group-scan-worker] scan=${scanId} done state=${finalState}`);
}
