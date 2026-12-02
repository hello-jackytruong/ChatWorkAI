import type { Server } from 'socket.io';
import { assertContactVisible } from '../../modules/contacts/contact-scope.js';
import { userHasGrant } from '../../modules/rbac/permission-group-service.js';
import type { Resource } from '../../modules/rbac/permission-types.js';
import { readableZaloPermissions } from '../../modules/zalo/zalo-access-middleware.js';
import { prisma } from '../database/prisma-client.js';
import { withTenant } from '../tenant/tenant-context.js';
import { logger } from '../utils/logger.js';
import {
  activePrivacySessionWhere, getCurrentSocketAuth, getSocketAuth, socketUserRoom,
} from './socket-auth.js';

type RealtimeServer = Server | null | undefined;
type Payload = object;
type NickScope = { orgId: string; accountId: string };

export const qrSocketRoom = (orgId: string, accountId: string) => `org:${orgId}:qr:${accountId}`;

async function currentSockets(io: Server, orgId: string, rooms: string[], resource?: Resource) {
  const sockets = await io.in(rooms).fetchSockets();
  const principalChecks = new Map<string, ReturnType<typeof getCurrentSocketAuth>>();
  const candidates = await Promise.all(sockets.map(async socket => {
    const auth = getSocketAuth(socket);
    if (!auth || auth.orgId !== orgId || auth.exp * 1000 <= Date.now()) return;
    const key = JSON.stringify([auth.userId, auth.sid, auth.tv]);
    const check = principalChecks.get(key) ?? (async () => {
      const context = await getCurrentSocketAuth(socket);
      if (!context || !resource) return context;
      const allowed = await withTenant(orgId, () => userHasGrant(context.userId, resource, 'access'));
      return allowed ? context : undefined;
    })();
    principalChecks.set(key, check);
    const current = await check;
    if (current) return { id: socket.id, auth: { ...auth, role: current.role } };
  }));
  return candidates.filter(candidate => candidate !== undefined);
}

/** Emit to checked connection IDs without retaining packets for Socket.IO recovery. */
function deliver(
  io: Server,
  sockets: Array<{ id: string; auth: { exp: number } }>,
  event: string,
  payload: Payload,
) {
  const now = Date.now();
  const ids = sockets.filter(socket => socket.auth.exp * 1000 > now).map(socket => socket.id);
  if (ids.length) io.to(ids).volatile.emit(event, payload);
}

function nickEventResource(event: string): Resource {
  if (event === 'friend:presence' || event.startsWith('chat:') || event === 'zalo:typing' || event === 'zalo:message-status') {
    return 'conversation';
  }
  return event.startsWith('friend:') ? 'friend' : 'zalo_account';
}

function nickRecipients(scope: NickScope, privacyIds: string[] = []) {
  return withTenant(scope.orgId, () => prisma.zaloAccount.findFirst({
    where: { id: scope.accountId, orgId: scope.orgId, archivedAt: null },
    select: {
      ownerUserId: true,
      privacyMode: true,
      access: {
        where: { permission: { in: [...readableZaloPermissions] }, user: { orgId: scope.orgId } },
        select: { userId: true },
      },
      owner: {
        select: {
          privacySessions: {
            where: { id: { in: privacyIds }, ...activePrivacySessionWhere() },
            select: { id: true },
          },
        },
      },
    },
  }));
}

