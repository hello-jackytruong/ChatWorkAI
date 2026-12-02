import type { Server, Socket } from 'socket.io';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../database/prisma-client.js';
import { withTenant } from '../tenant/tenant-context.js';
import { loadCurrentPrincipal, type PrincipalClaim } from '../../modules/auth/current-principal.js';
import { IDLE_TIMEOUT_MS } from '../../modules/privacy/session-service.js';

export interface SocketAuthCtx {
  userId: string;
  orgId: string;
  role: string;
  tv: number;
  sid: string;
  exp: number;
  privacySessionId?: string;
}

type SocketData = Pick<Socket, 'data'>;

export function getSocketAuth(socket: SocketData): SocketAuthCtx | undefined {
  return socket.data.authCtx as SocketAuthCtx | undefined;
}

export async function getCurrentSocketAuth(socket: SocketData): Promise<SocketAuthCtx | undefined> {
  const context = getSocketAuth(socket);
  if (!context || context.exp * 1000 <= Date.now()) return;
  const principal = await loadCurrentPrincipal({ ...context, id: context.userId });
  if (principal && context.exp * 1000 > Date.now()) return { ...context, role: principal.role };
}

export function socketUserRoom(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}`;
}

export function activePrivacySessionWhere() {
  const now = Date.now();
  return { revokedAt: null, expiresAt: { gt: new Date(now) }, lastActivityAt: { gte: new Date(now - IDLE_TIMEOUT_MS) } };
}

export async function canReceivePrivateSocketContent(
  socket: SocketData,
  account: { privacyMode: string; ownerUserId: string | null },
): Promise<boolean> {
  if (account.privacyMode === 'sub') return true;
  const context = getSocketAuth(socket);
  if (account.privacyMode !== 'main' || !context?.privacySessionId || account.ownerUserId !== context.userId) return false;
  return !!await withTenant(context.orgId, () => prisma.userPrivacySession.findFirst({
    where: { id: context.privacySessionId, userId: context.userId, ...activePrivacySessionWhere() },
    select: { id: true },
  }));
}

async function privacySessionId(orgId: string, userId: string, cookie?: string): Promise<string | undefined> {
  const token = cookie?.split(';').map(pair => pair.trim()).find(pair => pair.startsWith('priv_session='))?.slice('priv_session='.length);
  if (!token) return;
  const session = await withTenant(orgId, () => prisma.userPrivacySession.findFirst({
    where: { sessionToken: token, userId, ...activePrivacySessionWhere() },
    select: { id: true },
  }));
  return session?.id;
}

/** Register before event handlers so connections carry a verified session. */
export function registerSocketAuth(io: Server, app: FastifyInstance): void {
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token || socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');
      if (typeof token !== 'string' || !token) return next(new Error('unauthorized'));

      const claim = app.jwt.verify<PrincipalClaim & { exp?: number; typ?: string }>(token);
      if (claim.typ !== 'access' || typeof claim.sid !== 'string') return next(new Error('legacy_token_rejected'));
      if (typeof claim.exp !== 'number' || !Number.isSafeInteger(claim.exp) || claim.exp * 1000 <= Date.now()) {
        return next(new Error('token_expired'));
      }

      const principal = await loadCurrentPrincipal(claim);
      if (!principal) return next(new Error('unauthorized'));
      const unlockId = await privacySessionId(principal.orgId, principal.id, socket.handshake.headers.cookie);
      if (claim.exp * 1000 <= Date.now()) return next(new Error('token_expired'));
      socket.data.authCtx = {
        userId: principal.id, orgId: principal.orgId, role: principal.role,
        tv: principal.tv, sid: claim.sid, exp: claim.exp, privacySessionId: unlockId,
      } satisfies SocketAuthCtx;
      return next();
    } catch {
      return next(new Error('unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    const context = getSocketAuth(socket);
    if (!context) return socket.disconnect(true);

    const delay = Math.min(2_147_483_647, Math.max(0, context.exp * 1000 - Date.now()));
    const expiryTimer = setTimeout(() => socket.disconnect(true), delay);
    expiryTimer.unref();
    socket.once('disconnect', () => clearTimeout(expiryTimer));
    void socket.join([`org:${context.orgId}`, socketUserRoom(context.orgId, context.userId)]);
  });
}
