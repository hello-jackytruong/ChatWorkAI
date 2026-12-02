import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { logger } from '../../shared/utils/logger.js';
import { mcpTraceId } from './credential.js';
import { classifyWorkspaceMcpOutcome, writeWorkspaceMcpAudit } from './workspace-audit.js';
import type { McpDenial, McpProvenance } from './workspace-policy.js';

type Running = {
  event: { orgId: string; actorId: string; source: 'stdio'; tool?: string; operation: string; traceId: string;
    details?: { toolAttemptId: string } };
  mutating: boolean;
  started: number;
};
const running = new WeakMap<FastifyRequest, Running>();

export async function recordStdioMcpExecution(reply: FastifyReply, identity: McpProvenance, operation: string,
  mutating: boolean, suppliedTrace: string | undefined, toolAttemptId: string | undefined, denial: McpDenial | null) {
  const traceId = suppliedTrace && mcpTraceId.test(suppliedTrace) ? suppliedTrace : randomUUID();
  const event = {
    orgId: identity.orgId, actorId: identity.actorId, source: 'stdio' as const,
    operation, traceId, details: toolAttemptId ? { toolAttemptId } : undefined,
  };
  await writeWorkspaceMcpAudit({ ...event, outcome: denial ? 'denied' : 'running', reason: denial ?? undefined });
  reply.header('X-ZaloCRM-Trace-Id', traceId);
  if (!denial) running.set(reply.request, { event, mutating, started: Date.now() });
}

export function mountStdioMcpAudit(app: FastifyInstance) {
  app.addHook('onSend', async (request, reply, payload) => {
    const entry = running.get(request);
    if (!entry) return payload;
    running.delete(request);
    let body: unknown;
    if (typeof payload === 'string' && payload.length <= 65_536) {
      try { body = JSON.parse(payload); } catch { /* Non-JSON responses have status only. */ }
    }
    try {
      const result = classifyWorkspaceMcpOutcome(reply.statusCode, body, entry.mutating);
      await writeWorkspaceMcpAudit({
        ...entry.event, ...result, phase: 'finish', durationMs: Date.now() - entry.started,
        details: { ...entry.event.details, ...result.details },
      });
    } catch {
      logger.warn('[mcp] Could not finalize stdio audit', { traceId: entry.event.traceId });
    }
    return payload;
  });
}
