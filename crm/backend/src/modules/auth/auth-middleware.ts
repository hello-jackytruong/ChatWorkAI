import type { FastifyRequest, FastifyReply, HookHandlerDoneFunction } from 'fastify';
import { isEnabledByDefault, isMcpInternalEnabled, isMcpOAuthEnabled, isMcpPatEnabled } from '../../config/features.js';
import { getRedis } from '../../shared/redis-client.js';
import { matchesSecret, restSecrets, verifyCredential } from '../mcp-auth/credential.js';
import { getMcpOperation } from '../mcp-auth/operation-policy.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { enterTenantContext, withTenant } from '../../shared/tenant/tenant-context.js';

import { authorizeMcpDispatch, type McpProvenance } from '../mcp-auth/workspace-policy.js';
import { recordStdioMcpExecution } from '../mcp-auth/workspace-stdio-audit.js';
import { loadCurrentPrincipal } from './current-principal.js';

declare module 'fastify' {
  interface FastifyRequest {
    mcpProvenance?: McpProvenance;
    mcpPatNickScope?: readonly string[];
  }
  interface FastifyInstance {
    workspaceMcpApprovalGuard?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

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
  let bridge: Awaited<ReturnType<typeof verifyCredential>> = null;
  try {
    if (!stdio && delegated === undefined && legacyMarkedStdio && process.env.MCP_LEGACY_STDIO_ENABLED !== 'true') {
      return reply.status(403).send({ code: 'MCP_STDIO_DELEGATION_REQUIRED' });
    }
    if ((stdio || legacyMarkedStdio) && !isEnabledByDefault(process.env.MCP_STDIO_ENABLED)) {
      return reply.status(403).send({ code: 'MCP_STDIO_DISABLED' });
    }
    if (delegated !== undefined) {
      if (typeof delegated !== 'string' || (!stdio && (request.headers.authorization ||
        !matchesSecret(request.headers['x-zalocrm-mcp-bridge'], restSecrets.peer)))) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const redis = await getRedis();
      if (!redis) return reply.status(503).send({ error: 'MCP authorization unavailable' });
      bridge = await verifyCredential(restSecrets.key, delegated, { method: request.method, url: request.url },
        async (nonce) => await redis.set('mcp-oauth:rest:' + nonce, '1', 'EX', 35, 'NX') === 'OK', stdio ? 'stdio' : 'http');
      if (!bridge) return reply.status(401).send({ error: 'Unauthorized' });
      if (!stdio && !(bridge.actor === 'pat' ? isMcpPatEnabled() : bridge.actor === 'internal' ? isMcpInternalEnabled() : isMcpOAuthEnabled())) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      request.user = bridge;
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

  const principal = await loadCurrentPrincipal(claim, !!stdio || bridge?.actor === 'internal' || delegated === undefined);
  const viaMcp = delegated !== undefined || legacyMarkedStdio;
  if (!principal || (viaMcp && principal.role !== claim.role)) {
    return reply.status(401).send({
      error: 'Phiên đã hết hạn hoặc tài khoản đã bị khoá',
      code: 'token_revoked',
    });
  }

  if (viaMcp) {
    const operation = getMcpOperation({ method: request.method, url: request.url }, request.routeOptions.url);
    if (!operation || (bridge?.scope && bridge.scope !== operation.scope)) {
      return reply.status(403).send({ error: 'Unsupported MCP REST operation', code: 'MCP_OPERATION_NOT_ALLOWED' });
    }
    const source = stdio || legacyMarkedStdio ? 'stdio'
      : bridge?.actor && bridge.actor !== 'human' ? bridge.actor : 'oauth';
    const provenance: McpProvenance = {
      orgId: principal.orgId, actorId: principal.id, source, tv: principal.tv, sid: claim.sid,
      connectionId: bridge?.connectionId, generation: bridge?.generation,
      traceId: bridge?.traceId, clientId: bridge?.clientId,
      scope: operation.scope, tool: bridge?.tool, approvalId: bridge?.approvalId,
      operation: operation.method + ' ' + operation.path,
      ...(source === 'pat' && { url: request.url.split('?', 1)[0], serviceToken: bridge?.serviceToken === true }),
    };
    const mutating = operation.method !== 'GET' && operation.scope !== 'crm:read';
    try {
      let nickScope: readonly string[] | undefined;
      const denial = await authorizeMcpDispatch(provenance, mutating, scope => { nickScope = scope; });
      if (source === 'stdio') {
        await recordStdioMcpExecution(reply, provenance, operation.method + ' ' + operation.path, mutating,
          bridge?.traceId, bridge?.toolAttemptId, denial);
      }
      if (denial) return reply.status(403).send({ error: 'MCP permission required', code: denial });
      request.mcpPatNickScope = nickScope;
    } catch {
      return reply.status(503).send({ code: 'MCP_SERVICE_UNAVAILABLE' });
    }
    request.mcpProvenance = provenance;
  }

  if (stdio) request.headers['x-zalocrm-mcp-client'] = 'stdio';
  request.user = { ...claim, ...principal };
  request.authCtx = { userId: principal.id, orgId: principal.orgId, role: principal.role };
  enterTenantContext(request.authCtx);
  if (bridge?.approvalId && !request.server.workspaceMcpApprovalGuard) {
    return reply.status(503).send({ code: 'MCP_SERVICE_UNAVAILABLE' });
  }
  if (request.mcpProvenance) await request.server.workspaceMcpApprovalGuard?.(request, reply);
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
