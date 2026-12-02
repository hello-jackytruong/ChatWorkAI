/**
 * Auth middleware — verifies JWT on protected routes.
 * JWT user shape is defined in shared/types/fastify-jwt-user.d.ts.
 *
 * Phase Onboarding v1 2026-05-24 — check 'tv' claim vs user.jwtTokenVersion để revoke
 * JWT cũ sau khi đổi password / admin reset password. Token thiếu 'tv' (legacy) → bypass
 * check vì user.jwtTokenVersion = 0 default.
 */
import type { FastifyRequest, FastifyReply, HookHandlerDoneFunction } from 'fastify';
import { isMcpOAuthEnabled } from '../../config/features.js';
import { getRedis } from '../../shared/redis-client.js';
import { matchesSecret, restSecrets, verifyCredential } from '../mcp-auth/credential.js';
import { getMcpOperation } from '../mcp-auth/operation-policy.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { enterTenantContext, runSystemQuery } from '../../shared/tenant/tenant-context.js';

// Fastify's next hook must start in the frame that holds the verified tenant.
export function authMiddleware(request: FastifyRequest, reply: FastifyReply, done?: HookHandlerDoneFunction) {
  const verification = verifyRequest(request, reply);
  if (!done) return verification;
  void verification.then(() => {
    if (reply.sent) return;
    if (request.authCtx) enterTenantContext(request.authCtx);
    done();
  }, done);
}
async function verifyRequest(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const delegated = request.headers['x-zalocrm-mcp-credential'];
  const stdio = request.headers['x-zalocrm-mcp-client'] === 'stdio';
  const operation = { method: request.method, url: request.url };
  try {
    if (delegated !== undefined) {
      if (!isMcpOAuthEnabled() ||
        typeof delegated !== 'string' || request.headers.authorization ||
        !matchesSecret(request.headers['x-zalocrm-mcp-bridge'], restSecrets.peer)) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const redis = await getRedis();
      if (!redis) return reply.status(503).send({ error: 'MCP authorization unavailable' });
      const claim = await verifyCredential(restSecrets.key, delegated, operation,
        async (nonce) => await redis.set('mcp-oauth:rest:' + nonce, '1', 'EX', 35, 'NX') === 'OK');
      if (!claim) return reply.status(401).send({ error: 'Unauthorized' });
      request.user = claim;
    } else {
      await request.jwtVerify();
    }
  } catch {
    return reply.status(401).send({ error: 'Unauthorized' });
  }

  const mcpOperation = stdio || delegated !== undefined
    ? getMcpOperation(operation, request.routeOptions.url)
    : undefined;
  if ((stdio || delegated !== undefined) && !mcpOperation) {
    return reply.status(403).send({ error: 'Unsupported MCP REST operation', code: 'MCP_OPERATION_NOT_ALLOWED' });
  }
  // Web JWTs retain their existing lifetime. Expanded stdio operations recheck
  // role and tenant before applying the same resource grants as other callers.
  const requireCurrentIdentity = delegated !== undefined || (stdio && !!mcpOperation?.family);
  const claim = request.user;
  if (mcpOperation && !claim?.id) return reply.status(401).send({ error: 'Unauthorized' });
  if (claim?.id) {
    // Check token version — revoke JWT khi đổi password / admin reset.
    // Phase 2 (10A): ACCESS token ngắn (typ:'access', 15') BỎ check tv mỗi request
    //   → không +1 DB roundtrip mỗi API call; thu hồi enforce ở bước /auth/refresh.
    //   Token bị lộ chỉ sống tối đa 15' (revocation SLA ≤15').
    // Legacy 7d (không có typ): GIỮ check tv để backward-compat (4A).
    if (requireCurrentIdentity || (claim.typ !== 'access' && typeof claim.tv === 'number')) {
      // runSystemQuery: lookup user để verify token chạy TRƯỚC khi có tenant
      // context → bypass tenant-guard hợp lệ (Phase 1a).
      const dbUser = await runSystemQuery(() =>
        prisma.user.findUnique({
          where: { id: claim.id },
          select: {
            jwtTokenVersion: true, isActive: true,
            ...(requireCurrentIdentity && { orgId: true, role: true }),
          },
        }),
      );
      if (!dbUser || !dbUser.isActive) {
        return reply.status(401).send({ error: 'Tài khoản không tồn tại hoặc đã bị khoá', code: 'user_inactive' });
      }
      if (dbUser.jwtTokenVersion !== (claim.tv ?? 0) || (requireCurrentIdentity &&
        (dbUser.orgId !== claim.orgId || dbUser.role !== claim.role))) {
        return reply.status(401).send({ error: 'Session đã hết hạn, vui lòng đăng nhập lại', code: 'token_revoked' });
      }
    }

    // Phase 0 Gateway 2026-06-07 — set authCtx chuẩn hoá + enter ALS tenant context.
    // Mọi route nên đọc request.authCtx thay vì request.user.id/userId rải rác.
    // Phase 1 (tenant-guard + RLS) sẽ tự lấy orgId từ context này (chưa enforce ở Phase 0).
    request.authCtx = { userId: claim.id, orgId: claim.orgId, role: claim.role };
    enterTenantContext(request.authCtx);
  }
}

/**
 * Phase 3 C1 2026-06-08 — preHandler RE-CHECK `isActive` ở DB cho route NHẠY CẢM
 * (user/RBAC/org management). authMiddleware (10A) bỏ check tv/isActive cho access
 * token để nhanh → user bị khoá còn ~15' quyền. requireActiveUser đóng cửa sổ đó
 * cho các hành động nguy hiểm: 1 DB hit, chỉ áp route admin (low-freq).
 *
 * Dùng SAU authMiddleware: app.addHook('preHandler', requireActiveUser).
 */
export async function requireActiveUser(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const claim = request.user;
  if (!claim?.id) {
    return reply.status(401).send({ error: 'Unauthorized' });
  }
  const dbUser = await runSystemQuery(() =>
    prisma.user.findUnique({ where: { id: claim.id }, select: { isActive: true } }),
  );
  if (!dbUser || !dbUser.isActive) {
    return reply.status(401).send({ error: 'Tài khoản đã bị khoá', code: 'user_inactive' });
  }
}