export async function emitNickEvent(
  io: RealtimeServer, scope: NickScope, event: string,
  payload: Payload | ((nick: { privacyMode: string; ownerUserId: string }) => Payload),
): Promise<void> {
  if (!io || !scope.orgId || !scope.accountId) return;
  try {
    const nick = await nickRecipients(scope);
    if (!nick || !['sub', 'main'].includes(nick.privacyMode)) return;
    const ids = new Set([nick.ownerUserId, ...(nick.privacyMode === 'sub' ? nick.access.map(a => a.userId) : [])]);
    const sockets = await currentSockets(io, scope.orgId, [...ids].map(id => socketUserRoom(scope.orgId, id)), nickEventResource(event));
    if (!sockets.length) return;

    // Re-read after asynchronous socket discovery and validation. ACL, ownership and Privacy
    // changes take effect for the next delivery even if sockets remain connected.
    const fresh = await nickRecipients(scope, sockets.flatMap(({ auth }) => auth.privacySessionId ?? []));
    if (!fresh) return;
    const permitted = new Set(fresh.access.map(a => a.userId));
    const unlocks = new Set(fresh.owner.privacySessions.map(session => session.id));
    const recipients = sockets.filter(({ auth }) => {
      if (fresh.privacyMode === 'sub') return auth.userId === fresh.ownerUserId || permitted.has(auth.userId);
      return fresh.privacyMode === 'main' && auth.userId === fresh.ownerUserId && auth.privacySessionId && unlocks.has(auth.privacySessionId);
    });
    deliver(io, recipients, event, typeof payload === 'function' ? payload(fresh) : payload);
  } catch (err) {
    logger.warn(`[realtime] Could not authorize ${event}:`, err);
  }
}

export async function emitQrEvent(io: RealtimeServer, scope: NickScope, event: string, payload: Payload, stillCurrent?: () => boolean): Promise<void> {
  if (!io) return;
  try {
    const sockets = await currentSockets(io, scope.orgId, [qrSocketRoom(scope.orgId, scope.accountId)]);
    if (!sockets.length) return;
    const account = await withTenant(scope.orgId, () => prisma.zaloAccount.findFirst({
      where: { id: scope.accountId, orgId: scope.orgId, archivedAt: null },
      select: { ownerUserId: true },
    }));
    if (account && (stillCurrent?.() ?? true)) deliver(io, sockets.filter(({ auth }) => auth.userId === account.ownerUserId), event, payload);
  } catch (err) {
    logger.warn(`[realtime] Could not authorize ${event}:`, err);
  }
}

async function emitAuthorized(
  io: RealtimeServer, orgId: string, rooms: string[], event: string, payload: Payload,
  visible?: (userId: string, role: string) => Promise<boolean>,
  resource?: Resource,
): Promise<void> {
  if (!io || !rooms.length) return;
  try {
    let sockets = await currentSockets(io, orgId, rooms, resource);
    if (visible) {
      const checks = new Map<string, Promise<boolean>>();
      const candidates = await Promise.all(sockets.map(async socket => {
        const { userId, role } = socket.auth;
        const allowed = checks.get(userId) ?? withTenant(orgId, () => visible(userId, role), { userId, role });
        checks.set(userId, allowed);
        if (await allowed) return socket;
      }));
      sockets = candidates.filter(socket => socket !== undefined);
    }
    deliver(io, sockets, event, payload);
  } catch (err) {
    logger.warn(`[realtime] Could not authorize ${event}:`, err);
  }
}

export function emitUserEvent(io: RealtimeServer, target: { orgId: string; userId: string }, event: string, payload: Payload): Promise<void> {
  return emitAuthorized(io, target.orgId, [socketUserRoom(target.orgId, target.userId)], event, payload);
}

export function emitContactEvent(
  io: RealtimeServer, target: { orgId: string; contactId: string; userIds?: string[] },
  event: string, payload: Payload,
): Promise<void> {
  const { orgId, contactId, userIds } = target;
  const rooms = userIds ? userIds.map(id => socketUserRoom(orgId, id)) : [`org:${orgId}`];
  return emitAuthorized(io, orgId, rooms, event, payload, async (userId, legacyRole) => {
    const contact = await prisma.contact.findFirst({ where: { id: contactId, orgId }, select: { id: true } });
    return !!contact && await assertContactVisible({ userId, orgId, legacyRole, contactId });
  }, event === 'appointment:reminder' ? 'appointment' : 'contact');
}
