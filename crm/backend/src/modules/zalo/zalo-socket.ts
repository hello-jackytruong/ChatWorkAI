/**
 * Zalo Socket.IO event handlers.
 * Manages room subscriptions for org-level and per-account events.
 *
 * Phase 1b 2026-06-07 — Bảo mật:
 *   - BỎ 'org:join' (client tự khai orgId). Room org giờ auto-join từ token
 *     trong socket-auth.ts (io.use). Giữ 'org:join' như no-op để FE cũ chưa
 *     kịp deploy không lỗi (server KHÔNG join theo orgId client gửi).
 *   - 'zalo:subscribe' validate account THUỘC org của user (từ token) trước
 *     khi join account room — chống nghe lén QR/status account org khác.
 */
import type { Server, Socket } from 'socket.io';
import { logger } from '../../shared/utils/logger.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { getSocketAuth } from '../../shared/realtime/socket-auth.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { canManageAccount } from './zalo-scope.js';
import { zaloPool } from './zalo-pool.js';

export function registerZaloSocketHandlers(io: Server): void {
  io.on('connection', (socket: Socket) => {
    // DEPRECATED no-op: room org đã auto-join từ token (socket-auth). KHÔNG
    // join theo orgId do client gửi nữa (đó là lỗ hổng cross-tenant cũ).
    socket.on('org:join', () => {
      /* no-op — server bỏ qua orgId client gửi */
    });

    // Subscribe QR/status của một Zalo account — chỉ cho account cùng org.
    const pendingSubscriptions = new Map<string, symbol>();
    socket.on('zalo:subscribe', async (
      data: { accountId: string; resumeQr?: boolean },
      acknowledge?: (result: { ok: boolean }) => void,
    ) => {
      const reply = (ok: boolean) => {
        if (typeof acknowledge === 'function') acknowledge({ ok });
      };
      const ctx = getSocketAuth(socket);
      if (!data?.accountId || !ctx) {
        reply(false);
        return;
      }
      const accountId = data.accountId;
      const pending = Symbol();
      pendingSubscriptions.set(accountId, pending);
      try {
        const account = await withTenant(ctx.orgId, () =>
          prisma.zaloAccount.findUnique({
            where: { id: accountId },
            select: { orgId: true, ownerUserId: true },
          }),
        );
        if (!account || account.orgId !== ctx.orgId) {
          logger.warn(`[zalo-socket] từ chối subscribe account ${accountId} — không thuộc org ${ctx.orgId}`);
          reply(false);
          return;
        }
        if (!canManageAccount(account.ownerUserId, ctx.userId, ctx.role)
          || !socket.connected || pendingSubscriptions.get(accountId) !== pending) {
          reply(false);
          return;
        }
        await socket.join(`account:${accountId}`);
        reply(true);
        if (data.resumeQr) zaloPool.resumeQr(accountId, socket);
        logger.debug(`Socket ${socket.id} joined account:${accountId}`);
      } catch (err) {
        reply(false);
        logger.error('[zalo-socket] zalo:subscribe error:', err);
      } finally {
        if (pendingSubscriptions.get(accountId) === pending) pendingSubscriptions.delete(accountId);
      }
    });

    socket.on('zalo:unsubscribe', (data: { accountId: string }) => {
      if (!data?.accountId) return;
      pendingSubscriptions.delete(data.accountId);
      socket.leave(`account:${data.accountId}`);
    });
  });
}
