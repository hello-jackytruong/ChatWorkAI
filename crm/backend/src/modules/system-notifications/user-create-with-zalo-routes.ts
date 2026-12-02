/**
 * user-create-with-zalo-routes.ts — Phase user-create-with-zalo 2026-05-27
 *
 * 3 endpoint cho flow Admin tạo user gộp Zalo handshake:
 *   POST /api/v1/users/check-zalo-by-phone
 *   POST /api/v1/users/create-with-zalo
 *   POST /api/v1/users/:userId/resend-credentials
 *
 * Tất cả routes gate qua requireGrant theo nhóm quyền (resource 'user').
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { isOrganizationMcp } from '../mcp-auth/organization-actions.js';
import { AdministrationError, isOrganizationAdmin } from '../rbac/administration-policy.js';
import {
  UserCreateWithZaloError,
  checkZaloByPhone,
  createUserAndSendLogin,
  resendLoginMessage,
} from './user-create-with-zalo-service.js';

export async function userCreateWithZaloRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  app.post(
    '/api/v1/users/check-zalo-by-phone',
    { preHandler: requireGrant('user', 'access') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const currentUser = request.user!;
      const body = (request.body ?? {}) as { phone?: string };
      if (!body.phone) {
        return reply.status(400).send({ error: 'phone bắt buộc' });
      }
      const result = await checkZaloByPhone({
        orgId: currentUser.orgId,
        currentUserId: currentUser.id,
        phone: body.phone,
      });
      if (result.error) {
        return reply.status(400).send(result);
      }
      return result;
    },
  );

  app.post(
    '/api/v1/users/create-with-zalo',
    { preHandler: requireGrant('user', 'create') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (isOrganizationMcp(request)) return reply.code(403).send({ code: 'USE_WEB_FOR_PASSWORD' });
      const currentUser = request.user!;
      const body = (request.body ?? {}) as {
        fullName?: string;
        phone?: string;
        email?: string | null;
        departmentId?: string | null;
        permissionGroupId?: string | null;
        role?: string;
        confirmedUid?: string;
      };

      if (typeof body.fullName !== 'string' || !body.fullName.trim() ||
        typeof body.phone !== 'string' || !body.phone.trim() ||
        typeof body.confirmedUid !== 'string' || !body.confirmedUid.trim() ||
        (body.email != null && typeof body.email !== 'string')) {
        return reply.status(400).send({
          error: 'Thiếu field: fullName, phone, confirmedUid đều bắt buộc',
        });
      }
      try {
        const result = await createUserAndSendLogin(currentUser, {
          orgId: currentUser.orgId,
          currentUserId: currentUser.id,
          fullName: body.fullName,
          phone: body.phone,
          email: body.email ?? null,
          departmentId: body.departmentId ?? null,
          permissionGroupId: body.permissionGroupId ?? null,
          role: body.role ?? 'member',
          confirmedUid: body.confirmedUid,
        });
        return result;
      } catch (err) {
        if (err instanceof UserCreateWithZaloError) {
          return reply.status(err.statusCode).send({ error: err.message, code: err.errorCode });
        }
        if (err instanceof AdministrationError) {
          return reply.status(err.statusCode).send({ error: err.message, code: err.code });
        }
        throw err;
      }
    },
  );

  app.post(
    '/api/v1/users/:userId/resend-credentials',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (isOrganizationMcp(request)) return reply.code(403).send({ code: 'USE_WEB_FOR_PASSWORD' });
      const currentUser = request.user!;
      if (!isOrganizationAdmin(currentUser.role)) {
        return reply.status(403).send({ error: 'Chỉ chủ tổ chức hoặc quản trị viên được cấp lại mật khẩu' });
      }
      const { userId } = request.params as { userId: string };

      try {
        const result = await resendLoginMessage(currentUser, userId);
        return result;
      } catch (err) {
        if (err instanceof UserCreateWithZaloError) {
          return reply.status(err.statusCode).send({ error: err.message, code: err.errorCode });
        }
        if (err instanceof AdministrationError) {
          return reply.status(err.statusCode).send({ error: err.message, code: err.code });
        }
        throw err;
      }
    },
  );
}
