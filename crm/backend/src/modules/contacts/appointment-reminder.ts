/**
 * appointment-reminder.ts — Cron job that emits Socket.IO reminders
 * for appointments scheduled tomorrow.
 * Runs daily at 08:00 Vietnam time (01:00 UTC).
 */
import { emitContactEvent } from '../../shared/realtime/emit-scoped.js';
import cron from 'node-cron';
import type { Server } from 'socket.io';
import { prisma } from '../../shared/database/prisma-client.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { logger } from '../../shared/utils/logger.js';

/**
 * Parse `Organization.appointmentReminderOffsetsHours` (JSON) → mảng KHOẢNG CÁCH giờ.
 * Sai định dạng / rỗng → mặc định [1,3,6]. Lọc giá trị > 0, tối đa 3 phần tử.
 */
export function parseOffsetsHours(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    const nums = raw.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
    if (nums.length > 0) return nums.slice(0, 3);
  }
  return [1, 3, 6];
}

/**
 * Mốc (epoch ms) gửi nhắc lần (alreadySent+1) = giờ hẹn + TỔNG offsets[0..alreadySent].
 * Trả null nếu đã gửi hết số lần cấu hình. (Pure — test được không cần DB.)
 */
export function reminderDueMs(startMs: number, offsets: number[], alreadySent: number): number | null {
  if (alreadySent >= offsets.length) return null;
  const cumulativeHours = offsets.slice(0, alreadySent + 1).reduce((s, h) => s + h, 0);
  return startMs + cumulativeHours * 3600_000;
}

export function startAppointmentReminder(io: Server): void {
  // 01:00 UTC = 08:00 Vietnam time (UTC+7)
  cron.schedule('0 1 * * *', async () => {
    logger.info('[reminder] Checking tomorrow appointments...');

    try {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      const startOfDay = new Date(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate(), 0, 0, 0);
      const endOfDay = new Date(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate(), 23, 59, 59, 999);

      const orgs = await prisma.organization.findMany({ select: { id: true } });
      let reminded = 0;
      for (const { id: orgId } of orgs) {
        await withTenant(orgId, async () => {
          const appointments = await prisma.appointment.findMany({
            where: {
              orgId,
              appointmentDate: { gte: startOfDay, lte: endOfDay },
              status: 'scheduled',
              reminderSent: false,
            },
            include: {
              contact: { select: { fullName: true, phone: true } },
              assignedUser: { select: { id: true, fullName: true } },
            },
          });
          for (const apt of appointments) {
            if (apt.assignedUserId) await emitContactEvent(io, {
              orgId, contactId: apt.contactId, userIds: [apt.assignedUserId],
            }, 'appointment:reminder', {
              appointmentId: apt.id,
              contactName: apt.contact.fullName,
              contactPhone: apt.contact.phone,
              date: apt.appointmentDate,
              time: apt.appointmentTime,
              type: apt.type,
              assignedUserId: apt.assignedUserId,
              assignedUserName: apt.assignedUser?.fullName,
            });
            await prisma.appointment.update({ where: { id: apt.id, orgId }, data: { reminderSent: true } });
            reminded++;
          }
        });
      }
      logger.info(`[reminder] Sent ${reminded} reminder(s)`);
    } catch (err) {
      logger.error('[reminder] Cron job error:', err);
    }
  });

  logger.info('[reminder] Appointment reminder cron started (daily 01:00 UTC)');

  // Auto-flip scheduled → overdue mỗi 5 phút khi appointmentDate < now.
  // (Trước: 30 min — quá lag. Frontend giờ tính effectiveStatus client-side nhưng
  // cron vẫn cần để DB đồng bộ cho query filter / report.)
  async function flipOverdue() {
    try {
      const now = new Date();
      const orgs = await prisma.organization.findMany({ select: { id: true } });
      for (const { id: orgId } of orgs) {
        const result = await withTenant(orgId, () => prisma.appointment.updateMany({
          where: { orgId, status: 'scheduled', appointmentDate: { lt: now } },
          data: { status: 'overdue' },
        }));
        if (result.count > 0) logger.info(`[appointment] Auto-flipped ${result.count} scheduled → overdue`);
      }
    } catch (err) {
      logger.error('[appointment] Overdue auto-flip error:', err);
    }
  }

  cron.schedule('*/5 * * * *', flipOverdue);
  // Catch-up ngay khi container start — fix rows quá hạn lúc server xuống
  void flipOverdue();

  logger.info('[appointment] Overdue auto-flip cron started (every 5 min + on-boot)');

  // 2026-06-18 — Nhắc HOÀN THÀNH tối đa 3 lần, giãn cách `appointmentReminderOffsetsHours` (giờ,
  // org cấu hình). Mốc lần (n+1) = giờ hẹn + TỔNG offsets[0..n]. Mỗi nhịp đọc lịch TƯƠI nên an
  // toàn khi sale sửa/đổi giờ/xoá. Overlap guard chống nhịp chồng; count-sau-gửi-OK (Luật D4).
  let actionPromptsRunning = false;
  async function sendActionPrompts() {
    if (actionPromptsRunning) {
      logger.info('[appointment] action-prompt đang chạy, skip nhịp này (overlap guard)');
      return;
    }
    actionPromptsRunning = true;
    try {
      const now = new Date();
      // Prefilter rộng (buffer 12h): appointmentDate là 00:00 UTC của NGÀY; lọc chính xác bằng dueMs.
      const prefilterMax = new Date(now.getTime() + 12 * 60 * 60_000);
      const orgs = await prisma.organization.findMany({
        where: { appointmentZaloReminderEnabled: true },
        select: { id: true, appointmentReminderOffsetsHours: true, timezone: true },
      });
      const { sendAppointmentActionPrompt, appointmentStartMs } = await import('./appointment-zalo-service.js');
      let sent = 0;
      for (const org of orgs) {
        await withTenant(org.id, async () => {
          const candidates = await prisma.appointment.findMany({
            where: {
              orgId: org.id,
              status: { in: ['scheduled', 'overdue'] },
              zaloRemindersAllowed: true,
              actionPromptCount: { lt: 3 },
              assignedUserId: { not: null },
              assignedUser: { is: { isActive: true } },
              appointmentDate: { lte: prefilterMax },
            },
            select: { id: true, appointmentDate: true, appointmentTime: true, actionPromptCount: true },
            take: 200,
          });
          const offsets = parseOffsetsHours(org.appointmentReminderOffsetsHours);
          for (const candidate of candidates) {
            const n = candidate.actionPromptCount;
            const start = appointmentStartMs(candidate.appointmentDate, candidate.appointmentTime, org.timezone || '+07:00');
            const dueAt = reminderDueMs(start, offsets, n);
            if (dueAt === null || now.getTime() < dueAt) continue;
            if (await sendAppointmentActionPrompt(candidate.id, n + 1) !== 'sent') continue;
            await prisma.appointment.update({
              where: { id: candidate.id, orgId: org.id },
              data: { actionPromptCount: { increment: 1 }, lastActionPromptAt: new Date(), actionPromptSent: true },
            });
            sent++;
          }
        });
      }
      if (sent > 0) logger.info(`[appointment] Đã gửi ${sent} nhắc hoàn thành`);
    } catch (err) {
      logger.error('[appointment] action-prompt cron error:', err);
    } finally {
      actionPromptsRunning = false;
    }
  }
  cron.schedule('*/5 * * * *', sendActionPrompts);
  logger.info('[appointment] Nhắc hoàn thành cron started (every 5 min, 3 lần)');
}
