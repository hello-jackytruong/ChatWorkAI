/**
 * User management routes — CRUD for users within an org.
 * All routes require authentication via authMiddleware.
 * Role-based access: owner > admin > member.
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware, requireActiveUser } from './auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { getOwnerScope } from '../rbac/owner-scope.js';
import { isOrganizationMcp, runOrganizationAction } from '../mcp-auth/organization-actions.js';
import { mayManageEmployee } from '../rbac/permission-delegation.js';
import {
  AdministrationError,
  type AdministrationTx,
  isOrganizationAdmin,
  requireAssignablePermissionGroup,
  requireCurrentGrant,
  requireManagedEmployee,
  requireOrganizationAdmin,
  setEmployeePermissionGroup,
  withAdministration,
  writeAdministrationAudit,
} from '../rbac/administration-policy.js';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { logger } from '../../shared/utils/logger.js';
import { normalizePhone } from '../../shared/utils/phone.js';
import { sendSystemNotificationToUser } from '../system-notifications/system-notify-service.js';

async function ownsActiveRecords(tx: AdministrationTx, orgId: string, userId: string) {
  const [contact, nick, appointment] = await Promise.all([
    tx.contact.findFirst({ where: { orgId, assignedUserId: userId }, select: { id: true } }),
    tx.zaloAccount.findFirst({ where: { orgId, ownerUserId: userId, archivedAt: null }, select: { id: true } }),
    tx.appointment.findFirst({ where: { orgId, assignedUserId: userId, status: 'scheduled' }, select: { id: true } }),
  ]);
  return Boolean(contact || nick || appointment);
}

async function validateTeam(
  tx: AdministrationTx,
  orgId: string,
  teamId: unknown,
) {
  if (typeof teamId !== 'string' || !await tx.team.findFirst({ where: { id: teamId, orgId }, select: { id: true } })) {
    throw new AdministrationError(400, 'Nhóm nhân viên không tồn tại');
  }
}

export async function userRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);
  // C1 2026-06-08 — re-check isActive DB (đóng cửa sổ 15' cho quản lý user nhạy cảm).
  app.addHook('preHandler', requireActiveUser);

  // GET /api/v1/users — list all users in org
  // Phase Marketing+Analytics Scope 2026-05-27: sale member chỉ thấy fullName + role
  // (ẩn email + phone của sale khác — PII không cần lộ trong org chart cấp sale).
  // Leader/Admin/Owner thấy đầy đủ.
  app.get('/api/v1/users', async (request: FastifyRequest) => {
    const user = request.user!;
    const isPrivileged = user.role === 'owner' || user.role === 'admin';
    const users = await prisma.user.findMany({
      where: { orgId: user.orgId },
      select: {
        id: true,
        email: true,
        phone: true,
        fullName: true,
        role: true,
        isActive: true,
        teamId: true,
        createdAt: true,
        team: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (isPrivileged) return { users };
    // Member: ẩn email + phone của user khác (chỉ thấy của chính mình)
    const masked = users.map((u) => ({
      ...u,
      email: u.id === user.id ? u.email : null,
      phone: u.id === user.id ? u.phone : null,
    }));
    return { users: masked };
  });

  app.get('/api/v1/users/creation-handoff', { preHandler: [requireGrant('user', 'access'), requireGrant('user', 'create')] }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { status: 'requires_web', settingsPath: '/settings/rbac/users?create=password' };
  });

  // HR can provision an ordinary employee. Role and team placement are separately protected.
  app.post('/api/v1/users', { preHandler: requireGrant('user', 'create') }, async (request, reply) => {
    if (isOrganizationMcp(request)) return reply.code(403).send({ code: 'USE_WEB_FOR_PASSWORD' });
    const body = (request.body ?? {}) as {
      email?: string; phone?: string; fullName?: string; password?: string; role?: string; teamId?: string | null;
    };
    const { role = 'member', teamId } = body;
    if (!isOrganizationAdmin(request.user!.role) && (role !== 'member' || teamId != null)) {
      throw new AdministrationError(403, 'Cần quyền quản trị để đặt vai trò hoặc nhóm nhân viên');
    }
    if (role !== 'member' && role !== 'admin') throw new AdministrationError(400, 'Vai trò nhân viên không hợp lệ');
    if (typeof body.fullName !== 'string' || body.fullName.trim().length < 2 || body.fullName.trim().length > 80 ||
        typeof body.password !== 'string' || body.password.length < 8 || Buffer.byteLength(body.password) > 72) {
      throw new AdministrationError(400, 'Họ tên hoặc mật khẩu không hợp lệ');
    }
    if (body.email != null && typeof body.email !== 'string') throw new AdministrationError(400, 'Email không hợp lệ');
    const email = body.email?.toLowerCase().trim() || null;
    const phone = body.phone ? normalizePhone(String(body.phone)) : null;
    if (body.phone && !phone) throw new AdministrationError(400, 'Số điện thoại không hợp lệ');
    if (!email && !phone) throw new AdministrationError(400, 'Cần ít nhất 1 trong: Email hoặc Số điện thoại');
    const fullName = body.fullName.trim();
    const passwordHash = await bcrypt.hash(body.password, 10);

    return withAdministration(request.user!, [], async (tx, actor) => {
      await requireCurrentGrant(tx, actor, 'user', 'create');
      if (role === 'admin' && actor.role !== 'owner') throw new AdministrationError(403, 'Chỉ owner có thể tạo admin');
      if (teamId != null) {
        requireOrganizationAdmin(actor);
        await validateTeam(tx, actor.orgId, teamId);
      }
      if (email && await tx.user.findUnique({ where: { email }, select: { id: true } })) {
        throw new AdministrationError(400, 'Email đã tồn tại');
      }
      if (phone && await tx.user.findUnique({ where: { phone }, select: { id: true } })) {
        throw new AdministrationError(400, 'Số điện thoại đã tồn tại');
      }
      const user = await tx.user.create({
        data: { id: randomUUID(), orgId: actor.orgId, email, phone, fullName, passwordHash, role, teamId: teamId ?? null },
        select: { id: true, email: true, phone: true, fullName: true, role: true, isActive: true, createdAt: true },
      });
      await writeAdministrationAudit(tx, actor, 'user.create', 'user', user.id, {
        before: null, after: { role, isActive: user.isActive, teamId: teamId ?? null },
      });
      return user;
    });
  });

  // Name is a profile field. Email and phone are login identifiers.
  app.put('/api/v1/users/:id', async (request) => {
    const mcp = isOrganizationMcp(request);
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const { fullName, email, phone, role, teamId, isActive } = body;
    const allowed = ['fullName', 'email', 'phone', 'role', 'teamId', 'isActive'];
    if (!Object.keys(body).length) throw new AdministrationError(400, 'Không có thay đổi hợp lệ');
    if (Object.keys(body).some((field) => !allowed.includes(field))) {
      throw new AdministrationError(400, 'Trường hồ sơ không hợp lệ');
    }

    return withAdministration(request.user!, [id], async (tx, actor, [target]) => {
      const self = actor.id === target.id;
      if (mcp && !isOrganizationAdmin(actor.role)) {
        throw new AdministrationError(403, 'Không có quyền sửa nhân viên', 'USER_EDIT_DENIED');
      }
      if (!self) {
        await requireCurrentGrant(tx, actor, 'user', 'edit');
        requireManagedEmployee(actor, target);
      }
      const changesIdentityOrTeam = email !== undefined || phone !== undefined || teamId !== undefined;
      if (changesIdentityOrTeam) requireOrganizationAdmin(actor);
      if ((role !== undefined || isActive !== undefined) && (actor.role !== 'owner' || self || target.role === 'owner')) {
        throw new AdministrationError(403, 'Chỉ chủ tổ chức được thay đổi vai trò hoặc trạng thái của nhân viên khác');
      }

      if (isActive === false && target.isActive && await ownsActiveRecords(tx, actor.orgId, id)) {
        throw new AdministrationError(409, 'Bàn giao khách hàng, nick hoặc lịch hẹn trước khi vô hiệu hóa', 'USER_HANDOFF_REQUIRED');
      }

      const data: Prisma.UserUncheckedUpdateInput = {};
      if (fullName !== undefined) {
        if (typeof fullName !== 'string' || fullName.trim().length < 2 || fullName.trim().length > 80) {
          throw new AdministrationError(400, 'Họ tên phải từ 2 đến 80 ký tự', 'INVALID_USER_NAME');
        }
        data.fullName = fullName.trim();
      }
      if (email !== undefined) {
        if (email !== null && typeof email !== 'string') throw new AdministrationError(400, 'Email không hợp lệ');
        const normalizedEmail = email?.toLowerCase().trim() || null;
        if (normalizedEmail) {
          const duplicate = await tx.user.findUnique({ where: { email: normalizedEmail }, select: { id: true } });
          if (duplicate && duplicate.id !== id) throw new AdministrationError(409, 'Email đã tồn tại');
        }
        data.email = normalizedEmail;
      }
      if (phone !== undefined) {
        if (phone !== null && typeof phone !== 'string') throw new AdministrationError(400, 'Số điện thoại không hợp lệ');
        const normalizedPhone = phone?.trim() ? normalizePhone(phone) : null;
        if (phone?.trim() && !normalizedPhone) throw new AdministrationError(400, 'Số điện thoại không hợp lệ');
        if (normalizedPhone) {
          const duplicate = await tx.user.findUnique({ where: { phone: normalizedPhone }, select: { id: true } });
          if (duplicate && duplicate.id !== id) throw new AdministrationError(409, 'Số điện thoại đã được dùng', 'PHONE_TAKEN');
        }
        data.phone = normalizedPhone;
      }
      if (teamId !== undefined) {
        if (teamId !== null) await validateTeam(tx, actor.orgId, teamId);
        data.teamId = teamId as string | null;
      }
      if (role !== undefined) {
        if (role !== 'admin' && role !== 'member') throw new AdministrationError(400, 'Vai trò nhân viên không hợp lệ');
        data.role = role;
      }
      if (isActive !== undefined) {
        if (typeof isActive !== 'boolean') throw new AdministrationError(400, 'Trạng thái nhân viên không hợp lệ');
        data.isActive = isActive;
      }
      if ((role !== undefined && role !== target.role) || (isActive !== undefined && isActive !== target.isActive)) {
        data.jwtTokenVersion = { increment: 1 };
      }
      const updated = await tx.user.update({
        where: { id, orgId: actor.orgId },
        data,
        select: { id: true, email: true, phone: true, fullName: true, role: true, isActive: true, teamId: true },
      });
      await writeAdministrationAudit(tx, actor, role === undefined ? 'user.update' : 'user.role_change', 'user', id, {
        fields: Object.keys(body),
        before: { role: target.role, isActive: target.isActive },
        after: { role: updated.role, isActive: updated.isActive },
      });
      return updated;
    });
  });

  // PUT /api/v1/users/:id/password — reset password (owner/admin only).
  // Phase Onboarding v1 2026-05-24 — set passwordChangedAt=null + bump jwtTokenVersion
  // để sale bị reset password phải:
  //   1. Login lại với pw mới (JWT cũ bị revoke)
  //   2. Force đổi password sang pw riêng (admin biết pw vừa reset = security risk)
  app.put('/api/v1/users/:id/password', async (request: FastifyRequest, reply: FastifyReply) => {
    if (isOrganizationMcp(request)) return reply.code(403).send({ code: 'USE_WEB_FOR_PASSWORD' });
    const currentUser = request.user!;
    if (!isOrganizationAdmin(currentUser.role)) {
      throw new AdministrationError(403, 'Chỉ chủ tổ chức hoặc quản trị viên được đặt lại mật khẩu');
    }
    const { id } = request.params as { id: string };
    const { password, sendZalo } = (request.body ?? {}) as { password?: string; sendZalo?: boolean };
    if (typeof password !== 'string' || password.length < 6) {
      return reply.status(400).send({ error: 'Mật khẩu tối thiểu 6 ký tự' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    await withAdministration(currentUser, [id], async (tx, actor, [target]) => {
      requireOrganizationAdmin(actor);
      requireManagedEmployee(actor, target);
      if (actor.id === target.id) throw new AdministrationError(403, 'Dùng chức năng đổi mật khẩu của tài khoản');
      await tx.user.update({
        where: { id, orgId: actor.orgId },
        data: { passwordHash, passwordChangedAt: null, jwtTokenVersion: { increment: 1 } },
      });
      await writeAdministrationAudit(tx, actor, 'user.reset_password', 'user', id, { requestedZalo: !!sendZalo });
    });

    // 2026-06-09 (anh chốt): gửi mật khẩu mới qua Zalo từ nick hệ thống → user.
    // sendSystemNotificationToUser LUÔN tạo bản ghi SystemNotification → tự có log
    // ở trang Thông báo hệ thống (channel='zalo' nếu gửi được, 'crm_panel' nếu chưa setup nick).
    let zaloSent = false;
    let zaloError: string | null = null;
    if (sendZalo) {
      try {
        const loginUrl = process.env.CRM_LOGIN_URL || process.env.APP_URL || 'http://localhost:3080';
        const title = '🔑 Mật khẩu đã được đặt lại';
        const content =
          `Quản trị viên vừa đặt lại mật khẩu tài khoản của bạn.\n` +
          `Mật khẩu mới: ${password}\n` +
          `Đăng nhập: ${loginUrl}\n` +
          `Vui lòng đổi lại mật khẩu sau khi đăng nhập.`;
        const result = await sendSystemNotificationToUser({
          orgId: currentUser.orgId,
          targetUserId: id,
          type: 'password_reset',
          title,
          content,
          priority: 'high',
        });
        zaloSent = (result as any)?.status === 'sent' || (result as any)?.channel === 'zalo';
        zaloError = (result as any)?.error ?? null;
      } catch (e) {
        zaloError = (e as Error)?.message ?? 'Gửi Zalo lỗi';
        logger.warn(`[reset-pw] gửi Zalo lỗi cho user ${id}: ${zaloError}`);
      }
    }
    return { success: true, zaloSent, zaloError };
  });

  // DELETE /api/v1/users/:id — deactivate user (owner only)
  app.delete('/api/v1/users/:id', async (request) => {
    const { id } = request.params as { id: string };
    await withAdministration(request.user!, [id], async (tx, actor, [target]) => {
      if (actor.role !== 'owner' || target.role === 'owner') {
        throw new AdministrationError(403, 'Chỉ chủ tổ chức được vô hiệu hóa nhân viên');
      }
      if (!target.isActive) return;
      if (await ownsActiveRecords(tx, actor.orgId, id)) {
        throw new AdministrationError(409, 'Bàn giao khách hàng, nick hoặc lịch hẹn trước khi vô hiệu hóa', 'USER_HANDOFF_REQUIRED');
      }
      await tx.user.update({
        where: { id, orgId: actor.orgId },
        data: { isActive: false, jwtTokenVersion: { increment: 1 } },
      });
      await writeAdministrationAudit(tx, actor, 'user.deactivate', 'user', id, {
        before: { isActive: true }, after: { isActive: false },
      });
    });
    return { success: true };
  });

  // POST /api/v1/users/:id/handoff — BÀN GIAO khi sale nghỉ/chuyển việc (owner/admin).
  // 2026-06-09 (anh chốt): chuyển KH + nick Zalo + lịch hẹn của 1 sale sang sale khác
  // trong 1 transaction → không mất khách khi vô hiệu sale. Có log audit (FN3).
  // Body: { toUserId, transfer?: { contacts?, nicks?, appointments? } } (mặc định chuyển hết).
  app.post('/api/v1/users/:id/handoff', async (request: FastifyRequest, reply: FastifyReply) => {
    const currentUser = request.user!;
    if (!isOrganizationAdmin(currentUser.role)) return reply.code(403).send({ code: 'USER_HANDOFF_DENIED' });
    const { id: fromUserId } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      toUserId?: string;
      transfer?: { contacts?: boolean; nicks?: boolean; appointments?: boolean };
    };
    const toUserId = body.toUserId;
    const t = body.transfer ?? { contacts: true, nicks: true, appointments: true };

    if (typeof toUserId !== 'string' || !toUserId.trim()) return reply.status(400).send({ error: 'Thiếu người nhận bàn giao' });
    if (toUserId === fromUserId) return reply.status(400).send({ error: 'Không thể bàn giao cho chính người đó' });

    return runOrganizationAction(request, reply, async () => {
      const result = await withAdministration(currentUser, [fromUserId, toUserId], async (tx, actor, [source, recipient]) => {
        requireOrganizationAdmin(actor);
        requireManagedEmployee(actor, source);
        if (!recipient.isActive) throw new AdministrationError(400, 'Người nhận đang bị vô hiệu, chọn người khác');
        const [fromU, toU] = await Promise.all([
          tx.user.findUniqueOrThrow({ where: { id: source.id }, select: { fullName: true } }),
          tx.user.findUniqueOrThrow({ where: { id: recipient.id }, select: { fullName: true } }),
        ]);
        let contacts = 0, nicks = 0, appointments = 0, accesses = 0;
        if (t.contacts) {
          contacts = (await tx.contact.updateMany({
            where: { orgId: currentUser.orgId, assignedUserId: fromUserId },
            data: { assignedUserId: toUserId },
          })).count;
          // ContactAccess: chuyển quyền xem KH (bỏ qua nếu người nhận đã có để tránh đụng unique).
          const existing = await tx.contactAccess.findMany({
            where: { orgId: currentUser.orgId, userId: toUserId },
            select: { contactId: true },
          });
          const have = new Set(existing.map((e) => e.contactId));
          const fromAccess = await tx.contactAccess.findMany({
            where: { orgId: currentUser.orgId, userId: fromUserId },
            select: { id: true, contactId: true },
          });
          const movable = fromAccess.filter((a) => !have.has(a.contactId)).map((a) => a.id);
          if (movable.length > 0) {
            accesses = (await tx.contactAccess.updateMany({
              where: { id: { in: movable } },
              data: { userId: toUserId },
            })).count;
          }
        }
        if (t.nicks) {
          nicks = (await tx.zaloAccount.updateMany({
            where: { orgId: currentUser.orgId, ownerUserId: fromUserId },
            data: { ownerUserId: toUserId },
          })).count;
        }
        if (t.appointments) {
          appointments = (await tx.appointment.updateMany({
            where: { orgId: currentUser.orgId, assignedUserId: fromUserId },
            data: { assignedUserId: toUserId },
          })).count;
        }
        const totals = { contacts, nicks, appointments, accesses };
        await writeAdministrationAudit(tx, actor, 'user.handoff', 'user', fromUserId, { toUserId, ...totals });
        return { from: fromU.fullName, to: toU.fullName, ...totals };
      });
      return { success: true, ...result };
    });
  });

  app.post('/api/v1/users/bulk-assign', async (request) => {
    const { userIds, departmentId, permissionGroupId } = (request.body ?? {}) as {
      userIds?: unknown; departmentId?: unknown; permissionGroupId?: unknown;
    };
    if (!Array.isArray(userIds) || !userIds.length || userIds.some((id) => typeof id !== 'string' || !id.trim())) {
      throw new AdministrationError(400, 'Cần danh sách mã nhân viên hợp lệ');
    }
    for (const value of [departmentId, permissionGroupId]) {
      if (value !== undefined && value !== null && (typeof value !== 'string' || !value.trim())) {
        throw new AdministrationError(400, 'Mã phòng ban hoặc nhóm quyền không hợp lệ');
      }
    }
    if (departmentId === undefined && permissionGroupId === undefined) {
      throw new AdministrationError(400, 'Chưa chọn phòng ban hoặc nhóm quyền để gán');
    }
    const ids = [...new Set(userIds as string[])];
    const dept = departmentId as string | null | undefined;
    const group = permissionGroupId as string | null | undefined;

    return withAdministration(request.user!, ids, async (tx, actor, targets) => {
      requireOrganizationAdmin(actor);
      for (const target of targets) {
        if (!mayManageEmployee(actor, target) || target.id === actor.id) {
          throw new AdministrationError(403, 'Không có quyền quản trị nhân viên này', 'PERMISSION_DELEGATION_DENIED');
        }
        requireManagedEmployee(actor, target);
      }
      if (group !== undefined) await requireAssignablePermissionGroup(tx, actor.orgId, group);
      if (dept && !await tx.department.findFirst({
        where: { id: dept, orgId: actor.orgId, archivedAt: null }, select: { id: true },
      })) throw new AdministrationError(400, 'Phòng ban không tồn tại');

      let depCount = 0;
      let grpCount = 0;
      for (const target of targets) {
        if (dept !== undefined) {
          const before = await tx.departmentMember.findUnique({
            where: { userId: target.id }, select: { departmentId: true, deptRole: true },
          });
          const after = dept === null ? null : { departmentId: dept, deptRole: 'member' };
          if (dept === null) await tx.departmentMember.deleteMany({ where: { userId: target.id } });
          else await tx.departmentMember.upsert({
            where: { userId: target.id },
            update: after!,
            create: { userId: target.id, ...after! },
          });
          await writeAdministrationAudit(tx, actor, 'user.assign_department', 'user', target.id, { before, after });
          depCount++;
        }
        if (group !== undefined && await setEmployeePermissionGroup(tx, actor, target, group)) grpCount++;
      }
      return { success: true, affected: targets.length, depCount, grpCount };
    });
  });

  // Audit access shows in-scope actors. Viewing all actors needs audit_log.view_all.
  app.get('/api/v1/audit-logs', { preHandler: requireGrant('audit_log', 'access') }, async (request: FastifyRequest, reply: FastifyReply) => {
    const currentUser = request.user!;
    const mcp = isOrganizationMcp(request);
    const q = request.query as { action?: string; actorId?: string; from?: string; to?: string; limit?: string; offset?: string };
    const limit = Math.min(Math.max(Number.parseInt(q.limit ?? '', 10) || 50, 1), 200);
    const offset = Math.max(Number.parseInt(q.offset ?? '', 10) || 0, 0);
    const scope = await getOwnerScope({
      userId: currentUser.id,
      orgId: currentUser.orgId,
      legacyRole: currentUser.role,
      resource: 'audit_log',
    });
    const actorIds = scope.canViewAll
      ? (q.actorId ? [q.actorId] : undefined)
      : scope.visibleUserIds.filter((id) => !q.actorId || id === q.actorId);
    const where: Prisma.ActivityLogWhereInput = {
      orgId: currentUser.orgId,
      category: 'admin',
      ...(q.action && { action: q.action }),
      ...(actorIds && { userId: { in: actorIds } }),
    };

    if (q.from || q.to) {
      const from = q.from ? new Date(q.from) : undefined;
      const to = q.to ? new Date(q.to) : undefined;
      if ((from && Number.isNaN(+from)) || (to && Number.isNaN(+to)) || (from && to && from > to)) {
        return reply.code(400).send({ code: 'INVALID_AUDIT_DATE_RANGE' });
      }
      where.createdAt = { gte: from, lte: to };
    }

    const [rows, total] = await Promise.all([
      prisma.activityLog.findMany({
        where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit, skip: offset,
        select: {
          id: true, action: true, entityId: true, entityType: true, details: true, createdAt: true,
          user: { select: { id: true, fullName: true } },
        },
      }),
      prisma.activityLog.count({ where }),
    ]);
    const idsByType = new Map<string, string[]>();
    for (const row of rows) {
      if (!row.entityId || (mcp && row.entityType !== 'user')) continue;
      const type = row.entityType ?? 'user';
      idsByType.set(type, [...(idsByType.get(type) ?? []), row.entityId]);
    }
    const orgId = currentUser.orgId;
    const [users, groups, departments] = await Promise.all([
      prisma.user.findMany({ where: { orgId, id: { in: idsByType.get('user') ?? [] } }, select: { id: true, fullName: true } }),
      prisma.permissionGroup.findMany({
        where: { orgId, id: { in: idsByType.get('permission_group') ?? [] } }, select: { id: true, name: true },
      }),
      prisma.department.findMany({
        where: { orgId, id: { in: idsByType.get('department') ?? [] } }, select: { id: true, name: true },
      }),
    ]);
    const targetNames = new Map<string, string>([
      ...users.map((user) => [`user:${user.id}`, user.fullName] as const),
      ...groups.map((group) => [`permission_group:${group.id}`, group.name] as const),
      ...departments.map((dept) => [`department:${dept.id}`, dept.name] as const),
    ]);
    return {
      logs: rows.map((r) => ({
        id: r.id, action: r.action, createdAt: r.createdAt,
        actor: r.user ? { id: r.user.id, name: r.user.fullName } : null,
        target: r.entityId ? {
          id: r.entityId,
          type: r.entityType,
          name: targetNames.get(`${r.entityType ?? 'user'}:${r.entityId}`) ?? (r.entityType === 'user' ? '(đã xóa)' : null),
        } : null,
        ...(mcp ? {} : { details: r.details }),
      })),
      total, limit, offset,
    };
  });

  // Phase Privacy v2 2026-05-23 — admin sửa maxPrivacyNicks per user.
  // PATCH /api/v1/users/:id/max-privacy-nicks { maxPrivacyNicks: 1-10 }
  // Permission: org admin/owner only.
  app.patch('/api/v1/users/:id/max-privacy-nicks', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string };
    const { maxPrivacyNicks: max } = (request.body ?? {}) as { maxPrivacyNicks?: number };
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > 10) {
      return reply.status(400).send({ error: 'maxPrivacyNicks phải là số nguyên 1-10' });
    }

    await withAdministration(request.user!, [id], async (tx, actor, [target]) => {
      requireOrganizationAdmin(actor);
      requireManagedEmployee(actor, target);
      await tx.user.update({ where: { id, orgId: actor.orgId }, data: { maxPrivacyNicks: max } });
    });
    return { ok: true, userId: id, maxPrivacyNicks: max };
  });

  // Phase Internal Contact 2-method 2026-05-23 — refactor /me/internal-contact thành multi-method.
  // 2 cách thiết lập: 'crm_nick' (sale chọn nick OWN) | 'personal_phone' (sale nhập SĐT cá nhân).
  // Sau khi setup: handshake friend request 2 chiều + verify code 4 số. Spec đầy đủ:
  // docs/DESIGN-INTERNAL-CONTACT-2METHOD.md
  //
  // GET    /me/internal-contact                      → load current state
  // PATCH  /me/internal-contact                      → initiate handshake (body { method, zaloAccountId? | phone? })
  // POST   /me/internal-contact/check-handshake      → polling check accepted (cách 2)
  // POST   /me/internal-contact/confirm              → sale gõ verify code
  // POST   /me/internal-contact/resend-friend-request
  // POST   /me/internal-contact/resend-verify-code
  // DELETE /me/internal-contact                      → reset setup

  app.get('/api/v1/me/internal-contact', async (request: FastifyRequest) => {
    const currentUser = request.user!;
    const me = await prisma.user.findUnique({
      where: { id: currentUser.id },
      select: {
        internalContactMethod: true,
        internalContactZaloAccountId: true,
        internalContactPhone: true,
        internalContactSetupAt: true,
        internalContactConfirmedAt: true,
        maxPrivacyNicks: true,
        internalContactNick: {
          select: { id: true, displayName: true, avatarUrl: true, zaloUid: true, phone: true, status: true },
        },
      },
    });

    // List nick OWN cho sale chọn ở Cách 1
    const ownedNicks = await prisma.zaloAccount.findMany({
      where: { ownerUserId: currentUser.id, orgId: currentUser.orgId },
      select: {
        id: true, displayName: true, avatarUrl: true, zaloUid: true, phone: true, status: true,
        _count: { select: { friends: true } },
      },
      orderBy: [{ status: 'asc' }, { displayName: 'asc' }],
    });

    // Load recipient (nếu có) để FE biết status handshake
    const org = await prisma.organization.findUnique({
      where: { id: currentUser.orgId },
      select: { systemNotifyZaloAccountId: true, systemNotifyNick: { select: { id: true, displayName: true, status: true, phone: true } } },
    });
    let recipient = null;
    if (org?.systemNotifyZaloAccountId) {
      recipient = await prisma.systemNotifyRecipient.findUnique({
        where: {
          targetUserId_senderZaloAccountId: {
            targetUserId: currentUser.id,
            senderZaloAccountId: org.systemNotifyZaloAccountId,
          },
        },
        select: {
          id: true, status: true, error: true, threadIdInSenderView: true,
          verifyCodeExpiresAt: true, verifyAttempts: true, friendRequestSentAt: true, lastVerifiedAt: true,
        },
      });
    }

    return {
      method: me?.internalContactMethod ?? null,
      internalContactZaloAccountId: me?.internalContactZaloAccountId ?? null,
      internalContactPhone: me?.internalContactPhone ?? null,
      internalContactNick: me?.internalContactNick ?? null,
      setupAt: me?.internalContactSetupAt ?? null,
      confirmedAt: me?.internalContactConfirmedAt ?? null,
      maxPrivacyNicks: me?.maxPrivacyNicks ?? 2,
      ownedNicks: ownedNicks.map((n) => ({
        id: n.id, displayName: n.displayName, avatarUrl: n.avatarUrl, zaloUid: n.zaloUid,
        phone: n.phone, status: n.status, friendCount: n._count.friends,
      })),
      systemSender: org?.systemNotifyNick ?? null,
      recipient,
    };
  });

  // ════════════════════════════════════════════════════════════════════════
  // XÓA 2026-06-10 (CEO-review): cơ chế setup nick nội bộ THỦ CÔNG (PATCH/confirm/
  // resend/DELETE + check-handshake) đã gây bug gửi nhầm UID ("Song Hào"/"Văn Vỹ").
  // User KHÔNG tự setup nick nhận nữa. Nick nhận chỉ đến từ luồng TẠO USER bằng SĐT
  // (UID đúng góc nhìn nick gửi) + Check Live / recheck-all ở trang Thông báo hệ thống.
  // GET /me/internal-contact ở trên GIỮ LẠI (read-only, cho badge onboarding).
  // ════════════════════════════════════════════════════════════════════════

  // ════════════════════════════════════════════════════════════════════════
  // Phase Onboarding v1 2026-05-24 — 4-step first-run setup endpoints
  // GET    /me/onboarding             → 4 step status + percent
  // POST   /me/change-password        → force change pw + revoke JWT
  // POST   /me/onboarding/skip-step   → skip PIN step
  // POST   /me/onboarding/dismiss     → ẩn checklist (collapse mini)
  // POST   /me/onboarding/reopen      → mở lại checklist
  // ════════════════════════════════════════════════════════════════════════

  app.get('/api/v1/me/onboarding', async (request: FastifyRequest, reply: FastifyReply) => {
    const currentUser = request.user!;
    const { getOnboardingState, OnboardingError } = await import('./onboarding-service.js');
    try {
      return await getOnboardingState(currentUser.id, currentUser.orgId);
    } catch (err: any) {
      if (err instanceof OnboardingError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.errorCode });
      }
      return reply.status(500).send({ error: err?.message || 'Internal error' });
    }
  });

  app.post('/api/v1/me/change-password', async (request: FastifyRequest, reply: FastifyReply) => {
    const currentUser = request.user!;
    const body = (request.body ?? {}) as { currentPassword?: string; newPassword?: string };
    if (!body.currentPassword || !body.newPassword) {
      return reply.status(400).send({ error: 'currentPassword + newPassword là bắt buộc' });
    }
    const { changePassword, OnboardingError } = await import('./onboarding-service.js');
    try {
      return await changePassword({
        userId: currentUser.id,
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
      });
    } catch (err: any) {
      if (err instanceof OnboardingError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.errorCode });
      }
      return reply.status(500).send({ error: err?.message || 'Internal error' });
    }
  });

  // ════════════════════════════════════════════════════════════════════════
  // Module Cá nhân gom "Tài khoản của tôi" 2026-06-13 (CEO review duyệt).
  //   PATCH /me/profile  → sale tự sửa fullName (+ xoá avatar: avatarUrl=null)
  //   POST  /me/avatar   → upload ảnh đại diện (gộp registerAsset + update 1 nhịp)
  // An toàn: cả 2 lấy request.user.id (KHÔNG nhận userId body) → không leo thang quyền.
  //   KHÔNG cho đổi email/phone/role/isActive qua self-service (admin quản qua PUT /users/:id).
  //   avatarUrl qua PATCH chỉ nhận null (xoá) — đặt URL ảnh chỉ qua /me/avatar (server tự
  //   sinh URL) → client không nhét được URL bậy.
  // ════════════════════════════════════════════════════════════════════════
  app.patch('/api/v1/me/profile', async (request: FastifyRequest, reply: FastifyReply) => {
    const currentUser = request.user!;
    const body = (request.body ?? {}) as { fullName?: unknown; avatarUrl?: unknown };
    const data: { fullName?: string; avatarUrl?: null } = {};

    if (Object.prototype.hasOwnProperty.call(body, 'fullName')) {
      const name = typeof body.fullName === 'string' ? body.fullName.trim() : '';
      if (name.length < 2 || name.length > 80) {
        return reply.status(400).send({ error: 'Họ tên phải từ 2 đến 80 ký tự' });
      }
      data.fullName = name;
    }
    // avatarUrl: CHỈ chấp nhận null (nút "Xoá ảnh" → về chữ cái). Mọi URL khác bị bỏ qua —
    // đặt ảnh phải đi qua POST /me/avatar (server tự sinh URL).
    if (Object.prototype.hasOwnProperty.call(body, 'avatarUrl') && body.avatarUrl === null) {
      data.avatarUrl = null;
    }

    if (Object.keys(data).length === 0) {
      return reply.status(400).send({ error: 'Không có thay đổi hợp lệ (fullName hoặc avatarUrl:null)' });
    }

    try {
      const updated = await prisma.user.update({
        where: { id: currentUser.id },
        data,
        select: { id: true, fullName: true, avatarUrl: true },
      });
      return updated;
    } catch (err: any) {
      logger.error(`[me/profile] update fail user=${currentUser.id}: ${err?.message}`);
      return reply.status(500).send({ error: 'Không thể cập nhật hồ sơ' });
    }
  });

  app.post('/api/v1/me/avatar', async (request: FastifyRequest, reply: FastifyReply) => {
    const currentUser = request.user!;
    const ALLOWED = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    const MAX = 15 * 1024 * 1024; // khớp IMAGE_MAX của media module
    try {
      for await (const part of request.parts()) {
        if (part.type === 'file' && part.fieldname === 'avatar') {
          if (!ALLOWED.includes(part.mimetype)) {
            return reply.status(415).send({ error: `Chỉ nhận ảnh jpeg/png/webp/gif (nhận: ${part.mimetype})` });
          }
          const buf = await part.toBuffer();
          if (buf.length > MAX) {
            return reply.status(413).send({ error: 'Ảnh tối đa 15MB' });
          }
          // Gộp: registerAsset (nén webp + dedup + lưu MinIO) → lấy blob.publicUrl → update user.
          // visibility='private' + folder riêng để KHÔNG hiện tab Kho ảnh chung của org.
          const { registerAsset } = await import('../media/media-service.js');
          const res = await registerAsset({
            orgId: currentUser.orgId,
            buffer: buf,
            mimeType: part.mimetype,
            kind: 'image',
            name: `Avatar ${currentUser.email ?? currentUser.id}`,
            originalFilename: part.filename ?? undefined,
            ownerUserId: currentUser.id,
            createdById: currentUser.id,
            visibility: 'private',
            source: 'upload',
          });
          const avatarUrl = res.blob.publicUrl;
          await prisma.user.update({ where: { id: currentUser.id }, data: { avatarUrl } });
          return { avatarUrl };
        }
      }
      return reply.status(400).send({ error: 'Thiếu file ảnh (field "avatar")' });
    } catch (err: any) {
      logger.error(`[me/avatar] upload fail user=${currentUser.id}: ${err?.message}`);
      return reply.status(500).send({ error: 'Không thể tải ảnh lên' });
    }
  });

  app.post('/api/v1/me/onboarding/skip-step', async (request: FastifyRequest, reply: FastifyReply) => {
    const currentUser = request.user!;
    const body = (request.body ?? {}) as { step?: string };
    if (!body.step) return reply.status(400).send({ error: 'step là bắt buộc' });
    const { skipStep, OnboardingError } = await import('./onboarding-service.js');
    try {
      return await skipStep({ userId: currentUser.id, step: body.step as any });
    } catch (err: any) {
      if (err instanceof OnboardingError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.errorCode });
      }
      return reply.status(500).send({ error: err?.message || 'Internal error' });
    }
  });

  app.post('/api/v1/me/onboarding/dismiss', async (request: FastifyRequest) => {
    const currentUser = request.user!;
    const { dismissOnboarding } = await import('./onboarding-service.js');
    return dismissOnboarding(currentUser.id);
  });

  app.post('/api/v1/me/onboarding/reopen', async (request: FastifyRequest) => {
    const currentUser = request.user!;
    const { reopenOnboarding } = await import('./onboarding-service.js');
    return reopenOnboarding(currentUser.id);
  });
}
