import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import { hasMcpWebProof } from './mcp-web-proof.js';
import {
  approveWebWorkspaceApproval, pruneExpiredWorkspaceApprovals, readWebWorkspaceApproval, readWorkspaceApprovalStatus,
  rejectWebWorkspaceApproval, WorkspaceApprovalError, type WorkspaceApprovalDependencies,
} from './workspace-approvals.js';
import { logger } from '../../shared/utils/logger.js';

function webClaim(request: FastifyRequest, reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store');
  if (request.mcpProvenance || request.user.typ !== 'access' || !request.user.sid || !hasMcpWebProof(request)) {
    throw new WorkspaceApprovalError(403, 'MCP_APPROVAL_REQUIRES_WEB');
  }
  return request.user;
}

async function result<T>(reply: FastifyReply, action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof WorkspaceApprovalError) return reply.code(error.statusCode).send({ code: error.code });
    logger.warn('[mcp] Approval action could not be processed');
    return reply.code(503).send({ code: 'MCP_APPROVAL_UNAVAILABLE' });
  }
}

export function registerWorkspaceApprovalRoutes(app: FastifyInstance, dependencies: WorkspaceApprovalDependencies) {
  const base = '/api/v1/settings/mcp/approvals/:id';
  const auth = { preHandler: authMiddleware };
  type Id = { Params: { id: string } };
  app.get<Id>(base, auth, (request, reply) => result(reply,
    () => readWebWorkspaceApproval(webClaim(request, reply), request.params.id)));
  app.post<Id & { Body: { expectedVersion?: unknown } }>(base + '/approve', auth, (request, reply) => result(reply,
    () => approveWebWorkspaceApproval(webClaim(request, reply), request.params.id, request.body?.expectedVersion, dependencies)));
  app.post<Id>(base + '/reject', auth, (request, reply) => result(reply,
    () => rejectWebWorkspaceApproval(webClaim(request, reply), request.params.id)));
  app.get<Id>('/api/v1/mcp/approvals/:id', auth, (request, reply) => result(reply, async () => {
    reply.header('Cache-Control', 'no-store');
    if (!request.mcpProvenance) throw new WorkspaceApprovalError(403, 'MCP_APPROVAL_REQUIRES_CREDENTIAL');
    return readWorkspaceApprovalStatus(request.mcpProvenance, request.params.id);
  }));

  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<unknown> | undefined;
  let stopping = false;
  const prune = () => {
    if (!pending) pending = pruneExpiredWorkspaceApprovals(() => stopping)
      .catch(() => logger.warn('[mcp] Approval retention scan failed'))
      .finally(() => { pending = undefined; });
  };
  app.addHook('onReady', async () => {
    timer = setInterval(prune, 60_000).unref();
  });
  app.addHook('onClose', async () => {
    stopping = true;
    clearInterval(timer);
    await pending;
  });
}
