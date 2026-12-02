import { logger } from '../../shared/utils/logger.js';
import { writeWorkspaceMcpAudit } from './workspace-audit.js';
import type { McpProvenance } from './workspace-policy.js';

export async function recordMcpJobOutcome(provenance: McpProvenance | null | undefined, operationId: string,
  operation: string, outcome: 'success' | 'failed' | 'denied' | 'partial' | 'unknown', reason?: string) {
  if (!provenance?.source) return;
  try {
    await writeWorkspaceMcpAudit({
      orgId: provenance.orgId, actorId: provenance.actorId, connectionId: provenance.connectionId,
      source: provenance.source, clientId: provenance.clientId, traceId: operationId, operation, outcome, reason,
      details: { operationId, parentTraceId: provenance.traceId },
    });
  } catch {
    // The job's authoritative status has already been saved. Retrying an
    // external effect just to obtain an audit result is unsafe.
    logger.warn('[mcp] Could not record completed operation', { operationId, operation });
  }
}
