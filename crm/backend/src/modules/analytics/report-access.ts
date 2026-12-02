import type { FastifyReply, FastifyRequest } from 'fastify';
import { Prisma } from '@prisma/client';
import { prisma, type TxClient } from '../../shared/database/prisma-client.js';
import { getContactScope } from '../contacts/contact-scope.js';
import { buildPrivacyContext } from '../privacy/redact.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { applyOwnerScope, getOwnerScope } from '../rbac/owner-scope.js';
import { visibleZaloContentWhere } from '../zalo/zalo-access-middleware.js';
import { DISPLAYABLE_NICK_WHERE } from '../zalo/zalo-scope.js';

export interface ReportScope {
  userIds: string[] | null;
  contactIds: string[] | null;
  accountIds: string[] | null;
}

type ReportKind = 'team' | 'analytics';

export const organizationReportScope: ReportScope = {
  userIds: null, contactIds: null, accountIds: [],
};

export async function savedReportOwnerWhere(
  orgId: string, userId: string, role: string, purpose: 'read' | 'write', tx?: TxClient,
): Promise<Pick<Prisma.SavedReportWhereInput, 'orgId' | 'createdBy'>> {
  const scope = await getOwnerScope({ orgId, userId, legacyRole: role, purpose, tx });
  return { orgId, ...applyOwnerScope(scope, 'createdBy') };
}

export function idFilter(ids: string[] | null) {
  return ids === null ? undefined : { in: ids };
}

export function idsSql(column: Prisma.Sql, ids: string[] | null) {
  return ids === null ? Prisma.empty : Prisma.sql`AND ${column} = ANY(${ids}::text[])`;
}

export async function readableReportAccountIds(request: FastifyRequest): Promise<string[]> {
  const { id, orgId } = request.user!;
  const privacy = await buildPrivacyContext(request);
  const accounts = await prisma.zaloAccount.findMany({
    where: { orgId, AND: [DISPLAYABLE_NICK_WHERE, visibleZaloContentWhere(id, privacy.privacyUnlocked)] },
    select: { id: true },
  });
  return accounts.map(account => account.id);
}

export async function resolveReportScope(
  request: FastifyRequest,
  options: { kind?: ReportKind; organizationMetrics?: boolean } = {},
): Promise<ReportScope> {
  const { id, orgId, role } = request.user!;
  const [contact, accountIds] = await Promise.all([
    options.organizationMetrics || role === 'owner' || role === 'admin' ? null : getContactScope(id, orgId, role),
    readableReportAccountIds(request),
  ]);
  if (!contact) return { ...organizationReportScope, accountIds };
  const userIds = Array.from(contact.visibleUserIds);
  let contactIds = contact.accessibleContactIds;
  if (options.kind === 'analytics' && contactIds === null) {
    // Contact-wide browsing is a separate grant from organization analytics.
    const access = await prisma.contactAccess.findMany({
      where: { orgId, userId: { in: userIds } },
      select: { contactId: true },
      distinct: ['contactId'],
    });
    contactIds = access.map(row => row.contactId);
  }
  return {
    userIds,
    contactIds,
    accountIds,
  };
}

export async function authorizedReportScope(
  request: FastifyRequest, reply: FastifyReply,
  kind: ReportKind = 'team',
): Promise<ReportScope | undefined> {
  const user = request.user!;
  if (user.role === 'owner' || user.role === 'admin') return resolveReportScope(request);
  const [canAccess, canViewAll] = await Promise.all([
    userHasGrant(user.id, 'engagement_score', 'access'),
    userHasGrant(user.id, 'engagement_score', 'view_all'),
  ]);
  if (!canAccess || (kind === 'team' && !canViewAll)) {
    reply.code(403).send({ error: 'Report access is required', code: 'reports_member_forbidden' });
    return;
  }
  return resolveReportScope(request, { kind, organizationMetrics: kind === 'analytics' && canViewAll });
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
