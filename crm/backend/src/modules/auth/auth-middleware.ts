import type { FastifyRequest, FastifyReply, HookHandlerDoneFunction } from 'fastify';
import { isEnabledByDefault, isMcpOAuthEnabled } from '../../config/features.js';
import { getRedis } from '../../shared/redis-client.js';
import { matchesSecret, restSecrets, verifyCredential } from '../mcp-auth/credential.js';
import { getMcpOperation } from '../mcp-auth/operation-policy.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { enterTenantContext, withTenant } from '../../shared/tenant/tenant-context.js';

import { userHasGrant } from '../rbac/permission-group-service.js';
import { loadCurrentPrincipal } from './current-principal.js';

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
  const stdio = /^McpStdio (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
  const delegated = stdio ?? request.headers['x-zalocrm-mcp-credential'];
  const legacyMarkedStdio = request.headers['x-zalocrm-mcp-client'] === 'stdio';
  try {
    if ((stdio || legacyMarkedStdio) && !isEnabledByDefault(process.env.MCP_STDIO_ENABLED)) {
      return reply.status(403).send({ code: 'MCP_STDIO_DISABLED' });
    }
    if (delegated !== undefined) {
      if (typeof delegated !== 'string' || (!stdio && (!isMcpOAuthEnabled() || request.headers.authorization ||
        !matchesSecret(request.headers['x-zalocrm-mcp-bridge'], restSecrets.peer)))) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const redis = await getRedis();
      if (!redis) return reply.status(503).send({ error: 'MCP authorization unavailable' });
      const claim = await verifyCredential(restSecrets.key, delegated, { method: request.method, url: request.url },
        async (nonce) => await redis.set('mcp-oauth:rest:' + nonce, '1', 'EX', 35, 'NX') === 'OK', stdio ? 'stdio' : 'http');
      if (!claim) return reply.status(401).send({ error: 'Unauthorized' });
      request.user = claim;
    } else {
      await request.jwtVerify();
    }
  } catch {
    return reply.status(401).send({ error: 'Unauthorized' });
  }

  const claim = request.user;
  if (!claim || (delegated === undefined && claim.typ !== 'access')) {
    return reply.status(401).send({ error: 'Phiên đã hết hạn, vui lòng đăng nhập lại', code: 'token_revoked' });
  }

  const principal = await loadCurrentPrincipal(claim, !!stdio || delegated === undefined);
  const viaMcp = delegated !== undefined || legacyMarkedStdio;
  if (!principal || (viaMcp && principal.role !== claim.role)) {
    return reply.status(401).send({
      error: 'Phiên đã hết hạn hoặc tài khoản đã bị khoá',
      code: 'token_revoked',
    });
  }

  if (viaMcp && !getMcpOperation({ method: request.method, url: request.url }, request.routeOptions.url)) {
    return reply.status(403).send({ error: 'Unsupported MCP REST operation', code: 'MCP_OPERATION_NOT_ALLOWED' });
  }
  if (viaMcp && !await withTenant(principal.orgId, () => userHasGrant(principal.id, 'mcp', 'access'))) {
    return reply.status(403).send({ error: 'MCP permission required', code: 'RBAC_FORBIDDEN' });
  }

  if (stdio) request.headers['x-zalocrm-mcp-client'] = 'stdio';
  request.user = { ...claim, ...principal };
  request.authCtx = { userId: principal.id, orgId: principal.orgId, role: principal.role };
  enterTenantContext(request.authCtx);
}

export async function requireActiveUser(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const claim = request.user;
  if (!claim?.id) {
    return reply.status(401).send({ error: 'Unauthorized' });
  }
  const dbUser = await withTenant(claim.orgId, () =>
    prisma.user.findFirst({ where: { id: claim.id, orgId: claim.orgId }, select: { isActive: true } }),
  );
  if (!dbUser || !dbUser.isActive) {
    return reply.status(401).send({ error: 'Tài khoản đã bị khoá', code: 'user_inactive' });
  }
}
