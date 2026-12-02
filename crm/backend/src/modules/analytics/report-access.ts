import type { FastifyReply, FastifyRequest } from 'fastify';
import { Prisma } from '@prisma/client';
import { getContactScope } from '../contacts/contact-scope.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { getZaloScope } from '../zalo/zalo-scope.js';

export interface ReportScope {
  userIds: string[] | null;
  contactIds: string[] | null;
  accountIds: string[] | null;
}

export const organizationReportScope: ReportScope = {
  userIds: null, contactIds: null, accountIds: null,
};

export function idFilter(ids: string[] | null) {
  return ids === null ? undefined : { in: ids };
}

export function idsSql(column: Prisma.Sql, ids: string[] | null) {
  return ids === null ? Prisma.empty : Prisma.sql`AND ${column} = ANY(${ids}::text[])`;
}

export async function resolveReportScope(user: NonNullable<FastifyRequest['user']>): Promise<ReportScope> {
  if (user.role === 'owner' || user.role === 'admin') return organizationReportScope;
  const [contact, zalo] = await Promise.all([
    getContactScope(user.id, user.orgId, user.role),
    getZaloScope(user.id, user.orgId, user.role),
  ]);
  return {
    userIds: Array.from(contact.visibleUserIds),
    contactIds: contact.accessibleContactIds,
    accountIds: zalo.accessibleIds,
  };
}

export async function authorizedReportScope(
  request: FastifyRequest, reply: FastifyReply,
): Promise<ReportScope | undefined> {
  const user = request.user!;
  if (user.role === 'owner' || user.role === 'admin') return organizationReportScope;
  const grants = await Promise.all([
    userHasGrant(user.id, 'engagement_score', 'access'),
    userHasGrant(user.id, 'engagement_score', 'view_all'),
  ]);
  if (!grants.every(Boolean)) {
    reply.code(403).send({ error: 'Team report access is required', code: 'reports_member_forbidden' });
    return;
  }
  return resolveReportScope(user);
}

export async function canReadOrganizationAudit(request: FastifyRequest): Promise<boolean> {
  const user = request.user!;
  if (user.role === 'owner' || user.role === 'admin') return true;
  const grants = await Promise.all([
    userHasGrant(user.id, 'audit_log', 'access'),
    userHasGrant(user.id, 'audit_log', 'view_all'),
  ]);
  return grants.every(Boolean);
}
