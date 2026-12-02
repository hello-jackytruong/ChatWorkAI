import { randomUUID } from 'node:crypto';
import { DEFAULT_PERMISSION_GROUPS } from './permission-types.js';
import { type AdministrationTx, AdministrationError, setEmployeePermissionGroup, writeAdministrationAudit } from './administration-policy.js';

type Actor = { id: string; orgId: string; role: string };

export interface SeedResult {
  created: number;
  existing: number;
  groups: Array<{ id: string; name: string; isSystem: boolean }>;
}

export async function seedDefaultPermissionGroups(tx: AdministrationTx, actor: Actor): Promise<SeedResult> {
  const { orgId } = actor;
  const result: SeedResult = { created: 0, existing: 0, groups: [] };

  for (const tmpl of DEFAULT_PERMISSION_GROUPS) {
    const existing = await tx.permissionGroup.findFirst({
      where: { orgId, name: tmpl.name, isSystem: true, archivedAt: null },
      select: { id: true, name: true, isSystem: true },
    });
    if (existing) {
      result.existing++;
      result.groups.push(existing);
      continue;
    }

    const created = await tx.permissionGroup.create({
      data: {
        id: randomUUID(), orgId, name: tmpl.name, isSystem: tmpl.isSystem, grants: tmpl.grants,
      },
      select: { id: true, name: true, isSystem: true },
    });
    await writeAdministrationAudit(tx, actor, 'permission_group.seed', 'permission_group', created.id, {
      before: null, after: { name: created.name, grants: tmpl.grants },
    });
    result.created++;
    result.groups.push(created);
  }

  return result;
}

/** Preview or fill missing legacy assignments. Admins can only migrate ordinary members. */
export async function migrateLegacyUsersToPermissionGroups(tx: AdministrationTx, actor: Actor, dryRun: boolean) {
  const { orgId } = actor;
  const groupNames = { owner: 'Admin', admin: 'CEO', member: 'Sale' } as const;
  type LegacyRole = keyof typeof groupNames;
  const roles: LegacyRole[] = actor.role === 'owner' ? ['owner', 'admin', 'member'] : ['member'];
  const groups = await tx.permissionGroup.findMany({
    where: { orgId, name: { in: roles.map((role) => groupNames[role]) }, isSystem: true, archivedAt: null },
    select: { id: true, name: true },
  });
  const groupByName = new Map(groups.map((group) => [group.name, group.id]));
  if (roles.some((role) => !groupByName.has(groupNames[role]))) {
    throw new AdministrationError(400, 'Cần tạo các nhóm quyền mặc định đang hoạt động trước');
  }

  const candidates = await tx.user.findMany({
    where: { orgId, role: { in: roles }, permissionGroupId: null, isActive: true, OR: [{ role: { not: 'owner' } }, { id: actor.id }] },
    orderBy: { id: 'asc' },
    select: { id: true, orgId: true, role: true, isActive: true, permissionGroupId: true },
  });
  const counts = { owner: 0, admin: 0, member: 0 };
  const users = [];
  for (const target of candidates) {
    const role = target.role as LegacyRole;
    const permissionGroupId = groupByName.get(groupNames[role])!;
    counts[role]++;
    users.push({ userId: target.id, role, permissionGroupId });
    if (!dryRun) await setEmployeePermissionGroup(tx, actor, target, permissionGroupId);
  }
  return { dryRun, ownerCount: counts.owner, adminCount: counts.admin, memberCount: counts.member, ...(dryRun && { users }) };
}
