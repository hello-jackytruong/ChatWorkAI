import { randomUUID } from 'node:crypto';
import { Prisma, type McpWorkspaceApproval } from '@prisma/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { isMcpApprovalsEnabled } from '../../config/features.js';
import { config } from '../../config/index.js';
import { prisma, tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import { runSystemQuery, withTenant } from '../../shared/tenant/tenant-context.js';
import { scanOrPass } from '../../shared/security/clamav-client.js';
import { logger } from '../../shared/utils/logger.js';
import { savedReportOwnerWhere } from '../analytics/report-access.js';
import { loadCurrentPrincipal, type PrincipalClaim } from '../auth/current-principal.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { lockChatbotPatApproval, readChatbotPatApproval } from '../chatbot/pat-approval-resources.js';
import { mcpTraceId } from './credential.js';
import {
  approvalDisposition, approvalHash, attachmentsOperation, chatbotPatApprovals, deleteSavedReportOperation, handoffOperation, mediaTrashOperation,
  normalizeApprovalInput, readApprovalAttachment,
  readApprovalResource, textOperation, type ApprovalAttachment, type ApprovalDestination, type ApprovalResource,
} from './approval-operation-policy.js';
import { getMcpOperation } from './operation-policy.js';
import type { McpScope } from './provider.js';
import { writeWorkspaceMcpAudit } from './workspace-audit.js';
import { lockMcpWorkspace, type McpProvenance } from './workspace-policy.js';
import { validateMcpPatDispatch } from './workspace-tokens.js';

const validFor = 10 * 60_000;
const dispatchedStaleAfter = 5 * 60_000;
const dispatchTimeout = 30_000;
type Status = 'approval_required' | 'dispatching' | 'success' | 'rejected' | 'expired' | 'denied' | 'unknown';
type Outcome = Extract<Status, 'success' | 'denied' | 'unknown'>;
type JsonObject = Record<string, Prisma.InputJsonValue>;
type ApprovalRow = McpWorkspaceApproval;
type SignedProvenance = McpProvenance & { source: NonNullable<McpProvenance['source']> };
type Snapshot = { provenance: SignedProvenance; policyVersion: number; approver?: PrincipalClaim };

export type WorkspaceApprovalDispatch = {
  id: string;
  method: 'POST' | 'DELETE';
  url: string;
  payload: Record<string, unknown>;
  provenance: McpProvenance;
  scope: McpScope;
};

export type WorkspaceApprovalDependencies = {
  authorize(provenance: McpProvenance, scope: McpScope, tx?: TxClient): Promise<string | null>;
  dispatch(input: WorkspaceApprovalDispatch): Promise<{ statusCode: number }>;
};

type EffectClaim = {
  assertCurrent(transaction?: TxClient): Promise<void>;
  complete(outcome: Outcome): Promise<void>;
};
type DatabaseEffect = (tx: TxClient, targetIds: string[]) => Promise<void>;

declare module 'fastify' {
  interface FastifyRequest {
    mcpApprovalBeforeEffect?: (destination?: ApprovalDestination, mutate?: DatabaseEffect) => Promise<EffectClaim>;
    mcpApprovalAttachment?: ApprovalAttachment & { caption?: string; mentions?: unknown };
    mcpApprovalHandoff?: { threadId: string; nickname: string | null };
  }
}

export class WorkspaceApprovalError extends Error {
  constructor(readonly statusCode: number, readonly code: string) {
    super(code);
  }
}

export function approvalEffectFailure(reply: FastifyReply, error: unknown) {
  if (error instanceof WorkspaceApprovalError) return reply.code(error.statusCode).send({ code: error.code });
  return reply.code(500).send({ code: 'MCP_APPROVAL_EFFECT_UNCONFIRMED' });
}

const notFound = () => new WorkspaceApprovalError(404, 'MCP_APPROVAL_NOT_FOUND');
const denied = () => new WorkspaceApprovalError(403, 'MCP_APPROVAL_SCOPE_DENIED');
const invalid = () => new WorkspaceApprovalError(400, 'INVALID_MCP_APPROVAL_INPUT');

function statusProjection(row: ApprovalRow) {
  return {
    approvalId: row.id, operationId: row.id, status: row.status as Status, reason: row.reason,
    tool: row.tool, operation: row.operation, targetId: row.targetId,
    createdAt: row.createdAt, expiresAt: row.expiresAt,
    approvalUrl: new URL('/settings/dev/mcp?tab=approvals&approvalId=' + row.id, config.appUrl).toString(),
  };
}

function webProjection(row: ApprovalRow, canDecide: boolean) {
  return {
    ...statusProjection(row), approvedBy: row.approvedBy,
    canDecide, preview: row.status === 'approval_required' ? row.preview : null,
    ...(row.status === 'approval_required' && { expectedVersion: approvalHash([row.inputHash, row.resourceVersion]) }),
  };
}

function normalizeProvenance(
  input: McpProvenance, rule: NonNullable<ReturnType<typeof getMcpOperation>>, url: string,
): SignedProvenance | undefined {
  const { orgId, actorId, source, connectionId, generation, sid, tv, clientId, traceId, tool, serviceToken } = input;
  if (!source || (source === 'oauth' || source === 'pat') && (!connectionId || generation === undefined) ||
      (source === 'internal' || source === 'stdio') && (!sid || tv === undefined) ||
      source === 'worker' && (!clientId || tv === undefined)) return;
  return {
    orgId, actorId, source, scope: rule.scope, operation: rule.method + ' ' + rule.path, url,
    ...(connectionId && { connectionId }), ...(generation !== undefined && { generation }),
    ...(sid && { sid }), ...(tv !== undefined && { tv }),
    ...(clientId && { clientId }), ...(traceId && { traceId }),
    ...(tool && /^[a-z][a-z0-9_]{0,99}$/.test(tool) && { tool }),
    ...(serviceToken && { serviceToken }),
  };
}

function binding(provenance: McpProvenance) {
  return approvalHash([provenance.source, provenance.connectionId ?? null, provenance.generation ?? null,
    provenance.sid ?? null, provenance.tv ?? null, provenance.clientId ?? null, Boolean(provenance.serviceToken)]);
}

const savedSnapshot = (row: ApprovalRow) => row.provenance as unknown as Snapshot;
const isService = (row: ApprovalRow) => row.source === 'worker' || row.source === 'pat' && savedSnapshot(row).provenance.serviceToken === true;
const savedPayload = (row: ApprovalRow) => (row.payload ?? undefined) as JsonObject | undefined;

async function policyVersion(tx: TxClient, orgId: string) {
  return (await tx.mcpWorkspacePolicy.findUnique({ where: { orgId }, select: { version: true } }))?.version ?? 0;
}

function audit(
  tx: TxClient, row: ApprovalRow, outcome: 'accepted' | 'success' | 'denied' | 'unknown',
  actorId?: string, reason?: string,
) {
  const provenance = savedSnapshot(row).provenance;
  return writeWorkspaceMcpAudit({
    orgId: row.orgId, actorId: actorId ?? row.actorId, source: actorId ? 'settings' : provenance.source,
    traceId: randomUUID(), clientId: provenance.clientId, connectionId: provenance.connectionId,
    operation: row.method + ' ' + row.operation, tool: row.tool ?? undefined,
    outcome, reason, details: { operationId: row.id, parentTraceId: provenance.traceId },
  }, tx);
}

function grantFor(tx: TxClient, orgId: string) {
  return (id: string, resource: Parameters<typeof userHasGrant>[1], action: Parameters<typeof userHasGrant>[2]) =>
    userHasGrant(id, resource, action, { orgId, tx });
}

async function readResource(
  tx: TxClient, orgId: string, actorId: string, operation: string, targetId: string,
  payload?: JsonObject, approverId = actorId,
): Promise<ApprovalResource | undefined> {
  if (chatbotPatApprovals.has(operation)) {
    return readChatbotPatApproval(tx, orgId, actorId, operation, targetId, payload, approverId);
  }
  const grant = grantFor(tx, orgId);
  if (operation !== deleteSavedReportOperation) {
    return readApprovalResource(tx, grant, orgId, actorId, operation, targetId, payload, approverId);
  }
  const actorIds = [...new Set([actorId, approverId])];
  const actors = await tx.user.findMany({ where: { id: { in: actorIds }, orgId, isActive: true }, select: { id: true, role: true } });
  if (actors.length !== actorIds.length) return;
  const scope: Prisma.SavedReportWhereInput[] = [];
  for (const actor of actors) {
    if (!await grant(actor.id, 'engagement_score', 'access')) return;
    scope.push(await savedReportOwnerWhere(orgId, actor.id, actor.role, 'write', tx));
  }
  const report = await tx.savedReport.findFirst({ where: { id: targetId, orgId, AND: scope } });
  if (!report) return;
  const owner = (await tx.user.findFirst({ where: { id: report.createdBy, orgId }, select: { fullName: true } }))?.fullName || report.createdBy;
  const version = approvalHash([report, owner]);
  return { version, targetIds: [report.id], preview: { effect: 'delete_saved_report', recipient: report.name,
    details: { owner, ownerId: report.createdBy, version } } };
}

async function permitted(tx: TxClient, dependencies: WorkspaceApprovalDependencies, provenance: SignedProvenance, scope: McpScope) {
  if (await dependencies.authorize(provenance, scope, tx)) return false;
  if (provenance.source !== 'oauth') return true;
  return Boolean(await tx.mcpOAuthConnection.findFirst({
    where: { orgId: provenance.orgId, userId: provenance.actorId, id: provenance.connectionId,
      generation: provenance.generation, revokedAt: null, scopes: { has: scope } },
    select: { id: true },
  }));
}

function findResource(tx: TxClient, row: ApprovalRow, approverId?: string, includeContent = false) {
  return readResource(tx, row.orgId, row.actorId, row.operation, row.targetId,
    includeContent ? savedPayload(row) : undefined, approverId);
}

function hasVersionedReceipt(row: ApprovalRow, userId: string) {
  return (row.operation === deleteSavedReportOperation || chatbotPatApprovals.has(row.operation)) && row.status === 'success' &&
    (row.actorId === userId || row.approvedBy === userId);
}

async function resourceWithinPatScope(tx: TxClient, provenance: SignedProvenance, resource: ApprovalResource) {
  const targets = resource.accountIds ?? (resource.destination ? [resource.destination.accountId] : []);
  if (provenance.source !== 'pat' || !targets.length) return true;
  let verifiedScope: readonly string[] = [];
  const valid = await validateMcpPatDispatch(provenance, tx, ids => { verifiedScope = ids; });
  return valid && targets.every(accountId => verifiedScope.includes(accountId));
}

function scoped<T>(orgId: string, action: (tx: TxClient) => Promise<T>, beforeWorkspaceLock?: (tx: TxClient) => Promise<void>) {
  return withTenant(orgId, () => tenantTransaction(async tx => {
    await beforeWorkspaceLock?.(tx);
    await lockMcpWorkspace(tx, orgId);
    return action(tx);
  }, { maxWait: 2500, timeout: 7500 }));
}

async function resolveState(tx: TxClient, row: ApprovalRow, status: Outcome | 'rejected' | 'expired', reason: string | null, actorId?: string) {
  const snapshot = savedSnapshot(row);
  const { sid: _session, tv: _tokenVersion, ...attribution } = snapshot.provenance;
  const next = await tx.mcpWorkspaceApproval.update({ where: { id: row.id, orgId: row.orgId },
    data: { status, reason, preview: Prisma.DbNull, payload: Prisma.DbNull,
      provenance: { provenance: attribution, policyVersion: snapshot.policyVersion } as unknown as Prisma.InputJsonValue } });
  const auditReason = reason === 'effect_rejected' ? 'rest_failed'
    : reason === 'resource_changed' || reason === 'rejected' ? 'resource_denied'
      : reason === 'expired' ? 'validation_failed' : reason ?? undefined;
  await audit(tx, row, status === 'rejected' || status === 'expired' ? 'denied' : status, actorId, auditReason);
  return next;
}

async function refreshState(tx: TxClient, row: ApprovalRow) {
  const now = Date.now();
  if (row.status === 'approval_required' && row.expiresAt.getTime() <= now) {
    return resolveState(tx, row, 'expired', 'expired');
  }
  if (row.status === 'dispatching' && (!row.claimedAt || row.claimedAt.getTime() <= now - dispatchedStaleAfter)) {
    return resolveState(tx, row, 'unknown', 'completion_unconfirmed');
  }
  if (row.status !== 'unknown' || row.operation !== textOperation || !row.effectStartedAt) return row;
  // A persisted CRM echo provides evidence after a transport timeout or restart. It never authorizes a resend.
  const message = await tx.message.findFirst({
    where: { clientEchoId: row.id, conversationId: row.targetId, conversation: { orgId: row.orgId }, repliedByUserId: row.actorId },
    select: { zaloMsgId: true, metadata: true },
  });
  if (!message?.metadata || typeof message.metadata !== 'object' || Array.isArray(message.metadata) ||
      message.metadata.mcpOperationId !== row.id) return row;
  if (message.metadata.sendStatus === 'failed') return resolveState(tx, row, 'denied', 'effect_rejected');
  return message.zaloMsgId ? resolveState(tx, row, 'success', null) : row;
}

async function stage(
  tx: TxClient, dependencies: WorkspaceApprovalDependencies, provenance: SignedProvenance,
  operation: NonNullable<ReturnType<typeof getMcpOperation>>, url: string, targetId: string,
  input: { payload: JsonObject; echoId?: string }, correlation: string | undefined,
) {
  const { orgId, actorId, source } = provenance;
  if (!await permitted(tx, dependencies, provenance, operation.scope)) throw denied();
  const { data, ...attachmentDigest } = input.payload;
  const normalized = operation.path === attachmentsOperation ? attachmentDigest : input.payload;
  const inputHash = approvalHash([operation.method, url, provenance.tool ?? null, normalized]);
  const bindingKey = binding(provenance);
  const correlationKey = approvalHash(correlation || input.echoId || inputHash);
  const existing = await tx.mcpWorkspaceApproval.findFirst({ where: { orgId, actorId, bindingKey, correlationKey } });
  if (existing?.inputHash === inputHash && hasVersionedReceipt(existing, actorId)) return existing;
  const current = await readResource(tx, orgId, actorId, operation.path, targetId, input.payload);
  if (!current || !await resourceWithinPatScope(tx, provenance, current)) throw denied();
  if (existing) {
    if (existing.inputHash !== inputHash) throw new WorkspaceApprovalError(409, 'MCP_APPROVAL_INPUT_CHANGED');
    return refreshState(tx, existing);
  }
  if (await tx.mcpWorkspaceApproval.count({ where: {
    orgId, actorId, status: 'approval_required', expiresAt: { gt: new Date() },
  } }) >= 25) throw new WorkspaceApprovalError(429, 'MCP_APPROVAL_LIMIT');
  const row = await tx.mcpWorkspaceApproval.create({ data: {
    orgId, actorId, source, bindingKey, correlationKey, inputHash,
    provenance: { provenance, policyVersion: await policyVersion(tx, orgId) } as unknown as Prisma.InputJsonValue,
    method: operation.method, operation: operation.path, url, targetId, scope: operation.scope,
    tool: provenance.tool, resourceVersion: current.version, preview: current.preview, payload: input.payload,
    status: 'approval_required', expiresAt: new Date(Date.now() + validFor),
  } });
  await audit(tx, row, 'accepted');
  return row;
}

function effectProvenance(row: ApprovalRow, incoming: McpProvenance) {
  return row.actorId === incoming.actorId && row.bindingKey === binding(incoming) &&
    row.scope === incoming.scope && row.tool === (incoming.tool ?? null);
}

async function checkEffectDependencies(
  tx: TxClient, row: ApprovalRow, dependencies: WorkspaceApprovalDependencies,
) {
  const snapshot = savedSnapshot(row);
  const { provenance, approver } = snapshot;
  if (!isMcpApprovalsEnabled() || row.expiresAt <= new Date() || !approver || !await loadCurrentPrincipal(approver, true, tx) ||
      !await grantFor(tx, row.orgId)(approver.id, 'mcp_approval', 'access') ||
      snapshot.policyVersion !== await policyVersion(tx, row.orgId)) return;
  const rule = getMcpOperation({ method: row.method, url: row.url }, row.operation);
  if (!rule || rule.scope !== row.scope || approvalDisposition(rule.method, rule.path, provenance.source) !== 'approval' ||
      !await permitted(tx, dependencies, provenance, rule.scope)) return;
  const resource = await findResource(tx, row, approver.id, true);
  return resource && await resourceWithinPatScope(tx, provenance, resource) ? resource : undefined;
}

async function markEffect(
  tx: TxClient, orgId: string, id: string, result: Outcome,
) {
  const row = await tx.mcpWorkspaceApproval.findFirst({ where: {
    orgId, id, status: { in: ['dispatching', 'unknown'] }, effectStartedAt: { not: null },
  } });
  if (row) await resolveState(tx, row, result, result === 'success' ? null :
    result === 'unknown' ? 'completion_unconfirmed' : 'effect_rejected');
}

function resourceMatches(row: ApprovalRow, resource: ApprovalResource | undefined, destination: ApprovalDestination | undefined) {
  return resource && resource.version === row.resourceVersion &&
    (!resource.destination || (destination && approvalHash(destination) === approvalHash(resource.destination)));
}

async function claimEffect(
  orgId: string, id: string, incoming: McpProvenance, dependencies: WorkspaceApprovalDependencies,
  destination: ApprovalDestination | undefined, mutate: DatabaseEffect | undefined,
): Promise<EffectClaim> {
  const current = await scoped(orgId, async tx => {
    const row = await tx.mcpWorkspaceApproval.findFirst({ where: { id, orgId, status: 'dispatching', effectStartedAt: null } });
    if (!row || !effectProvenance(row, incoming)) return;
    const reportDelete = row.operation === deleteSavedReportOperation;
    const chatbotEffect = chatbotPatApprovals.has(row.operation);
    const databaseEffect = row.operation === mediaTrashOperation || reportDelete || chatbotEffect;
    if (databaseEffect !== Boolean(mutate)) return;
    if (reportDelete) {
      // CRM report edits and owner changes also take this row lock on write.
      await tx.$queryRaw`SELECT id FROM saved_reports WHERE org_id=${orgId} AND id=${row.targetId} FOR UPDATE`;
    }
    const resource = await checkEffectDependencies(tx, row, dependencies);
    if (!resource || !resourceMatches(row, resource, destination)) {
      await resolveState(tx, row, 'denied', resource ? 'resource_changed' : 'authorization_changed');
      return;
    }
    if (row.operation === mediaTrashOperation && resource.targetIds?.length) {
      await tx.$queryRaw`SELECT id FROM media_assets WHERE org_id=${orgId} AND id IN (${Prisma.join(resource.targetIds)})
        ORDER BY id FOR UPDATE`;
      const locked = await checkEffectDependencies(tx, row, dependencies);
      if (locked?.version !== resource.version) {
        await resolveState(tx, row, 'denied', 'resource_changed');
        return;
      }
    }
    await tx.mcpWorkspaceApproval.update({ where: { id, orgId }, data: { effectStartedAt: new Date() } });
    if (mutate) {
      await mutate(tx, resource.targetIds ?? []);
      await markEffect(tx, orgId, id, 'success');
    }
    return resource;
  }, incoming.source === 'pat' ? async tx => {
    const row = await tx.mcpWorkspaceApproval.findFirst({
      where: { id, orgId, status: 'dispatching', effectStartedAt: null, operation: { in: [...chatbotPatApprovals] } },
    });
    // Delivery and CRM proposal workers acquire the bot before the workspace.
    if (row && effectProvenance(row, incoming)) await lockChatbotPatApproval(tx, orgId, row.operation, row.targetId);
  } : undefined);
  if (!current) throw denied();
  return {
    async assertCurrent(transaction) {
      async function verify(tx: TxClient) {
        const row = await tx.mcpWorkspaceApproval.findFirst({ where: {
          orgId, id, status: 'dispatching', effectStartedAt: { not: null },
        } });
        if (!row || !effectProvenance(row, incoming)) return false;
        const resource = await checkEffectDependencies(tx, row, dependencies);
        if (resourceMatches(row, resource, destination)) return true;
        if (!transaction) await resolveState(tx, row, 'denied', resource ? 'resource_changed' : 'authorization_changed');
        return false;
      }
      // Preserve the chatbot's lock order (thread before workspace) when called by manual-send preparation.
      if (transaction) await lockMcpWorkspace(transaction, orgId);
      const authorized = transaction ? await verify(transaction) : await scoped(orgId, verify);
      if (!authorized) throw denied();
    },
    complete: result => scoped(orgId, tx => markEffect(tx, orgId, id, result)),
  };
}

export async function guardWorkspaceApproval(request: FastifyRequest, reply: FastifyReply, dependencies: WorkspaceApprovalDependencies): Promise<void> {
  const provenance = request.mcpProvenance;
  if (!provenance) return;
  const operation = getMcpOperation({ method: request.method, url: request.url }, request.routeOptions.url);
  if (!operation) return;
  const disposition = approvalDisposition(operation.method, operation.path, provenance.source);
  if (disposition === 'allow' && !provenance.approvalId) return;
  if (disposition !== 'approval' || !isMcpApprovalsEnabled()) {
    reply.code(403).send({ code: 'MCP_APPROVAL_OPERATION_BLOCKED' });
    return;
  }
  const { orgId, approvalId } = provenance;
  reply.header('Cache-Control', 'no-store');
  try {
    if (request.url.includes('?')) throw invalid();
    const body = operation.path === attachmentsOperation && !approvalId ? await readApprovalAttachment(request) : request.body;
    const input = normalizeApprovalInput(operation.path, body);
    if (!input) {
      if (operation.path === attachmentsOperation) {
        reply.code(400).send({ code: 'INVALID_MCP_APPROVAL_ATTACHMENT',
          error: 'Choose one JPEG, PNG, WebP, or PDF file up to 512 KiB.' });
        return;
      }
      throw invalid();
    }
    if (approvalId) {
      if (!mcpTraceId.test(approvalId)) throw denied();
      const current = await withTenant(orgId, () => prisma.mcpWorkspaceApproval.findFirst({ where: {
        orgId, id: approvalId, status: 'dispatching', url: request.url, method: request.method, effectStartedAt: null,
      } }));
      const stored = current && savedPayload(current);
      if (!current || !stored || !effectProvenance(current, provenance) ||
          approvalHash(stored) !== approvalHash(input.payload) ||
          (current.operation === textOperation && input.echoId !== approvalId)) throw denied();
      request.mcpApprovalBeforeEffect = (destination, mutate) => claimEffect(orgId, approvalId, provenance, dependencies, destination, mutate);
      if (operation.path === attachmentsOperation) request.mcpApprovalAttachment = input.payload as typeof request.mcpApprovalAttachment;
      if (operation.path === handoffOperation) {
        const resource = await scoped(orgId, tx => checkEffectDependencies(tx, current, dependencies));
        if (!resource?.destination || resource.version !== current.resourceVersion) throw denied();
        request.mcpApprovalHandoff = { threadId: resource.destination.threadId, nickname: resource.handoffNickName ?? null };
      }
      return;
    }
    const signed = normalizeProvenance(provenance, operation, request.url);
    if (!signed) throw denied();
    const correlation = request.headers['idempotency-key'];
    if (correlation !== undefined && (typeof correlation !== 'string' || !/^[\w.:-]{1,160}$/.test(correlation))) throw invalid();
    if (operation.path === attachmentsOperation) {
      const scan = await scanOrPass(Buffer.from(String(input.payload.data), 'base64'), { userId: signed.actorId });
      if (scan.blocked) throw invalid();
    }
    const targetId = operation.path === mediaTrashOperation ? orgId :
      (operation.path === deleteSavedReportOperation || chatbotPatApprovals.has(operation.path)) ? (request.params as { id: string }).id :
      operation.path === handoffOperation ? String(input.payload.senderZaloAccountId) : request.url.split('/')[4];
    if (!targetId) throw invalid();
    const row = await scoped(orgId, tx => stage(tx, dependencies, signed, operation, request.url, targetId, input, correlation));
    reply.code(row.status === 'approval_required' ? 202 : 200).send(statusProjection(row));
  } catch (error) {
    if (error instanceof WorkspaceApprovalError) {
      reply.code(error.statusCode).send({ code: error.code });
      return;
    }
    logger.warn('[mcp] Approval request could not be processed', { orgId });
    reply.code(503).send({ code: 'MCP_APPROVAL_UNAVAILABLE' });
  }
}

async function accessibleOnWeb(tx: TxClient, claim: PrincipalClaim, id: string) {
  const { orgId } = claim;
  const row = await tx.mcpWorkspaceApproval.findFirst({ where: { id, orgId } });
  if (!row || (!isService(row) && row.actorId !== claim.id) ||
      !await loadCurrentPrincipal(claim, true, tx) ||
      (!hasVersionedReceipt(row, claim.id) && !await findResource(tx, row, claim.id))) throw notFound();
  const allowed = await grantFor(tx, orgId)(claim.id, 'mcp_approval', 'access');
  if (!allowed && isService(row)) throw notFound();
  return { row: await refreshState(tx, row), allowed };
}

export async function readWebWorkspaceApproval(claim: PrincipalClaim, id: string) {
  if (!mcpTraceId.test(id)) throw notFound();
  return scoped(claim.orgId, async tx => {
    const { row, allowed } = await accessibleOnWeb(tx, claim, id);
    // A changed or removed quoted message must not expose historical content in pending previews.
    if (row.status === 'approval_required' && (await findResource(tx, row, claim.id, true))?.version !== row.resourceVersion) {
      return webProjection(await resolveState(tx, row, 'denied', 'resource_changed', claim.id), false);
    }
    return webProjection(row, row.status === 'approval_required' && allowed && isMcpApprovalsEnabled());
  });
}

async function beginDecision(tx: TxClient, claim: PrincipalClaim, id: string) {
  const { row, allowed } = await accessibleOnWeb(tx, claim, id);
  if (!allowed) throw denied();
  return row;
}

export function rejectWebWorkspaceApproval(claim: PrincipalClaim, id: string) {
  if (!mcpTraceId.test(id)) throw notFound();
  return scoped(claim.orgId, async tx => {
    const row = await beginDecision(tx, claim, id);
    return webProjection(row.status === 'approval_required'
      ? await resolveState(tx, row, 'rejected', 'rejected', claim.id) : row, false);
  });
}

async function dispatchWithinDeadline(dependencies: WorkspaceApprovalDependencies, input: WorkspaceApprovalDispatch) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      dependencies.dispatch(input).catch(() => null),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), dispatchTimeout); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function approveWebWorkspaceApproval(
  claim: PrincipalClaim, id: string, expectedVersion: unknown, dependencies: WorkspaceApprovalDependencies,
) {
  if (!mcpTraceId.test(id)) throw notFound();
  const orgId = claim.orgId;
  const { row, input } = await scoped(orgId, async tx => {
    const current = await beginDecision(tx, claim, id);
    if (current.status !== 'approval_required') return { row: current };
    if (expectedVersion !== approvalHash([current.inputHash, current.resourceVersion])) {
      throw new WorkspaceApprovalError(409, 'MCP_APPROVAL_INPUT_CHANGED');
    }
    const snapshot = savedSnapshot(current);
    const { provenance } = snapshot;
    const rule = getMcpOperation({ method: current.method, url: current.url }, current.operation);
    if (!isMcpApprovalsEnabled() || !rule || rule.scope !== current.scope ||
        approvalDisposition(rule.method, rule.path, provenance.source) !== 'approval' || snapshot.policyVersion !== await policyVersion(tx, orgId) ||
        !await permitted(tx, dependencies, provenance, rule.scope)) {
      return { row: await resolveState(tx, current, 'denied', 'authorization_changed', claim.id) };
    }
    const resource = await findResource(tx, current, claim.id, true);
    if (resource?.version !== current.resourceVersion || !current.payload) {
      return { row: await resolveState(tx, current, 'denied', 'resource_changed', claim.id) };
    }
    if (!await resourceWithinPatScope(tx, provenance, resource)) {
      return { row: await resolveState(tx, current, 'denied', 'authorization_changed', claim.id) };
    }
    const next = await tx.mcpWorkspaceApproval.update({ where: { orgId, id }, data: {
      status: 'dispatching', claimedAt: new Date(), approvedBy: claim.id,
      provenance: { ...snapshot, approver: { id: claim.id, orgId, sid: claim.sid!, tv: claim.tv! } } as unknown as Prisma.InputJsonValue,
    } });
    await audit(tx, next, 'accepted', claim.id);
    const payload = { ...savedPayload(current), ...(current.operation === textOperation && { echoId: id }) };
    return { row: next, input: {
      id, method: rule.method as WorkspaceApprovalDispatch['method'], url: current.url, payload, provenance, scope: rule.scope,
    } };
  });
  if (!input) return webProjection(row, false);
  const response = await dispatchWithinDeadline(dependencies, input);
  return scoped(orgId, async tx => {
    const current = await tx.mcpWorkspaceApproval.findFirstOrThrow({ where: { orgId, id } });
    if (current.status !== 'dispatching') return webProjection(current, false);
    const status = response?.statusCode;
    const definitiveDenial = status === 403 || (!current.effectStartedAt && Boolean(status && status >= 400));
    const next = await resolveState(tx, current, definitiveDenial ? 'denied' : 'unknown',
      definitiveDenial ? 'authorization_changed' : 'completion_unconfirmed');
    return webProjection(next, false);
  });
}

