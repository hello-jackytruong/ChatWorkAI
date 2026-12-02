import type { FastifyRequest } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { buildOffendingContactIds, buildPrivacyContext, canSeeConversationContent } from '../privacy/redact.js';
import { zaloContentWhere } from '../zalo/zalo-access-middleware.js';
import { contactWriteWhere, getContactScope } from './contact-scope.js';

type User = NonNullable<FastifyRequest['user']>;

export async function canEditContactRecords(request: FastifyRequest, contactIds: string[]) {
  const user = request.user!;
  const ids = [...new Set(contactIds)];
  if (ids.length === 0) return false;
  const count = await prisma.contact.count({
    where: { ...contactWriteWhere({ userId: user.id, orgId: user.orgId, legacyRole: user.role }), id: { in: ids } },
  });
  if (count !== ids.length) return false;
  const privacy = await buildPrivacyContext(request);
  return (await buildOffendingContactIds(ids, privacy)).size === 0;
}

export async function canAssignContact(user: User, assigneeId: string | null | undefined) {
  if (assigneeId == null || assigneeId === user.id) return true;
  if (typeof assigneeId !== 'string' || !assigneeId.trim()) return false;
  const scope = await getContactScope(user.id, user.orgId, user.role);
  if (!scope.isOrgAdmin && !scope.visibleUserIds.has(assigneeId)) return false;
  return !!(await prisma.user.findFirst({ where: { id: assigneeId, orgId: user.orgId, isActive: true }, select: { id: true } }));
}

export async function canEditFriendRecord(request: FastifyRequest, accountId: string) {
  const user = request.user!;
  const account = await prisma.zaloAccount.findFirst({
    where: { id: accountId, orgId: user.orgId, archivedAt: null, ...zaloContentWhere(user.id, 'chat') },
    select: { privacyMode: true, ownerUserId: true },
  });
  return !!account && canSeeConversationContent({ zaloAccount: account }, await buildPrivacyContext(request));
}
