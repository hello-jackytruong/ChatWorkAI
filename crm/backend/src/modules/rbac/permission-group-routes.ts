/**
 * permission-group-routes.ts — RBAC Phase Phân Quyền 2026-05-21
 * REST endpoints cho PermissionGroup CRUD + matrix update.
 */
import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import {
  getOrgPermissionGroups,
  getPermissionGroup,
  createPermissionGroup,
  updatePermissionGroup,
  archivePermissionGroup,
} from './permission-group-service.js';
import { RESOURCES, ACTIONS, RESOURCE_ACTIONS, type GrantsJson } from './permission-types.js';
import { requireGrant } from './rbac-middleware.js';
import { runOrganizationAction } from '../mcp-auth/organization-actions.js';
import {
  isOrganizationAdmin, requireOrganizationAdmin, withAdministration, writeAdministrationAudit,
} from './administration-policy.js';

export async function registerPermissionGroupRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/v1/permission-groups — full tree
  // RBAC fix 2026-06-08: trước đây chỉ authMiddleware → sale xem được toàn bộ cấu hình phân quyền.
  app.get('/api/v1/permission-groups', { preHandler: [authMiddleware, requireGrant('permission_group', 'access')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    const tree = await getOrgPermissionGroups(user.orgId);
    return reply.send({ tree });
  });

  // GET /api/v1/permission-groups/meta — return matrix shape (resources + actions)
  // Dùng cho frontend render UI matrix
  app.get('/api/v1/permission-groups/meta', { preHandler: [authMiddleware, requireGrant('permission_group', 'access')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    return reply.send({
      resources: RESOURCES,
      actions: ACTIONS,
      resourceActions: RESOURCE_ACTIONS,
    });
  });

  // GET /api/v1/permission-groups/:id
  app.get('/api/v1/permission-groups/:id', { preHandler: [authMiddleware, requireGrant('permission_group', 'access')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    const { id } = request.params as { id: string };
    const group = await getPermissionGroup(user.orgId, id);
    if (!group) return reply.status(404).send({ error: 'not_found' });
    return reply.send({ group });
  });

  app.post('/api/v1/permission-groups', { preHandler: authMiddleware }, async (request, reply) => {
    if (!isOrganizationAdmin(request.user!.role)) return reply.code(403).send({ code: 'PERMISSION_DELEGATION_DENIED' });
    const body = (request.body ?? {}) as {
      name?: string;
      parentId?: string | null;
      cloneFromId?: string;
      grants?: GrantsJson;
    };
    return runOrganizationAction(request, reply, async () => {
      const group = await withAdministration(request.user!, [], async (tx, actor) => {
        requireOrganizationAdmin(actor);
        const created = await createPermissionGroup(tx, {
          orgId: actor.orgId,
          name: body.name ?? '',
          parentId: body.parentId ?? null,
          cloneFromId: body.cloneFromId,
          grants: body.grants,
        });
        await writeAdministrationAudit(tx, actor, 'permission_group.create', 'permission_group', created.id, {
          before: null, after: { name: created.name, parentId: body.parentId ?? null, grants: created.grants },
        });
        return created;
      });
      return { ok: true, group };
    });
  });

  app.patch('/api/v1/permission-groups/:id', { preHandler: authMiddleware }, async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      name?: string;
      parentId?: string | null;
      displayOrder?: number;
      grants?: GrantsJson;
    };
    const group = await withAdministration(request.user!, [], async (tx, actor) => {
      requireOrganizationAdmin(actor);
      const before = await tx.permissionGroup.findFirst({
        where: { id, orgId: actor.orgId, archivedAt: null },
        select: { name: true, parentId: true, displayOrder: true, grants: true },
      });
      const updated = await updatePermissionGroup(tx, {
        orgId: actor.orgId,
        id,
        name: body.name,
        parentId: body.parentId,
        displayOrder: body.displayOrder,
        grants: body.grants,
      });
      await writeAdministrationAudit(tx, actor, 'permission_group.update', 'permission_group', id, {
        before,
        after: {
          name: updated.name,
          grants: updated.grants,
          parentId: body.parentId === undefined ? before!.parentId : body.parentId,
          displayOrder: body.displayOrder ?? before!.displayOrder,
        },
      });
      return updated;
    });
    return { ok: true, group };
  });

  app.delete('/api/v1/permission-groups/:id', { preHandler: authMiddleware }, async (request) => {
    const { id } = request.params as { id: string };
    await withAdministration(request.user!, [], async (tx, actor) => {
      requireOrganizationAdmin(actor);
      await archivePermissionGroup(tx, actor.orgId, id);
      await writeAdministrationAudit(tx, actor, 'permission_group.archive', 'permission_group', id, {
        before: { archived: false }, after: { archived: true },
      });
    });
    return { ok: true };
  });
}
