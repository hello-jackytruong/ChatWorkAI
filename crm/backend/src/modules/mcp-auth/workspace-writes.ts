import { randomUUID } from 'node:crypto';
import { Prisma, type McpWorkspaceWrite } from '@prisma/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { isChatbotMcpWritesEnabled, isMcpOAuthEnabled } from '../../config/features.js';
import { tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { scanOrPass } from '../../shared/security/clamav-client.js';
import { logger } from '../../shared/utils/logger.js';
import { savedReportOwnerWhere } from '../analytics/report-access.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { lockChatbotPatWrite, readChatbotPatWrite } from '../chatbot/pat-write-resources.js';
import { getMcpOperation } from './operation-policy.js';
import { writeWorkspaceMcpAudit } from './workspace-audit.js';
import { authorizeMcpDispatchInTransaction, lockMcpWorkspace, type McpProvenance } from './workspace-policy.js';
import {
  attachmentsOperation, chatbotPatWrites, deleteSavedReportOperation, handoffOperation, mediaTrashOperation,
  normalizeWriteInput, readWriteAttachment, readWriteResource, textOperation, writeDisposition, writeHash,
  type WriteAttachment, type WriteDestination, type WriteResource,
} from './write-operation-policy.js';

const executionWindow = 5 * 60_000;
type Outcome = 'success' | 'denied' | 'unknown';
type JsonObject = Record<string, Prisma.InputJsonValue>;
type SignedProvenance = McpProvenance & { source: NonNullable<McpProvenance['source']> };
type Operation = NonNullable<ReturnType<typeof getMcpOperation>>;
type DatabaseEffect = (tx: TxClient, targetIds: string[]) => Promise<void>;
type Effect = {
  assertCurrent(transaction?: TxClient): Promise<void>;
  complete(outcome: Outcome): Promise<void>;
};
type ActiveWrite = {
  id: string;
  provenance: SignedProvenance;
  operation: Operation;
  targetId: string;
  payload: JsonObject;
  policyVersion: number;
  resource: WriteResource;
  outcome?: Outcome;
};

declare module 'fastify' {
  interface FastifyRequest {
    mcpWriteId?: string;
    mcpWriteBeforeEffect?: (destination?: WriteDestination, mutate?: DatabaseEffect) => Promise<Effect>;
    mcpWriteAttachment?: WriteAttachment & { caption?: string; mentions?: unknown };
    mcpWriteHandoff?: { threadId: string; nickname: string | null };
    finishMcpWrite?: () => Promise<string | undefined>;
  }
}

export class WorkspaceWriteError extends Error {
  constructor(readonly statusCode: number, readonly code: string) {
    super(code);
  }
}

export function writeEffectFailure(reply: FastifyReply, error: unknown) {
  if (error instanceof WorkspaceWriteError) return reply.code(error.statusCode).send({ code: error.code });
  return reply.code(500).send({ code: 'MCP_WRITE_EFFECT_UNCONFIRMED' });
}

const denied = () => new WorkspaceWriteError(403, 'MCP_WRITE_SCOPE_DENIED');
const invalid = () => new WorkspaceWriteError(400, 'INVALID_MCP_WRITE_INPUT');

function scoped<T>(orgId: string, action: (tx: TxClient) => Promise<T>, beforeWorkspaceLock?: (tx: TxClient) => Promise<void>) {
  return withTenant(orgId, () => tenantTransaction(async tx => {
    await beforeWorkspaceLock?.(tx);
    await lockMcpWorkspace(tx, orgId);
    return action(tx);
  }, { maxWait: 2500, timeout: 7500 }));
}

async function checkAuthority(tx: TxClient, provenance: McpProvenance, operation: Operation) {
  const { orgId, actorId, source, connectionId, generation, sid, tv, clientId } = provenance;
  if (!source || tv === undefined || (source === 'oauth' || source === 'pat') && (!connectionId || generation === undefined) ||
      (source === 'internal' || source === 'stdio') && !sid || source === 'worker' && !clientId) throw denied();

  if (source === 'internal' && !isChatbotMcpWritesEnabled()) throw denied();
  if (source === 'oauth' || source === 'worker') {
    if (!isMcpOAuthEnabled()) throw denied();
    if (source === 'worker') {
      const registrations: unknown = JSON.parse(process.env.MCP_OAUTH_CLIENTS_JSON ?? '[]');
      if (!Array.isArray(registrations) || !registrations.some(client => client?.client_id === clientId &&
        client.worker?.orgId === orgId && client.worker?.userId === actorId &&
        Array.isArray(client.worker.scopes) && client.worker.scopes.includes(operation.scope))) throw denied();
    } else if (!await tx.mcpOAuthConnection.findFirst({
      where: { orgId, userId: actorId, id: connectionId, generation, revokedAt: null, scopes: { has: operation.scope } },
      select: { id: true },
    })) throw denied();
  }

  let nickScope: readonly string[] = [];
  if (await authorizeMcpDispatchInTransaction(provenance, tx, ids => { nickScope = ids; })) throw denied();
  return nickScope;
}

async function readResource(tx: TxClient, provenance: McpProvenance, operation: Operation, targetId: string, payload: JsonObject) {
  const { orgId, actorId } = provenance;
  if (chatbotPatWrites.has(operation.path)) return readChatbotPatWrite(tx, orgId, actorId, operation.path, targetId, payload);
  if (operation.path === deleteSavedReportOperation) {
    if (!await userHasGrant(actorId, 'engagement_score', 'access', { orgId, tx })) return;
    const actor = await tx.user.findFirst({ where: { id: actorId, orgId, isActive: true }, select: { role: true } });
    if (!actor) return;
    const access = await savedReportOwnerWhere(orgId, actorId, actor.role, 'write', tx);
    const report = await tx.savedReport.findFirst({ where: { id: targetId, orgId, AND: access } });
    if (!report) return;
    return { version: writeHash(report), targetIds: [report.id] };
  }
  return readWriteResource(tx, (id, resource, action) => userHasGrant(id, resource, action, { orgId, tx }),
    orgId, actorId, operation.path, targetId, payload);
}

async function checkedResource(tx: TxClient, provenance: McpProvenance, operation: Operation, targetId: string, payload: JsonObject) {
  const nickScope = await checkAuthority(tx, provenance, operation);
  const resource: WriteResource | undefined = await readResource(tx, provenance, operation, targetId, payload);
  const targets = resource?.accountIds ?? (resource?.destination ? [resource.destination.accountId] : []);
  if (!resource || provenance.source === 'pat' && !targets.every(accountId => nickScope.includes(accountId))) throw denied();
  return resource;
}

async function policyVersion(tx: TxClient, orgId: string) {
  return (await tx.mcpWorkspacePolicy.findUnique({ where: { orgId }, select: { version: true } }))?.version ?? 0;
}

async function recordOutcome(tx: TxClient, write: ActiveWrite, outcome: Outcome, reason?: string) {
  const { orgId, actorId, traceId, source, clientId, connectionId, tool } = write.provenance;
  await tx.mcpWorkspaceWrite.update({ where: { id: write.id, orgId }, data: { status: outcome, reason } });
  await writeWorkspaceMcpAudit({
    orgId, actorId, source, clientId, connectionId, tool, outcome, reason,
    traceId: randomUUID(), operation: write.operation.method + ' ' + write.operation.path,
    details: { operationId: write.id, parentTraceId: traceId },
  }, tx);
}

async function replay(tx: TxClient, row: McpWorkspaceWrite) {
  if (row.status === 'dispatching' && row.expiresAt > new Date()) return 'dispatching';
  if (row.status === 'dispatching' && !row.effectStartedAt && row.approvedBy === null) {
    // The earlier request cannot start its effect after this reservation is removed.
    await tx.mcpWorkspaceWrite.delete({ where: { id: row.id, orgId: row.orgId } });
    return;
  }
  if ((row.status === 'unknown' || row.status === 'dispatching') && row.effectStartedAt && row.operation === textOperation) {
    const message = await tx.message.findFirst({
      where: { clientEchoId: row.id, conversationId: row.targetId, conversation: { orgId: row.orgId }, repliedByUserId: row.actorId },
      select: { zaloMsgId: true, metadata: true },
    });
    const metadata = message?.metadata;
    if (metadata && typeof metadata === 'object' && !Array.isArray(metadata) && metadata.mcpOperationId === row.id) {
      const status = metadata.sendStatus === 'failed' ? 'denied' : message.zaloMsgId ? 'success' : undefined;
      if (status) {
        await tx.mcpWorkspaceWrite.update({ where: { id: row.id, orgId: row.orgId }, data: { status } });
        return status;
      }
    }
  }
  return row.status === 'dispatching' ? 'unknown' : row.status;
}

async function reserve(provenance: SignedProvenance, operation: Operation, url: string, targetId: string,
  payload: JsonObject, key?: string) {
  const { orgId, actorId, source, connectionId, generation, sid, tv, clientId, serviceToken, tool } = provenance;
  const bindingKey = writeHash([source, connectionId ?? null, generation ?? null, sid ?? null, tv ?? null, clientId ?? null, Boolean(serviceToken)]);
  const { data, ...attachmentDigest } = payload;
  const normalized = operation.path === attachmentsOperation ? attachmentDigest : payload;
  const inputHash = writeHash([operation.method, url, tool ?? null, normalized]);
  const correlationKey = key ? writeHash(key) : 'unkeyed:' + randomUUID();

  return scoped(orgId, async tx => {
    // Previous releases keyed even requests that omitted an explicit ID.
    const existing = await tx.mcpWorkspaceWrite.findFirst({
      where: { orgId, actorId, bindingKey, correlationKey: key ? correlationKey : writeHash(inputHash) },
    });
    if (existing) {
      if (existing.inputHash !== inputHash) throw new WorkspaceWriteError(409, 'MCP_WRITE_INPUT_CHANGED');
      await checkAuthority(tx, provenance, operation);
      const status = await replay(tx, existing);
      const closedBeforeEffect = !existing.effectStartedAt && ['expired', 'rejected', 'denied'].some(closed => closed === status);
      if (status && (key || !closedBeforeEffect)) return { id: existing.id, status };
    }
    const resource = await checkedResource(tx, provenance, operation, targetId, payload);
    const version = await policyVersion(tx, orgId);
    const row = await tx.mcpWorkspaceWrite.create({ data: {
      orgId, actorId, source, bindingKey, correlationKey, inputHash,
      // Content and session credentials only live in the originating request.
      provenance: {},
      method: operation.method, operation: operation.path, url, targetId, scope: operation.scope,
      tool, resourceVersion: resource.version, status: 'dispatching', claimedAt: new Date(),
      expiresAt: new Date(Date.now() + executionWindow),
    }, select: { id: true } });
    return { write: { ...row, provenance, operation, targetId, payload, policyVersion: version, resource } };
  });
}

async function checkResource(tx: TxClient, write: ActiveWrite, destination?: WriteDestination) {
  const { provenance, operation, targetId, payload, resource: initial } = write;
  if (write.policyVersion !== await policyVersion(tx, provenance.orgId)) throw denied();
  const current = await checkedResource(tx, provenance, operation, targetId, payload);
  if (current.version !== initial.version ||
      current.destination && (!destination || writeHash(current.destination) !== writeHash(destination))) throw denied();
  return current;
}

async function claimEffect(write: ActiveWrite, destination?: WriteDestination, mutate?: DatabaseEffect): Promise<Effect> {
  const { id, provenance: { orgId, source }, targetId, operation: { path } } = write;
  const chatbotWrite = chatbotPatWrites.has(path);
  const databaseEffect = path === mediaTrashOperation || path === deleteSavedReportOperation || chatbotWrite;
  if (databaseEffect !== Boolean(mutate)) throw denied();

  await scoped(orgId, async tx => {
    const row = await tx.mcpWorkspaceWrite.findFirst({
      where: { id, orgId, status: 'dispatching', effectStartedAt: null, expiresAt: { gt: new Date() } },
    });
    if (!row) throw denied();
    if (path === deleteSavedReportOperation) {
      await tx.$queryRaw`SELECT id FROM saved_reports WHERE org_id=${orgId} AND id=${targetId} FOR UPDATE`;
    }
    const targets = write.resource.targetIds ?? [];
    if (path === mediaTrashOperation && targets.length) {
      await tx.$queryRaw`SELECT id FROM media_assets WHERE org_id=${orgId} AND id IN (${Prisma.join(targets)})
        ORDER BY id FOR UPDATE`;
    }
    const current = await checkResource(tx, write, destination);
    await tx.mcpWorkspaceWrite.update({ where: { id, orgId }, data: { effectStartedAt: new Date() } });
    if (mutate) {
      await mutate(tx, current.targetIds ?? []);
      await recordOutcome(tx, write, 'success');
    }
  }, source === 'pat' && chatbotWrite ? tx => lockChatbotPatWrite(tx, orgId, path, targetId) : undefined);

  if (mutate) write.outcome = 'success';
  return {
    async assertCurrent(transaction) {
      async function verify(tx: TxClient) {
        const row = await tx.mcpWorkspaceWrite.findFirst({
          where: { id, orgId, status: 'dispatching', effectStartedAt: { not: null } },
        });
        if (!row) throw denied();
        await checkResource(tx, write, destination);
      }
      // Manual send takes its thread lock before the workspace lock.
      if (transaction) {
        await lockMcpWorkspace(transaction, orgId);
        await verify(transaction);
      } else {
        await scoped(orgId, verify);
      }
    },
    async complete(outcome) {
      await scoped(orgId, tx => recordOutcome(tx, write, outcome,
        outcome === 'unknown' ? 'completion_unconfirmed' : outcome === 'denied' ? 'rest_failed' : undefined));
      write.outcome = outcome;
    },
  };
}

async function finish(write: ActiveWrite) {
  if (write.outcome) return write.outcome;
  const { id, provenance: { orgId } } = write;
  return scoped(orgId, async tx => {
    const row = await tx.mcpWorkspaceWrite.findFirst({ where: { id, orgId } });
    if (row?.status !== 'dispatching') return row?.status;
    if (!row.effectStartedAt) {
      await tx.mcpWorkspaceWrite.delete({ where: { id, orgId } });
      return;
    }
    await recordOutcome(tx, write, 'unknown', 'completion_unconfirmed');
    return 'unknown';
  });
}

export async function guardWorkspaceWrite(request: FastifyRequest, reply: FastifyReply) {
  const provenance = request.mcpProvenance;
  if (!provenance) return;
  const operation = getMcpOperation({ method: request.method, url: request.url }, request.routeOptions.url);
  if (!operation) return;
  const disposition = writeDisposition(operation.method, operation.path, provenance.source);
  if (disposition === 'allow') return;
  if (disposition === 'deny') {
    reply.code(403).send({ code: 'MCP_WRITE_OPERATION_BLOCKED' });
    return;
  }
  const { orgId } = provenance;
  reply.header('Cache-Control', 'no-store');
  try {
    if (request.url.includes('?')) throw invalid();
    const body = operation.path === attachmentsOperation ? await readWriteAttachment(request) : request.body;
    const input = normalizeWriteInput(operation.path, body);
    if (!input) {
      if (operation.path === attachmentsOperation) {
        reply.code(400).send({ code: 'INVALID_MCP_WRITE_ATTACHMENT',
          error: 'Choose one JPEG, PNG, WebP, or PDF file up to 512 KiB.' });
        return;
      }
      throw invalid();
    }
    const correlation = request.headers['idempotency-key'];
    if (correlation !== undefined && (typeof correlation !== 'string' || !/^[\w.:-]{1,160}$/.test(correlation))) throw invalid();
    if (operation.path === attachmentsOperation) {
      const scan = await scanOrPass(Buffer.from(String(input.payload.data), 'base64'), { userId: provenance.actorId });
      if (scan.blocked) throw invalid();
    }
    const targetId = operation.path === mediaTrashOperation ? orgId :
      operation.path === handoffOperation ? String(input.payload.senderZaloAccountId) : (request.params as { id?: string }).id;
    if (!targetId) throw invalid();
    if (!provenance.source) throw denied();
    const reserved = await reserve({ ...provenance, source: provenance.source }, operation, request.url, targetId, input.payload, correlation || input.echoId);
    if (!reserved.write) {
      const { id: operationId, status } = reserved;
      reply.header('x-mcp-operation-id', operationId);
      if (status === 'success') reply.send({ success: true, status, duplicate: true, operationId });
      else if (status === 'dispatching') reply.code(409).send({ code: 'MCP_WRITE_IN_PROGRESS', operationId });
      else if (status === 'unknown') reply.code(409).send({ code: 'MCP_WRITE_OUTCOME_UNKNOWN', operationId });
      else reply.code(409).send({ code: 'MCP_WRITE_PREVIOUS_REQUEST_CLOSED', operationId });
      return;
    }
    const write = reserved.write;
    reply.header('x-mcp-operation-id', write.id);
    request.mcpWriteId = write.id;
    request.mcpWriteBeforeEffect = (destination, mutate) => claimEffect(write, destination, mutate);
    request.finishMcpWrite = () => finish(write);
    if (operation.path === attachmentsOperation) {
      request.mcpWriteAttachment = input.payload as typeof request.mcpWriteAttachment;
    } else {
      request.body = { ...input.payload, ...(operation.path === textOperation && { echoId: write.id }) };
    }
    if (operation.path === handoffOperation && write.resource.destination) {
      request.mcpWriteHandoff = { threadId: write.resource.destination.threadId, nickname: write.resource.handoffNickName ?? null };
    }
  } catch (error) {
    if (error instanceof WorkspaceWriteError) {
      reply.code(error.statusCode).send({ code: error.code });
      return;
    }
    logger.warn('[mcp] Write could not be prepared', { orgId });
    reply.code(503).send({ code: 'MCP_WRITE_UNAVAILABLE' });
  }
}
