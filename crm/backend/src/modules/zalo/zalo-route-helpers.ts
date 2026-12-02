/**
 * zalo-route-helpers.ts — Shared helpers for Zalo route handlers.
 * Account resolution, permission checking, and error handling.
 */
import type { FastifyRequest, FastifyReply } from 'fastify';
import { zaloOps, ZaloOpError } from '../../shared/zalo-operations.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { zaloContentWhere } from './zalo-access-middleware.js';
import { buildPrivacyContext, canSeeConversationContent } from '../privacy/redact.js';
import { logger } from '../../shared/utils/logger.js';

export type Permission = 'read' | 'chat' | 'admin';


/** Validate accountId belongs to user's org, throw 404 if not */
export async function resolveAccount(accountId: string, orgId: string) {
  const account = await prisma.zaloAccount.findFirst({ where: { id: accountId, orgId } });
  if (!account) throw new ZaloOpError('Account not found', 'INVALID_PARAMS', 404);
  return account;
}

/** Check user has sufficient permission on the Zalo account. Returns false and sends reply if denied. */
export async function checkAccess(request: FastifyRequest, reply: FastifyReply, accountId: string, minPermission: Permission): Promise<boolean> {
  const user = request.user!;
  const isPat = request.mcpProvenance?.source === 'pat';
  if (isPat && !request.mcpPatNickScope?.includes(accountId)) {
    reply.code(403).send({ error: 'Không có quyền truy cập tài khoản Zalo này' });
    return false;
  }
  const account = await prisma.zaloAccount.findFirst({
    where: { id: accountId, orgId: user.orgId, ...zaloContentWhere(user.id, minPermission),
      ...(isPat && { archivedAt: null, privacyMode: 'sub' }) },
    select: { ownerUserId: true, privacyMode: true, archivedAt: true },
  });
  if (!account) {
    reply.code(403).send({ error: 'Không có quyền truy cập tài khoản Zalo này' });
    return false;
  }
  if (minPermission !== 'read' && account.archivedAt) {
    reply.code(409).send({ code: 'NICK_ARCHIVED', error: 'Nick đã lưu trữ chỉ có thể đọc.' });
    return false;
  }
  if (!canSeeConversationContent({ zaloAccount: account }, await buildPrivacyContext(request))) {
    reply.code(403).send({ code: 'PRIVACY_LOCKED', error: 'Cần mở khoá nick riêng tư.' });
    return false;
  }
  return true;
}

export async function currentZaloGroupIds(accountId: string): Promise<Set<string>> {
  const groups = await zaloOps.getAllGroups(accountId) as {
    gridVerMap?: Record<string, unknown>; gridInfoMap?: Record<string, unknown>;
  } | null;
  return new Set(Object.keys(groups?.gridVerMap ?? groups?.gridInfoMap ?? {}));
}

export async function requirePatGroupMembership(reply: FastifyReply, accountId: string, groupId: string) {
  if ((await currentZaloGroupIds(accountId)).has(groupId)) return true;
  reply.code(404).send({ code: 'ZALO_GROUP_NOT_FOUND', error: 'Group not found on the selected nick' });
  return false;
}

export async function requirePatKnownFriend(
  request: FastifyRequest, reply: FastifyReply, accountId: string, uid: string,
) {
  if (request.mcpProvenance?.source !== 'pat') return true;
  const friend = /^\d{1,30}$/.test(uid) && await prisma.friend.findFirst({
    where: { orgId: request.user!.orgId, zaloAccountId: accountId, zaloUidInNick: uid, removedAt: null },
    select: { id: true },
  });
  if (friend) return true;
  reply.code(404).send({ code: 'ZALO_FRIEND_NOT_FOUND', error: 'Zalo user not found on the selected nick' });
  return false;
}

export async function getAccessibleZaloAccountIds(user: { id: string; orgId: string; role: string }): Promise<string[]> {
  const accounts = await prisma.zaloAccount.findMany({
    where: { orgId: user.orgId, archivedAt: null, ...zaloContentWhere(user.id) }, select: { id: true },
  });
  return accounts.map(account => account.id);
}

/** Map ZaloOpError to HTTP response, fallback 500 for unknown errors */
export function handleError(reply: FastifyReply, err: unknown, op: string) {
  if (err instanceof ZaloOpError) {
    return reply.status(err.statusCode).send({ error: err.message, code: err.code });
  }
  logger.error(`[zalo-routes] ${op} failed:`, err);
  return reply.status(500).send({ error: 'Internal server error' });
}
