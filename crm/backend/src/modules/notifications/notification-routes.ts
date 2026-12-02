/**
 * Notification routes — computed on-the-fly notifications for the authenticated user.
 * Sources: unreplied conversations, today/tomorrow appointments, disconnected Zalo accounts.
 */
import { chatbotSchemaReady } from '../chatbot/schema-readiness.js';
import { isChatbotEnabled } from '../../config/features.js';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { zaloPool } from '../zalo/zalo-pool.js';
import { getZaloScope } from '../zalo/zalo-scope.js';
import { getContactScope } from '../contacts/contact-scope.js';
import { patConversationContactWhere, patContactReadWhere } from '../chat/chat-pat-read.js';
import { patCrmNickWhere, patCrmContactPrivacyWhere } from '../contacts/pat-crm-scope.js';

interface NotificationItem {
  id: string;
  type: string;
  title: string;
  detail: string;
  priority: string;
  createdAt: string;
}

export async function notificationRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);

  app.get('/api/v1/notifications', async (request) => {
    const user = request.user!;
    const notifications: NotificationItem[] = [];

    // Phase Marketing+Analytics Scope 2026-05-27: scope notification theo viewer
    const [zScope, cScope] = await Promise.all([
      getZaloScope(user.id, user.orgId, user.role),
      getContactScope(user.id, user.orgId, user.role),
    ]);
    const patNick = patCrmNickWhere(request);
    const convScope = patNick ? { zaloAccount: patNick, AND: [patConversationContactWhere(await patContactReadWhere(user))] } :
      zScope.isOrgAdmin ? {} : { zaloAccountId: { in: zScope.accessibleIds } };
    const apptScope = {
      ...(!cScope.isOrgAdmin && cScope.accessibleContactIds !== null && { contactId: { in: cScope.accessibleContactIds } }),
      ...(patNick && { source: 'manual', zaloMessageId: null, contact: patCrmContactPrivacyWhere(request) }),
    };
    const accountScope = patNick ?? (zScope.isOrgAdmin ? {} : { id: { in: zScope.accessibleIds } });

    // 1. Unreplied conversations > 30 min
    const thirtyMinAgo = new Date(Date.now() - 30 * 60000);
    const unreplied = await prisma.conversation.count({
      where: { orgId: user.orgId, ...convScope, deletedAt: null, isReplied: false, lastMessageAt: { lt: thirtyMinAgo } },
    });
    if (unreplied > 0) {
      notifications.push({
        id: 'unreplied',
        type: 'warning',
        priority: 'high',
        title: `${unreplied} cuộc trò chuyện chưa trả lời`,
        detail: 'Có tin nhắn chưa phản hồi quá 30 phút',
        createdAt: new Date().toISOString(),
      });
    }

    // 2. Today's appointments
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const todayEnd = new Date(todayStart);
    todayEnd.setDate(todayEnd.getDate() + 1);

    const todayApts = await prisma.appointment.findMany({
      where: {
        orgId: user.orgId,
        ...apptScope,
        appointmentDate: { gte: todayStart, lt: todayEnd },
        status: 'scheduled',
      },
      include: { contact: { select: { fullName: true } } },
      take: 5,
    });
    for (const apt of todayApts) {
      notifications.push({
        id: `apt-${apt.id}`,
        type: 'info',
        priority: 'medium',
        title: `Lịch hẹn: ${apt.contact?.fullName || 'KH'}`,
        detail: `${apt.appointmentTime || ''} - ${apt.notes || 'Tái khám'}`,
        createdAt: apt.appointmentDate.toISOString(),
      });
    }

    // 3. Tomorrow's appointments
    const tomorrowStart = new Date(todayEnd);
    const tomorrowEnd = new Date(tomorrowStart);
    tomorrowEnd.setDate(tomorrowEnd.getDate() + 1);

    const tmrApts = await prisma.appointment.count({
      where: {
        orgId: user.orgId,
        ...apptScope,
        appointmentDate: { gte: tomorrowStart, lt: tomorrowEnd },
        status: 'scheduled',
      },
    });
    if (tmrApts > 0) {
      notifications.push({
        id: 'tmr-apts',
        type: 'info',
        priority: 'low',
        title: `${tmrApts} lịch hẹn ngày mai`,
        detail: 'Chuẩn bị cho ngày mai',
        createdAt: new Date().toISOString(),
      });
    }

    // 4. Disconnected Zalo accounts (2026-06-10: ẩn nick đã xóa mềm).
    const accounts = await prisma.zaloAccount.findMany({
      where: { orgId: user.orgId, archivedAt: null, ...accountScope },
      select: { id: true, displayName: true },
    });
    for (const acc of accounts) {
      const status = zaloPool.getStatus(acc.id);
      if (status !== 'connected') {
        notifications.push({
          id: `zalo-${acc.id}`,
          type: 'error',
          priority: 'high',
          title: `Zalo "${acc.displayName}" mất kết nối`,
          detail: `Trạng thái: ${status}`,
          createdAt: new Date().toISOString(),
        });
      }
    }

    if (!patNick && isChatbotEnabled() && await chatbotSchemaReady()) {
      const { tenantTransaction } = await import('../../shared/database/prisma-client.js');
      const gaps = await tenantTransaction(tx => tx.$queryRaw<{ id: string; created_at: Date }[]>`
        SELECT d.id,d.created_at FROM chatbot_assistance d JOIN zalo_accounts a ON a.id=d.account_id AND a.org_id=d.org_id
        JOIN users u ON u.org_id=d.org_id AND u.id=${user.id} AND u.is_active
        JOIN conversations c ON c.org_id=d.org_id AND c.zalo_account_id=d.account_id
          AND c.id=d.conversation_id AND c.deleted_at IS NULL AND NOT c.is_virtual
        WHERE d.org_id=${user.orgId} AND d.kind='staff' AND d.notify_owner AND d.expires_at>now()
          AND d.status NOT IN ('answered','cancelled','expired') AND a.archived_at IS NULL AND a.privacy_mode='sub'
          AND (a.owner_user_id=u.id OR u.role='owner')
        ORDER BY d.created_at DESC LIMIT 20`);
      for (const gap of gaps) notifications.push({
        id: 'chatbot-'+gap.id, type:'warning', priority:'high', title:'Trợ lý cần người hỗ trợ',
        detail:'Mở hội thoại trong lịch sử trợ lý để xem câu hỏi.', createdAt:gap.created_at.toISOString(),
      });
    }
    return { notifications };
  });
}
