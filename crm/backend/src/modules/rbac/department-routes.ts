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
import { requireGrant } from './rbac-middleware.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { auditOrganizationAction, runOrganizationAction } from '../mcp-auth/organization-actions.js';
import { mayManageEmployee } from './permission-delegation.js';

export async function registerDepartmentRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/v1/departments — full tree
  app.get('/api/v1/departments', { preHandler: [authMiddleware, requireGrant('department', 'access')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    const tree = await getOrgDepartmentTree(user.orgId);
    return reply.send({ tree });
  });

  // POST /api/v1/departments — tạo dept mới
  app.post('/api/v1/departments', { preHandler: [authMiddleware, requireGrant('department', 'create')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    const body = (request.body ?? {}) as {
      name?: string;
      parentId?: string | null;
      displayOrder?: number;
    };
    return runOrganizationAction(request, reply, async () => {
      try {
        const dept = await createDepartment({
          orgId: user.orgId,
          name: body.name ?? '',
          parentId: body.parentId ?? null,
          displayOrder: body.displayOrder,
        });
        await auditOrganizationAction(user, 'department.create', 'department', dept.id);
        return { ok: true, department: dept };
      } catch (e: any) {
        return reply.status(400).send({ error: e.message });
      }
    });
  });

  // PATCH /api/v1/departments/:id — rename, move parent, reorder
  app.patch('/api/v1/departments/:id', { preHandler: [authMiddleware, requireGrant('department', 'edit')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      name?: string;
      parentId?: string | null;
      displayOrder?: number;
    };
    try {
      const dept = await updateDepartment({
        orgId: user.orgId,
        id,
        name: body.name,
        parentId: body.parentId,
        displayOrder: body.displayOrder,
      });
      await auditOrganizationAction(user, 'department.update', 'department', id);
      return reply.send({ ok: true, department: dept });
    } catch (e: any) {
      return reply.status(400).send({ error: e.message });
    }
  });

  // DELETE /api/v1/departments/:id — archive (soft delete)
  app.delete('/api/v1/departments/:id', { preHandler: [authMiddleware, requireGrant('department', 'delete')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    const { id } = request.params as { id: string };
    try {
      await archiveDepartment(user.orgId, id);
      await auditOrganizationAction(user, 'department.archive', 'department', id);
      return reply.send({ ok: true });
    } catch (e: any) {
      return reply.status(400).send({ error: e.message });
    }
  });

  // POST /api/v1/departments/:id/members — add/move user vào dept với role
  app.post('/api/v1/departments/:id/members', { preHandler: [authMiddleware, requireGrant('user', 'edit')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      userId?: string;
      deptRole?: 'leader' | 'deputy' | 'member';
    };
    if (!body.userId) return reply.status(400).send({ error: 'userId required' });
    const deptRole = body.deptRole ?? 'member';
    if (!['member', 'leader', 'deputy'].includes(deptRole)) return reply.code(400).send({ code: 'INVALID_DEPARTMENT_ROLE' });
    const target = await prisma.user.findFirst({ where: { id: body.userId, orgId: user.orgId }, select: { id: true, role: true } });
    if (!target) return reply.code(404).send({ code: 'USER_NOT_FOUND' });
    if (!mayManageEmployee(user, target) || target.id === user.id) return reply.code(403).send({ code: 'DEPARTMENT_ASSIGNMENT_DENIED' });
    try {
      await assignUserToDepartment({
        orgId: user.orgId,
        departmentId: id,
        userId: body.userId,
        deptRole,
      });
      await auditOrganizationAction(user, 'department.assign_member', 'user', target.id, { departmentId: id, deptRole });
      return reply.send({ ok: true });
    } catch (e: any) {
      // Catch unique constraint violation (1 leader/dept hoặc 1 deputy/dept đã có)
      if (e.code === 'P2002') {
        const which = deptRole === 'leader' ? 'trưởng phòng' : deptRole === 'deputy' ? 'phó phòng' : 'thành viên';
        return reply.status(409).send({ error: `Phòng ban đã có ${which} — đổi role hoặc remove người cũ trước` });
      }
      return reply.status(400).send({ error: e.message });
    }
  });

  // DELETE /api/v1/departments/:id/members/:userId — remove user khỏi dept
  app.delete('/api/v1/departments/:id/members/:userId', { preHandler: [authMiddleware, requireGrant('user', 'edit')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    // FIX codex review #6: validate user thuộc đúng dept :id trước khi remove
    const { id: deptId, userId } = request.params as { id: string; userId: string };
    const target = await prisma.user.findFirst({ where: { id: userId, orgId: user.orgId }, select: { id: true, role: true } });
    if (!target) return reply.code(404).send({ code: 'USER_NOT_FOUND' });
    if (!mayManageEmployee(user, target) || target.id === user.id) return reply.code(403).send({ code: 'DEPARTMENT_ASSIGNMENT_DENIED' });
    try {
      await removeUserFromDepartment(user.orgId, userId, deptId);
      await auditOrganizationAction(user, 'department.remove_member', 'user', userId, { departmentId: deptId });
      return reply.send({ ok: true });
    } catch (e: any) {
      return reply.status(400).send({ error: e.message });
    }
  });

  // GET /api/v1/departments/:id/members-tree — list users trong dept + sub-depts
  // Endpoint này dùng cho leader xem danh sách "ai dưới quyền tôi"
  app.get('/api/v1/departments/:id/members-tree', { preHandler: [authMiddleware, requireGrant('department', 'access')] }, async (request, reply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'unauthorized' });
    const { id } = request.params as { id: string };
    const userIds = await getUsersUnderDepartment(user.orgId, id);
    return reply.send({ userIds });
  });
}
