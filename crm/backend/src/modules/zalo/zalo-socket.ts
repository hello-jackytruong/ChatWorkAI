import type { Server } from 'socket.io';
import { logger } from '../../shared/utils/logger.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { qrSocketRoom } from '../../shared/realtime/emit-scoped.js';
import { getCurrentSocketAuth, getSocketAuth } from '../../shared/realtime/socket-auth.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { zaloPool } from './zalo-pool.js';

export function registerZaloSocketHandlers(io: Server): void {
  io.on('connection', (socket) => {
    const pendingSubscriptions = new Map<string, symbol>();

    socket.on('zalo:subscribe', async (
      data: { accountId: string; resumeQr?: boolean },
      acknowledge?: (result: { ok: boolean }) => void,
    ) => {
      const reply = (ok: boolean) => {
        if (typeof acknowledge === 'function') acknowledge({ ok });
      };
      if (typeof data?.accountId !== 'string' || !data.accountId) return reply(false);
      const accountId = data.accountId;
      const pending = Symbol();
      pendingSubscriptions.set(accountId, pending);
      const sameRequest = () => socket.connected && pendingSubscriptions.get(accountId) === pending;
      try {
        const ctx = await getCurrentSocketAuth(socket);
        if (!ctx || !sameRequest()) return reply(false);
        const account = await withTenant(ctx.orgId, () => prisma.zaloAccount.findFirst({
          where: { id: accountId, orgId: ctx.orgId, archivedAt: null },
          select: { ownerUserId: true },
        }));
        if (account?.ownerUserId !== ctx.userId || !sameRequest()) return reply(false);

        const room = qrSocketRoom(ctx.orgId, accountId);
        await socket.join(room);
        if (!sameRequest()) {
          if (!pendingSubscriptions.has(accountId)) await socket.leave(room);
          return reply(false);
        }
        reply(true);
        if (data.resumeQr === true && sameRequest()) zaloPool.resumeQr(accountId, socket);
      } catch (err) {
        reply(false);
        logger.warn('[zalo-socket] Could not authorize QR subscription:', err);
      } finally {
        if (pendingSubscriptions.get(accountId) === pending) pendingSubscriptions.delete(accountId);
      }
    });

    socket.on('zalo:unsubscribe', (data: { accountId: string }) => {
      const ctx = getSocketAuth(socket);
      if (!ctx || typeof data?.accountId !== 'string' || !data.accountId) return;
      pendingSubscriptions.delete(data.accountId);
      void socket.leave(qrSocketRoom(ctx.orgId, data.accountId));
    });
  });
}
