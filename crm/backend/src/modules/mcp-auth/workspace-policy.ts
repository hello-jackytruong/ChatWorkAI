import { randomUUID } from 'node:crypto';
import { prisma, tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { loadCurrentPrincipal } from '../auth/current-principal.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { isMcpInternalEnabled, isMcpPatEnabled } from '../../config/features.js';
import { validateMcpPatDispatch } from './workspace-tokens.js';
import type { McpScope } from './provider.js';

export type McpDenial = 'MCP_ACCESS_DENIED' | 'MCP_WORKSPACE_PAUSED' | 'MCP_CONNECTION_REVOKED';
export type McpProvenance = {
  orgId: string;
  actorId: string;
  source?: 'oauth' | 'stdio' | 'worker' | 'internal' | 'pat';
  connectionId?: string;
  generation?: number;
  traceId?: string;
  clientId?: string;
  tv?: number;
  sid?: string;
  scope?: McpScope;
  operation?: string;
  url?: string;
  tool?: string;
  serviceToken?: boolean;
};

const policyFields = { enabled: true, version: true, updatedBy: true, updatedAt: true } as const;
const initialPolicy = { enabled: true, version: 0, updatedBy: null, updatedAt: null };

export async function lockMcpWorkspace(tx: TxClient, orgId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'zcrm:mcp-workspace:' + orgId}, 0))`;
}

export function readMcpWorkspacePolicy(orgId: string) {
  return withTenant(orgId, async () =>
    await prisma.mcpWorkspacePolicy.findUnique({ where: { orgId }, select: policyFields }) ?? initialPolicy);
}

export async function mcpWorkspaceDenial(orgId: string, actorId: string): Promise<McpDenial | null> {
  return withTenant(orgId, async () => {
    if (!(await userHasGrant(actorId, 'mcp', 'access', { orgId }))) return 'MCP_ACCESS_DENIED';
    return (await readMcpWorkspacePolicy(orgId)).enabled ? null : 'MCP_WORKSPACE_PAUSED';
  });
}

export function updateMcpWorkspacePolicy(actor: { orgId: string; id: string }, enabled: boolean, expectedVersion: number) {
  const { orgId, id } = actor;
  return withTenant(orgId, () => tenantTransaction(async tx => {
    await lockMcpWorkspace(tx, orgId);
    const current = await tx.mcpWorkspacePolicy.findUnique({ where: { orgId }, select: policyFields }) ?? initialPolicy;
    if (current.version !== expectedVersion) return null;
    if (current.enabled === enabled) return current;
    const policy = await tx.mcpWorkspacePolicy.upsert({
      where: { orgId },
      create: { orgId, enabled, version: 1, updatedBy: id },
      update: { enabled, version: { increment: 1 }, updatedBy: id },
      select: policyFields,
    });
    await tx.mcpAuditEvent.create({ data: {
      orgId, actorId: id, source: 'settings', operation: enabled ? 'workspace_resume' : 'workspace_pause',
      traceId: randomUUID(), outcome: 'success', details: { changedFields: ['enabled'] },
    } });
    return policy;
  }));
}

type NickScopeReceiver = (accountIds: readonly string[]) => void;

async function dispatchDenial(provenance: McpProvenance, tx?: TxClient, onNickScope?: NickScopeReceiver): Promise<McpDenial | null> {
  const { orgId, actorId, connectionId, generation, tv, sid, source } = provenance;
  if (!(await userHasGrant(actorId, 'mcp', 'access', { orgId, tx }))) return 'MCP_ACCESS_DENIED';
  const db = tx ?? prisma;
  if ((await db.mcpWorkspacePolicy.findUnique({ where: { orgId }, select: { enabled: true } }))?.enabled === false) {
    return 'MCP_WORKSPACE_PAUSED';
  }
  if (source === 'internal' && !isMcpInternalEnabled()) return 'MCP_ACCESS_DENIED';
  if (tv !== undefined && !await loadCurrentPrincipal({ id: actorId, orgId, tv, sid }, source === 'stdio' || source === 'internal', tx)) {
    return 'MCP_ACCESS_DENIED';
  }
  if (source === 'pat') {
    if (!isMcpPatEnabled() || !connectionId || generation === undefined ||
        !await validateMcpPatDispatch({ ...provenance, connectionId, generation }, tx, onNickScope)) return 'MCP_CONNECTION_REVOKED';
    return null;
  }
  if (connectionId) {
    const active = await db.mcpOAuthConnection.findFirst({
      where: { id: connectionId, userId: actorId, orgId, revokedAt: null, generation },
      select: { id: true },
    });
    if (!active || generation === undefined) return 'MCP_CONNECTION_REVOKED';
  }
  return null;
}

export function authorizeMcpDispatchInTransaction(provenance: McpProvenance, tx: TxClient, onNickScope?: NickScopeReceiver) {
  return dispatchDenial(provenance, tx, onNickScope);
}

export function authorizeMcpDispatch(provenance: McpProvenance, serialize = true, onNickScope?: NickScopeReceiver) {
  return withTenant(provenance.orgId, () => {
    if (!serialize) return dispatchDenial(provenance, undefined, onNickScope);
    return tenantTransaction(async tx => {
      await lockMcpWorkspace(tx, provenance.orgId);
      return authorizeMcpDispatchInTransaction(provenance, tx, onNickScope);
    });
  });
}
