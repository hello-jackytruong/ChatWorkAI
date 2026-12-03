import type { FastifyInstance } from 'fastify';
import { logger } from '../../shared/utils/logger.js';
import { guardWorkspaceWrite } from './workspace-writes.js';

export function mountWorkspaceWriteRuntime(app: FastifyInstance) {
  app.decorate('workspaceMcpWriteGuard', guardWorkspaceWrite);
  app.addHook('onSend', async (request, reply, payload) => {
    if (!request.finishMcpWrite) return payload;
    const outcome = await request.finishMcpWrite().catch(() => {
      logger.warn('[mcp] Could not finalize write', { operationId: request.mcpWriteId });
      return 'unknown';
    });
    if (outcome !== 'unknown' || reply.statusCode === 401 || reply.statusCode === 403) return payload;
    reply.code(409).type('application/json');
    return JSON.stringify({ code: 'MCP_WRITE_OUTCOME_UNKNOWN', operationId: request.mcpWriteId });
  });
}
