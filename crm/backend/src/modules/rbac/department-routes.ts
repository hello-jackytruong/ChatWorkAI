/**
 * department-routes.ts — RBAC Phase Phân Quyền 2026-05-21
 *
 * REST endpoints cho Department tree management.
 * Auth: tất cả routes require JWT + (sẽ thêm rbac middleware 'department.*' ở D8).
 */
import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import {
  getOrgDepartmentTree,
  createDepartment,
  updateDepartment,
  archiveDepartment,
  assignUserToDepartment,
  removeUserFromDepartment,
  getUsersUnderDepartment,
} from './department-service.js';
import { getOwnerScope } from './owner-scope.js';
import { requireGrant } from './rbac-middleware.js';
import { isOrganizationMcp, runOrganizationAction } from '../mcp-auth/organization-actions.js';
import { mayManageEmployee } from './permission-delegation.js';
import {
  AdministrationError, isOrganizationAdmin, requireManagedEmployee, requireOrganizationAdmin, withAdministration, writeAdministrationAudit,
} from './administration-policy.js';

export async function registerDepartmentRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/v1/departments — full tree
  app.get('/api/v1/departments', { preHandler: [authMiddleware, requireGrant('department', 'access')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    const scope = request.mcpProvenance?.source === 'pat' ? await getOwnerScope({
      orgId: user.orgId, userId: user.id, legacyRole: user.role,
    }) : null;
    const tree = await getOrgDepartmentTree(user.orgId, scope && !scope.canViewAll ? scope.visibleUserIds : undefined);
    return reply.send({ tree });
  });

  app.post('/api/v1/departments', { preHandler: authMiddleware }, async (request, reply) => {
    if (!isOrganizationAdmin(request.user!.role)) return reply.code(403).send({ code: 'DEPARTMENT_ASSIGNMENT_DENIED' });
    const body = (request.body ?? {}) as { name?: string; parentId?: string | null; displayOrder?: number };
    if (request.mcpProvenance?.source === 'pat' &&
        (Object.keys(body).some(key => !['name', 'parentId', 'displayOrder', 'operationId'].includes(key)) ||
          (body.parentId != null && typeof body.parentId !== 'string') ||
          (body.displayOrder !== undefined && !Number.isSafeInteger(body.displayOrder)))) {
      return reply.code(400).send({ code: 'INVALID_DEPARTMENT' });
    }
    return runOrganizationAction(request, reply, async () => {
      const department = await withAdministration(request.user!, [], async (tx, actor) => {
        requireOrganizationAdmin(actor);
        const created = await createDepartment(tx, {
          orgId: actor.orgId, name: body.name ?? '', parentId: body.parentId ?? null, displayOrder: body.displayOrder,
        });
        await writeAdministrationAudit(tx, actor, 'department.create', 'department', created.id, {
          before: null, after: { name: created.name, parentId: body.parentId ?? null },
        });
        return created;
      });
      return { ok: true, department };
    });
  });

  app.patch('/api/v1/departments/:id', { preHandler: authMiddleware }, async (request) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { name?: string; parentId?: string | null; displayOrder?: number };
    const department = await withAdministration(request.user!, [], async (tx, actor) => {
      requireOrganizationAdmin(actor);
      const before = await tx.department.findFirst({
        where: { id, orgId: actor.orgId, archivedAt: null }, select: { name: true, parentId: true, displayOrder: true },
      });
      const updated = await updateDepartment(tx, {
        orgId: actor.orgId, id, name: body.name, parentId: body.parentId, displayOrder: body.displayOrder,
      });
      await writeAdministrationAudit(tx, actor, 'department.update', 'department', id, {
        before,
        after: {
          name: updated.name,
          parentId: body.parentId === undefined ? before?.parentId ?? null : body.parentId,
          displayOrder: body.displayOrder ?? before?.displayOrder ?? 0,
        },
      });
      return updated;
    });
    return { ok: true, department };
  });

  app.delete('/api/v1/departments/:id', { preHandler: authMiddleware }, async (request) => {
    const { id } = request.params as { id: string };
    await withAdministration(request.user!, [], async (tx, actor) => {
      requireOrganizationAdmin(actor);
      await archiveDepartment(tx, actor.orgId, id);
      await writeAdministrationAudit(tx, actor, 'department.archive', 'department', id, {
        before: { archived: false }, after: { archived: true },
      });
    });
    return { ok: true };
  });

  app.post('/api/v1/departments/:id/members', { preHandler: authMiddleware }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { userId, deptRole = 'member' } = (request.body ?? {}) as { userId?: unknown; deptRole?: unknown };
    if (typeof userId !== 'string' || !userId.trim()) throw new AdministrationError(400, 'userId required');
    if (deptRole !== 'leader' && deptRole !== 'deputy' && deptRole !== 'member') {
      throw new AdministrationError(400, 'Vai trò phòng ban không hợp lệ');
    }
    try {
      await withAdministration(request.user!, [userId], async (tx, actor, [target]) => {
        requireOrganizationAdmin(actor);
        if (isOrganizationMcp(request) && !mayManageEmployee(actor, target)) {
          throw new AdministrationError(403, 'Không có quyền sửa phòng ban của nhân viên này', 'DEPARTMENT_ASSIGNMENT_DENIED');
        }
        requireManagedEmployee(actor, target);
        const before = await tx.departmentMember.findUnique({
          where: { userId }, select: { departmentId: true, deptRole: true },
        });
        await assignUserToDepartment(tx, { orgId: actor.orgId, departmentId: id, userId, deptRole });
        await writeAdministrationAudit(tx, actor, 'department.assign_member', 'user', userId, {
          before, after: { departmentId: id, deptRole },
        });
      });
      return { ok: true };
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') {
        return reply.status(409).send({ error: 'Vị trí này đã có người được bổ nhiệm' });
      }
      throw error;
    }
  });

  app.delete('/api/v1/departments/:id/members/:userId', { preHandler: authMiddleware }, async (request) => {
    const { id, userId } = request.params as { id: string; userId: string };
    await withAdministration(request.user!, [userId], async (tx, actor, [target]) => {
      requireOrganizationAdmin(actor);
      if (isOrganizationMcp(request) && !mayManageEmployee(actor, target)) {
        throw new AdministrationError(403, 'Không có quyền sửa phòng ban của nhân viên này', 'DEPARTMENT_ASSIGNMENT_DENIED');
      }
      requireManagedEmployee(actor, target);
      const before = await tx.departmentMember.findUnique({
        where: { userId }, select: { departmentId: true, deptRole: true },
      });
      await removeUserFromDepartment(tx, actor.orgId, userId, id);
      if (before?.departmentId === id) {
        await writeAdministrationAudit(tx, actor, 'department.remove_member', 'user', userId, { before, after: null });
      }
    });
    return { ok: true };
  });

  // GET /api/v1/departments/:id/members-tree — list users trong dept + sub-depts
  // Endpoint này dùng cho leader xem danh sách "ai dưới quyền tôi"
  app.get('/api/v1/departments/:id/members-tree', { preHandler: [authMiddleware, requireGrant('department', 'access')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    const { id } = request.params as { id: string };
    const scope = request.mcpProvenance?.source === 'pat' ? await getOwnerScope({
      orgId: user.orgId, userId: user.id, legacyRole: user.role,
    }) : null;
    const userIds = await getUsersUnderDepartment(user.orgId, id, scope && !scope.canViewAll ? scope.visibleUserIds : undefined);
    return reply.send({ userIds });
  });
}
