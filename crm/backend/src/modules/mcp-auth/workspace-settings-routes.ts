import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { isMcpPatEnabled, isMcpPatIssuanceEnabled } from '../../config/features.js';
import { AdministrationError, requireCurrentGrant, withAdministration } from '../rbac/administration-policy.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { mcpTraceId } from './credential.js';
import { listWorkspaceMcpAudit, readWorkspaceMcpTrace } from './workspace-audit.js';
import type { createWorkspaceConnections, OAuthConnectionStatus } from './workspace-connections.js';
import { readMcpWorkspacePolicy, updateMcpWorkspacePolicy } from './workspace-policy.js';

const base = '/api/v1/settings/mcp';
type TransportStatus = 'available' | 'unavailable' | 'disabled';
const connectionStatuses = new Set<string>(['consented', 'active', 'paused', 'access_lost', 'expired', 'unknown', 'revoked']);

function queryOf(request: FastifyRequest) {
  return request.query as Record<string, string | undefined>;
}

function readScope(request: FastifyRequest, reply: FastifyReply) {
  const { scope } = queryOf(request);
  if (scope === undefined || scope === 'mine') return 'mine';
  if (scope === 'workspace') return 'workspace';
  reply.code(400).send({ code: 'INVALID_MCP_SCOPE' });
  return null;
}

function forbidden(reply: FastifyReply) {
  return reply.code(403).send({ code: 'RBAC_FORBIDDEN', error: 'Bạn không có quyền truy cập phần này của MCP.' });
}

function reportManagementError(error: unknown, reply: FastifyReply) {
  if (error instanceof AdministrationError && error.code === 'RBAC_FORBIDDEN') return forbidden(reply);
  throw error;
}

function connectionNotFound(reply: FastifyReply) {
  return reply.code(404).send({ code: 'MCP_CONNECTION_NOT_FOUND' });
}

function canWorkspaceRead(request: FastifyRequest) {
  return userHasGrant(request.user.id, 'mcp_workspace', 'access');
}

async function canWorkspaceManage(request: FastifyRequest) {
  return await canWorkspaceRead(request) && await userHasGrant(request.user.id, 'mcp_workspace', 'edit');
}

function requireWorkspaceManagement(principal: FastifyRequest['user']) {
  return withAdministration(principal, [], async (tx, actor) => {
    await requireCurrentGrant(tx, actor, 'mcp_workspace', 'access');
    await requireCurrentGrant(tx, actor, 'mcp_workspace', 'edit');
  });
}