export async function readWorkspaceApprovalStatus(provenance: McpProvenance, id: string) {
  if (!mcpTraceId.test(id)) throw notFound();
  return scoped(provenance.orgId, async tx => {
    const row = await tx.mcpWorkspaceApproval.findFirst({ where: {
      id, orgId: provenance.orgId, actorId: provenance.actorId, bindingKey: binding(provenance),
    } });
    if (!row || (!hasVersionedReceipt(row, provenance.actorId) && !await findResource(tx, row))) throw notFound();
    return statusProjection(await refreshState(tx, row));
  });
}

export async function pruneExpiredWorkspaceApprovals(shouldStop: () => boolean = () => false) {
  const now = new Date();
  const stale = new Date(now.getTime() - dispatchedStaleAfter);
  // Discover only tenant IDs and apply changes through the tenant and workspace lock.
  const organizations = await runSystemQuery(() => tenantTransaction(tx => tx.$queryRaw<{ orgId: string }[]>`
    SELECT org_id AS "orgId" FROM (
      SELECT org_id, expires_at FROM mcp_workspace_approvals
      WHERE (status='approval_required' AND expires_at<=${now}) OR (status='dispatching' AND claimed_at<=${stale})
      ORDER BY expires_at LIMIT 500
    ) pending GROUP BY org_id ORDER BY min(expires_at) LIMIT 20
  `));
  for (const { orgId } of organizations) {
    if (shouldStop()) break;
    await scoped(orgId, async tx => {
      const rows = await tx.mcpWorkspaceApproval.findMany({
        where: { orgId, OR: [
          { status: 'approval_required', expiresAt: { lte: now } },
          { status: 'dispatching', claimedAt: { lte: stale } },
        ] },
        orderBy: { expiresAt: 'asc' }, take: 100,
      });
      for (const row of rows) await refreshState(tx, row);
    });
  }
}
