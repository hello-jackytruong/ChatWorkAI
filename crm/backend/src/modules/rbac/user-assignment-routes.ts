/**
 * user-assignment-routes.ts — D7 User assignment endpoints
 *
 * Endpoints cho admin gán user vào dept + permission group + list users (filter).
 * Dùng cho frontend Settings → Users page (mirror Getfly Quản lý người dùng).
 */
import type { FastifyInstance } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { seedDefaultPermissionGroups, migrateLegacyUsersToPermissionGroups } from './seed-default-groups.js';
import { getOwnerScope } from './owner-scope.js';
import { requireGrant } from './rbac-middleware.js';
import { isOrganizationMcp } from '../mcp-auth/organization-actions.js';
import { mayManageEmployee } from './permission-delegation.js';
import {
  AdministrationError,
  requireAssignablePermissionGroup,
  requireManagedEmployee,
  requireOrganizationAdmin,
  setEmployeePermissionGroup,
  withAdministration,
} from './administration-policy.js';

export async function registerUserAssignmentRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/v1/rbac/users — list users với filter dept/group
  // Mirror Getfly Quản lý người dùng UI (columns: tên đăng nhập, họ tên, email, phòng ban, nhóm quyền)
  app.get('/api/v1/rbac/users', {
    preHandler: [authMiddleware, requireGrant('user', 'access')],
  }, async (request, reply) => {
    const user = (request as any).user;
    const query = request.query as { departmentId?: string; permissionGroupId?: string; q?: string };

    const where: any = { orgId: user.orgId };
    if (query.permissionGroupId) where.permissionGroupId = query.permissionGroupId;
    if (query.q) {
      where.OR = [
        { fullName: { contains: query.q, mode: 'insensitive' } },
        { email: { contains: query.q, mode: 'insensitive' } },
      ];
    }

    if (isOrganizationMcp(request)) {
      const scope = request.mcpProvenance?.source === 'pat' ? await getOwnerScope({
        orgId: user.orgId, userId: user.id, legacyRole: user.role,
      }) : null;
      if (scope && !scope.canViewAll) {
        where.id = { in: scope.visibleUserIds };
        if (query.q) where.OR = [{ fullName: { contains: query.q, mode: 'insensitive' } }];
      }
      const { departmentId, active, limit, offset } = request.query as {
        departmentId?: string; active?: string; limit?: string; offset?: string;
      };
      if (departmentId) where.departmentMember = { departmentId };
      if (active === 'true' || active === 'false') where.isActive = active === 'true';
      const take = Math.min(Math.max(Number.parseInt(limit ?? '', 10) || 50, 1), 200);
      const skip = Math.max(Number.parseInt(offset ?? '', 10) || 0, 0);
      const [rows, total] = await Promise.all([
        prisma.user.findMany({
          where, orderBy: [{ fullName: 'asc' }, { id: 'asc' }], take, skip,
          select: {
            id: true, email: true, phone: true, fullName: true, avatarUrl: true, role: true, isActive: true,
            permissionGroupId: true, permissionGroup: { select: { id: true, name: true } },
            departmentMember: { select: { departmentId: true, deptRole: true } },
          },
        }),
        prisma.user.count({ where }),
      ]);
      const users = rows.map((row) => ({
        id: row.id, fullName: row.fullName, avatarUrl: row.avatarUrl,
        email: !scope || scope.canViewAll || row.id === user.id ? row.email : null,
        phone: !scope || scope.canViewAll || row.id === user.id ? row.phone : null,
        role: row.role, isActive: row.isActive, permissionGroupId: row.permissionGroupId,
        permissionGroup: row.permissionGroup, departmentMember: row.departmentMember,
      }));
      return { users, total, limit: take, offset: skip };
    }

    const users = await prisma.user.findMany({
      where,
      select: {
        id: true,
        email: true,
        // UI refactor 2026-05-27 — phone hiển thị trong cột chính, email ẩn theo toggle
        phone: true,
        // Avatar Zalo lưu lúc create (findUser response). Hiển thị name column.
        avatarUrl: true,
        // Phase status 4-state 2026-05-27 — FE compute 4 trạng thái từ 3 trường này + isActive
        passwordChangedAt: true,
        lastLoginAt: true,
        fullName: true,
        role: true, // legacy
        permissionGroupId: true,
        permissionGroup: { select: { id: true, name: true, isSystem: true } },
        departmentMember: {
          select: {
            departmentId: true,
            deptRole: true,
            department: { select: { id: true, name: true, path: true } },
          },
        },
        // Phase Privacy v2 2026-05-23 — cột "🏠 Liên lạc nội bộ" trong UsersRbacView
        // UI refactor 2026-05-27: add internalContactMethod + internalContactPhone để render
        // "Zalo ngoài" tag khi sale dùng SĐT cá nhân (không phải nick CRM).
        maxPrivacyNicks: true,
        internalContactMethod: true,
        internalContactPhone: true,
        internalContactZaloAccountId: true,
        internalContactNick: {
          select: { id: true, displayName: true, avatarUrl: true, phone: true, zaloUid: true, status: true },
        },
        // UI 2026-05-27 — handshake status từ SystemNotifyRecipient (1 row per (user × sender nick)).
        // Cột "Liên lạc nội bộ" render 7 trạng thái dựa vào field này:
        //   ready / pending_friend_request / pending_user_confirm / invalid / missing_internal_contact
        // Workflow "Tạo nhân viên qua Zalo" cũng tạo recipient ready ngay → FE biết handshake thành công
        // dù User.internalContactMethod chưa được sync ngược.
        systemNotifyRecipients: {
          select: { status: true, error: true, friendRequestSentAt: true },
          orderBy: { updatedAt: 'desc' },
          take: 1,
        },
        isActive: true,
      },
      orderBy: { fullName: 'asc' },
    });

    // Filter by dept (post-query vì departmentMember nested)
    const filtered = query.departmentId
      ? users.filter((u) => u.departmentMember?.departmentId === query.departmentId)
      : users;

    // Phase Onboarding v1 2026-05-24 — admin theo dõi % setup của từng sale
    const { getOnboardingSummariesForOrg } = await import('../auth/onboarding-service.js');
    const summaries = await getOnboardingSummariesForOrg(user.orgId);
    const withOnboarding = filtered.map((u) => {
      // Flatten recipient (1 latest row) thành 2 field phẳng cho FE dễ render
      const recipient = u.systemNotifyRecipients?.[0] ?? null;
      const { systemNotifyRecipients: _drop, ...rest } = u as any;
      return {
        ...rest,
        recipientStatus: recipient?.status ?? null,
        recipientError: recipient?.error ?? null,
        onboarding: summaries[u.id] ?? null,
      };
    });

    return reply.send({ users: withOnboarding });
  });

  app.patch('/api/v1/rbac/users/:id/permission-group', { preHandler: authMiddleware }, async (request) => {
    const { id } = request.params as { id: string };
    const groupId = (request.body as { permissionGroupId?: unknown } | null)?.permissionGroupId;
    if (groupId !== null && (typeof groupId !== 'string' || !groupId.trim())) {
      throw new AdministrationError(400, 'Cần truyền permissionGroupId hoặc null để gỡ nhóm', 'PERMISSION_GROUP_REQUIRED');
    }

    await withAdministration(request.user!, [id], async (tx, actor, [target]) => {
      requireOrganizationAdmin(actor);
      if (isOrganizationMcp(request) && !mayManageEmployee(actor, target)) {
        throw new AdministrationError(403, 'Không có quyền quản trị nhân viên này', 'PERMISSION_DELEGATION_DENIED');
      }
      requireManagedEmployee(actor, target);
      await requireAssignablePermissionGroup(tx, actor.orgId, groupId);
      await setEmployeePermissionGroup(tx, actor, target, groupId);
    });
    return { ok: true };
  });

  app.post('/api/v1/admin/rbac/seed-default-groups', { preHandler: authMiddleware }, async (request) => {
    const result = await withAdministration(request.user!, [], async (tx, actor) => {
      requireOrganizationAdmin(actor);
      return seedDefaultPermissionGroups(tx, actor);
    });
    return { ok: true, ...result };
  });

  app.post('/api/v1/admin/rbac/migrate-legacy-users', { preHandler: authMiddleware }, async (request) => {
    const dryRun = (request.body as { dryRun?: unknown } | null)?.dryRun ?? true;
    if (typeof dryRun !== 'boolean') throw new AdministrationError(400, 'dryRun phải là boolean');
    const result = await withAdministration(request.user!, [], async (tx, actor) => {
      requireOrganizationAdmin(actor);
      return migrateLegacyUsersToPermissionGroups(tx, actor, dryRun);
    });
    return { ok: true, ...result };
  });
}
