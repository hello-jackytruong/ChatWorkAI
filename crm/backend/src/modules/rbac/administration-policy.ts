import { Prisma } from '@prisma/client';
import { tenantTransaction } from '../../shared/database/prisma-client.js';
import { hasGrant, type Action, type GrantsJson, type Resource } from './permission-types.js';

export type AdministrationTx = Parameters<Parameters<typeof tenantTransaction>[0]>[0];
type Identity = { id: string; orgId: string };
export type AdministrationPrincipal = Identity & { tv?: number; sid?: string };
type Employee = Identity & {
  role: string;
  isActive: boolean;
  permissionGroupId: string | null;
};

export class AdministrationError extends Error {
  constructor(readonly statusCode: number, message: string, readonly code?: string) {
    super(message);
  }
}

export function isOrganizationAdmin(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

/** Serialize scope changes per organization and lock the current actor and requested users. */
export function withAdministration<T>(
  principal: AdministrationPrincipal,
  targetIds: string[],
  mutate: (tx: AdministrationTx, actor: Employee, targets: Employee[]) => Promise<T>,
): Promise<T> {
  return tenantTransaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM organizations WHERE id = ${principal.orgId} FOR NO KEY UPDATE
    `;
    const ids = [...new Set([principal.id, ...targetIds])];
    const users = await tx.$queryRaw<Array<Employee & { tokenVersion: number }>>`
      SELECT id, org_id AS "orgId", role, is_active AS "isActive", permission_group_id AS "permissionGroupId", jwt_token_version AS "tokenVersion"
      FROM users WHERE org_id = ${principal.orgId} AND id IN (${Prisma.join(ids)})
      ORDER BY id FOR NO KEY UPDATE
    `;
    const byId = new Map(users.map((user) => [user.id, user]));
    const actor = byId.get(principal.id);
    if (!actor?.isActive) {
      throw new AdministrationError(401, 'Tài khoản không tồn tại hoặc đã bị khoá', 'user_inactive');
    }

    if ((principal.tv !== undefined && principal.tv !== actor.tokenVersion) ||
      (principal.sid && !await tx.refreshToken.findFirst({
        where: { userId: actor.id, familyId: principal.sid, tokenVersion: actor.tokenVersion, revokedAt: null, expiresAt: { gt: new Date() } },
        select: { id: true },
      }))) {
      throw new AdministrationError(401, 'Phiên đã hết hạn, vui lòng đăng nhập lại', 'token_revoked');
    }

    const targets = targetIds.map((id) => {
      const target = byId.get(id);
      if (!target) throw new AdministrationError(404, 'Không tìm thấy nhân viên trong tổ chức');
      return target;
    });
    return mutate(tx, actor, targets);
  });
}

export function requireOrganizationAdmin(actor: Employee): void {
  if (!isOrganizationAdmin(actor.role)) {
    throw new AdministrationError(403, 'Chỉ chủ tổ chức hoặc quản trị viên được thay đổi quyền', 'RBAC_FORBIDDEN');
  }
}

export function requireManagedEmployee(actor: Employee, target: Employee): void {
  if (target.role === 'member' || (actor.role === 'owner' && (target.role === 'admin' || target.id === actor.id))) return;
  throw new AdministrationError(403, 'Không có quyền quản trị nhân viên này', 'RBAC_FORBIDDEN');
}

export async function requireCurrentGrant(
  tx: AdministrationTx, actor: Employee, resource: Resource, action: Action,
): Promise<void> {
  if (isOrganizationAdmin(actor.role)) return;
  const group = actor.permissionGroupId && await tx.permissionGroup.findFirst({
    where: { id: actor.permissionGroupId, orgId: actor.orgId, archivedAt: null },
    select: { grants: true },
  });
  if (!group || !hasGrant(group.grants as GrantsJson, resource, action)) {
    throw new AdministrationError(403, `Bạn không có quyền ${action} trên ${resource}`, 'RBAC_FORBIDDEN');
  }
}

export async function requireAssignablePermissionGroup(tx: AdministrationTx, orgId: string, groupId: string | null) {
  if (groupId === null) return;
  const group = await tx.permissionGroup.findFirst({
    where: { id: groupId, orgId, archivedAt: null },
    select: { id: true },
  });
  if (!group) throw new AdministrationError(400, 'Nhóm quyền không tồn tại');
}

export async function writeAdministrationAudit(
  tx: AdministrationTx,
  actor: Identity,
  action: string,
  entityType: string,
  entityId: string,
  details: Prisma.InputJsonObject,
) {
  await tx.activityLog.create({
    data: {
      orgId: actor.orgId,
      userId: actor.id,
      actorType: 'user',
      category: 'admin',
      action,
      entityType,
      entityId,
      details: { ...details, result: 'success' },
    },
  });
}

export async function setEmployeePermissionGroup(
  tx: AdministrationTx, actor: Identity, target: Employee, permissionGroupId: string | null,
): Promise<boolean> {
  if (target.permissionGroupId === permissionGroupId) return false;
  await tx.user.update({ where: { id: target.id, orgId: actor.orgId }, data: { permissionGroupId } });
  await writeAdministrationAudit(tx, actor, 'user.assign_permission_group', 'user', target.id, {
    before: { permissionGroupId: target.permissionGroupId },
    after: { permissionGroupId },
  });
  return true;
}
