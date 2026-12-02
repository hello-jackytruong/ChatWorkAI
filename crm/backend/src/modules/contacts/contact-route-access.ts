import type { FastifyRequest } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { buildOffendingContactIds, buildPrivacyContext } from '../privacy/redact.js';
import { checkZaloAccess } from '../zalo/zalo-access-middleware.js';
import { getContactScope } from './contact-scope.js';

type User = NonNullable<FastifyRequest['user']>;

export async function canEditContactRecords(request: FastifyRequest, contactIds: string[]) {
  const user = request.user!;
  const ids = [...new Set(contactIds)];
  if (ids.length === 0) return false;
  const scope = await getContactScope(user.id, user.orgId, user.role);
  if (!scope.isOrgAdmin) {
    const directlyAssigned = await prisma.contactAccess.count({
      where: { orgId: user.orgId, userId: user.id, contactId: { in: ids } },
    });
    if (directlyAssigned !== ids.length) return false;
  }
  const privacy = await buildPrivacyContext(request);
  return (await buildOffendingContactIds(ids, privacy)).size === 0;
}

export async function canAssignContact(user: User, assigneeId: string | null | undefined) {
  if (!assigneeId || assigneeId === user.id) return true;
  const scope = await getContactScope(user.id, user.orgId, user.role);
  if (!scope.isOrgAdmin && !scope.visibleUserIds.has(assigneeId)) return false;
  return !!(await prisma.user.findFirst({ where: { id: assigneeId, orgId: user.orgId }, select: { id: true } }));
}

export async function canEditFriendRecord(user: User, accountId: string) {
  const account = await prisma.zaloAccount.findFirst({
    where: { id: accountId, orgId: user.orgId, archivedAt: null },
    select: { privacyMode: true, ownerUserId: true },
  });
  if (!account || (account.privacyMode === 'main' && account.ownerUserId !== user.id)) return false;
  return (await checkZaloAccess({
    userId: user.id, orgId: user.orgId, role: user.role, zaloAccountId: accountId, minPermission: 'chat',
  })) === 'ok';
}