export function mountMcpWorkspaceSettings(app: FastifyInstance,
  connections: ReturnType<typeof createWorkspaceConnections>, transportStatus: () => TransportStatus, mcpUrl?: string) {
  app.register(async settings => {
    settings.addHook('preHandler', authMiddleware);
    settings.addHook('onSend', async (_request, reply, payload) => {
      reply.header('Cache-Control', 'no-store');
      return payload;
    });

    settings.get(base + '/capabilities', async request => {
      const { orgId, id } = request.user;
      const [canViewWorkspace, canViewAudit, policy, own, ownToken, canCreateToken, canRotateToken, canApproveMcp, canUseMcp] = await Promise.all([
        canWorkspaceRead(request), userHasGrant(id, 'mcp_audit', 'access'),
        readMcpWorkspacePolicy(orgId), prisma.mcpOAuthConnection.findFirst({ where: { orgId, userId: id }, select: { id: true } }),
        prisma.mcpAccessToken.findFirst({ where: { orgId, userId: id }, select: { id: true } }),
        userHasGrant(id, 'mcp_token', 'create'), userHasGrant(id, 'mcp_token', 'edit'), userHasGrant(id, 'mcp_approval', 'access'),
        userHasGrant(id, 'mcp', 'access'),
      ]);
      return {
        canViewWorkspace, canViewAudit, hasOwnConnections: !!own,
        canCreateToken: canUseMcp && canCreateToken, canRotateToken: canUseMcp && canRotateToken, hasOwnTokens: !!ownToken, canApproveMcp,
        patEnabled: isMcpPatEnabled(), patIssuanceEnabled: isMcpPatIssuanceEnabled(), mcpUrl,
        canManage: canViewWorkspace && await userHasGrant(id, 'mcp_workspace', 'edit'),
        canViewAllAudit: canViewAudit && await userHasGrant(id, 'mcp_audit', 'view_all'),
        workspaceEnabled: policy.enabled, transportStatus: transportStatus(),
      };
    });

    settings.get(base + '/policy', async (request, reply) => {
      if (!(await canWorkspaceRead(request))) return forbidden(reply);
      return readMcpWorkspacePolicy(request.user.orgId);
    });
    settings.patch(base + '/policy', async (request, reply) => {
      if (!(await canWorkspaceManage(request))) return forbidden(reply);
      const { enabled, expectedVersion } = (request.body ?? {}) as { enabled?: unknown; expectedVersion?: unknown };
      if (typeof enabled !== 'boolean' || typeof expectedVersion !== 'number' ||
          !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
        return reply.code(400).send({ code: 'INVALID_MCP_POLICY' });
      }
      try {
        const policy = await tenantTransaction(async () => {
          await requireWorkspaceManagement(request.user);
          return updateMcpWorkspacePolicy(request.user, enabled, expectedVersion);
        });
        return policy ?? reply.code(409).send({ code: 'MCP_POLICY_CHANGED', error: 'Chính sách đã thay đổi. Hãy tải lại.' });
      } catch (error) {
        return reportManagementError(error, reply);
      }
    });

    async function connectionScope(request: FastifyRequest, reply: FastifyReply, access: 'read' | 'manage') {
      const scope = readScope(request, reply);
      if (scope === null) return null;
      const { orgId, id } = request.user;
      if (scope === 'mine') return { orgId, userId: id };
      const allowed = access === 'manage' ? await canWorkspaceManage(request) : await canWorkspaceRead(request);
      if (!allowed) {
        forbidden(reply);
        return null;
      }
      return { orgId };
    }

    settings.get(base + '/connections', async (request, reply) => {
      const scope = await connectionScope(request, reply, 'read');
      if (!scope) return;
      const { cursor, limit, userId, clientId, status, connectionId } = queryOf(request);
      if ([cursor, userId, clientId, status].some(value => value !== undefined &&
          (typeof value !== 'string' || value.length > 512)) ||
          (status !== undefined && !connectionStatuses.has(status)) ||
          (connectionId !== undefined && !mcpTraceId.test(connectionId)) ||
          (limit !== undefined && (typeof limit !== 'string' || !/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > 100))) {
        return reply.code(400).send({ code: 'INVALID_MCP_CONNECTION_FILTER' });
      }
      return connections.list({
        ...scope,
        userId: scope.userId ?? userId,
        cursor, clientId, connectionId,
        status: status as OAuthConnectionStatus | undefined,
        limit: limit === undefined ? undefined : Number(limit),
      });
    });
    settings.get<{ Params: { id: string } }>(base + '/connections/:id', async (request, reply) => {
      const scope = await connectionScope(request, reply, 'read');
      if (!scope) return;
      if (!mcpTraceId.test(request.params.id)) return connectionNotFound(reply);
      return (await connections.detail(scope, request.params.id)) ?? connectionNotFound(reply);
    });
    settings.post<{ Params: { id: string } }>(base + '/connections/:id/revoke', async (request, reply) => {
      const scope = await connectionScope(request, reply, 'manage');
      if (!scope) return;
      if (!mcpTraceId.test(request.params.id)) return connectionNotFound(reply);
      const authorize = scope.userId === undefined ? () => requireWorkspaceManagement(request.user) : undefined;
      try {
        const connection = await connections.revoke({ ...scope, actorId: request.user.id }, request.params.id, authorize);
        return connection ?? connectionNotFound(reply);
      } catch (error) {
        return reportManagementError(error, reply);
      }
    });

    async function auditScope(request: FastifyRequest, reply: FastifyReply) {
      const scope = readScope(request, reply);
      if (scope === null) return null;
      const { id } = request.user;
      if (!await userHasGrant(id, 'mcp_audit', 'access') ||
          (scope === 'workspace' && !await userHasGrant(id, 'mcp_audit', 'view_all'))) {
        forbidden(reply);
        return null;
      }
      return { actorId: scope === 'workspace' ? undefined : id };
    }
    settings.get(base + '/audit', async (request, reply) => {
      const scope = await auditScope(request, reply);
      if (scope) return listWorkspaceMcpAudit(request.user.orgId, scope.actorId, queryOf(request));
    });
    settings.get<{ Params: { traceId: string } }>(base + '/audit/:traceId', async (request, reply) => {
      const scope = await auditScope(request, reply);
      if (!scope) return;
      const items = await readWorkspaceMcpTrace(request.user.orgId, scope.actorId, request.params.traceId);
      if (!items.length) return reply.code(404).send({ code: 'MCP_AUDIT_NOT_FOUND' });
      return { items };
    });
  });
}
