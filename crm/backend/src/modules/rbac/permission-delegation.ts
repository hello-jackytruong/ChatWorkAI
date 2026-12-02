import { prisma } from '../../shared/database/prisma-client.js';
import { hasGrant, sanitizeGrants, RESOURCES, RESOURCE_ACTIONS } from './permission-types.js';

type Actor = { id: string; orgId: string; role: string };
type Group = { id: string; archivedAt: Date | null; grants: unknown };
export const isOrganizationAdministrator = (role: string) => role === 'owner' || role === 'admin';

export async function mayDelegateGrants(actor: Actor, proposed: unknown, groupId?: string) {
  if (isOrganizationAdministrator(actor.role)) return true;
  const current = await prisma.user.findFirst({
    where: { id: actor.id, orgId: actor.orgId },
    select: { permissionGroupId: true, permissionGroup: { select: { grants: true, archivedAt: true } } },
  });
  if (!current || (groupId !== undefined && current.permissionGroupId === groupId)) return false;
  const grants = current.permissionGroup?.archivedAt ? {} : sanitizeGrants(current.permissionGroup?.grants);
  const requested = sanitizeGrants(proposed);
  return RESOURCES.every((resource) => RESOURCE_ACTIONS[resource].every((action) =>
    !hasGrant(requested, resource, action) ||
    hasGrant(grants, resource, action),
  ));
}

export function mayManageEmployee(actor: Actor, target: { id: string; role: string }) {
  if (target.role === 'owner') return false;
  if (actor.role === 'owner') return true;
  return target.id !== actor.id && target.role !== 'admin';
}

export async function findAssignableGroup(actor: Actor, groupId: string): Promise<Group | null> {
  return prisma.permissionGroup.findFirst({
    where: { id: groupId, orgId: actor.orgId, archivedAt: null },
    select: { id: true, archivedAt: true, grants: true },
  });
}
