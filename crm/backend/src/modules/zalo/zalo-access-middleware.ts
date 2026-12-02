import type { FastifyRequest, FastifyReply } from 'fastify';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma-client.js';
import { buildPrivacyContext, canSeeConversationContent } from '../privacy/redact.js';

export const readableZaloPermissions = ['read', 'chat', 'admin'] as const;
type Permission = typeof readableZaloPermissions[number];
const hierarchy: Record<Permission, number> = { read: 1, chat: 2, admin: 3 };

export function zaloContentWhere(userId: string, minimum: Permission = 'read'): Prisma.ZaloAccountWhereInput {
  return {
    OR: [
      { ownerUserId: userId },
      { access: { some: { userId, permission: { in: readableZaloPermissions.filter(value => hierarchy[value] >= hierarchy[minimum]) } } } },
    ],
  };
}

export function visibleZaloContentWhere(userId: string, privacyUnlocked: boolean): Prisma.ZaloAccountWhereInput {
  return {
    AND: [
      zaloContentWhere(userId),
      { OR: [{ privacyMode: 'sub' }, ...(privacyUnlocked ? [{ privacyMode: 'main', ownerUserId: userId }] : [])] },
    ],
  };
}

export type ZaloAccessResult = 'ok' | 'no_grant' | 'insufficient';
type ZaloAccessArgs = {
  userId: string;
  orgId: string;
  role: string;
  zaloAccountId: string;
  minPermission: Permission;
};

export async function checkZaloAccess({
  userId, orgId, role, zaloAccountId, minPermission,
}: ZaloAccessArgs): Promise<ZaloAccessResult> {
  const account = await prisma.zaloAccount.findFirst({
    where: { id: zaloAccountId, orgId },
    select: { ownerUserId: true },
  });
  if (!account) return 'no_grant';
  if (account.ownerUserId === userId ||
      (minPermission === 'admin' && ['owner', 'admin'].includes(role))) return 'ok';

  const access = await prisma.zaloAccountAccess.findFirst({
    where: { zaloAccountId, userId }, select: { permission: true },
  });
  if (!access) return 'no_grant';
  return (hierarchy[access.permission as Permission] ?? 0) >= hierarchy[minPermission] ? 'ok' : 'insufficient';
}

export async function hasZaloAccess(args: ZaloAccessArgs): Promise<boolean> {
  return (await checkZaloAccess(args)) === 'ok';
}

export function requireZaloAccess(minPermission: Permission) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user;
    if (!user) return reply.status(401).send({ error: 'Unauthorized' });

    const params = request.params as Record<string, string>;
    let accountId = params.zaloAccountId || params.accountId;
    if (!accountId && params.id) {
      const conversation = await prisma.conversation.findFirst({
        where: { id: params.id, orgId: user.orgId },
        select: { zaloAccountId: true },
      });
      if (!conversation) return reply.code(404).send({ error: 'Not found' });
      accountId = conversation.zaloAccountId;
    }
    if (!accountId) return reply.code(404).send({ error: 'Not found' });

    const result = await checkZaloAccess({
      userId: user.id, orgId: user.orgId, role: user.role, zaloAccountId: accountId, minPermission,
    });
    if (result !== 'ok') {
      return reply.code(403).send({ error: result === 'no_grant' ? 'Không có quyền truy cập tài khoản Zalo này' : 'Không đủ quyền' });
    }

    if (minPermission === 'chat') {
      const account = await prisma.zaloAccount.findFirst({
        where: { id: accountId, orgId: user.orgId },
        select: { privacyMode: true, ownerUserId: true, archivedAt: true },
      });
      if (!account) return reply.code(404).send({ error: 'Not found' });
      if (account.archivedAt) return reply.code(409).send({ code: 'NICK_ARCHIVED', error: 'Nick đã lưu trữ chỉ có thể đọc.' });
      if (account.privacyMode !== 'sub' && !canSeeConversationContent({ zaloAccount: account }, await buildPrivacyContext(request))) {
        return reply.code(403).send({ code: 'PRIVACY_LOCKED', error: 'Cần mở khoá nick riêng tư.' });
      }
    }
  };
}
