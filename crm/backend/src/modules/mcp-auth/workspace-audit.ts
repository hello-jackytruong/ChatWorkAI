import type { McpAuditEvent, Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { prisma, tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import { runSystemQuery, withTenant } from '../../shared/tenant/tenant-context.js';
import { logger } from '../../shared/utils/logger.js';

const sources = ['oauth', 'stdio', 'worker', 'settings', 'internal', 'pat'] as const;
const outcomes = ['running', 'denied', 'accepted', 'success', 'failed', 'unknown', 'partial'] as const;
type Source = typeof sources[number];
type Outcome = typeof outcomes[number];
type FinalOutcome = Exclude<Outcome, 'running'>;
type AuditItem = { outcome: FinalOutcome; operationId?: string; operation?: string; httpStatus?: number };
type AuditDetails = {
  operationId?: string;
  parentTraceId?: string;
  assistantRunId?: string;
  toolAttemptId?: string;
  httpStatus?: number;
  resourceType?: string;
  resourceId?: string;
  changedFields?: string[];
  items?: AuditItem[];
};
export type WorkspaceMcpAuditEvent = {
  orgId: string;
  actorId?: string;
  source: Source;
  clientId?: string;
  connectionId?: string;
  tool?: string;
  operation?: string;
  outcome: Outcome;
  traceId: string;
  reason?: string;
  durationMs?: number;
  details?: AuditDetails;
  phase?: 'finish';
};

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const label = /^[a-z][a-z0-9_]{0,99}$/i;
const restOperation = /^(?:GET|POST|PUT|PATCH|DELETE) \/api\/v1(?:\/(?:[a-z][\w-]*|:id))+$/;
const knownReasons = new Set([
  'MCP_ACCESS_DENIED', 'MCP_WORKSPACE_PAUSED', 'MCP_CONNECTION_REVOKED', 'MCP_OPERATION_NOT_ALLOWED',
  'workspace_paused', 'mcp_access_denied', 'connection_revoked', 'insufficient_scope', 'run_grant_denied',
  'validation_failed', 'authorization_changed', 'authorization_unavailable', 'rest_unavailable', 'rest_failed',
  'resource_denied', 'tool_failed', 'client_disconnected', 'completion_unconfirmed', 'unknown_tool', 'legacy_grant',
  'access_revoked', 'scope_revoked', 'replay_failed', 'replay_snapshot_unavailable', 'recovery_interrupted',
  'token_expiry_policy', 'token_revoked', 'tool_not_allowed', 'approval_required',
]);
const retainedMs = 90 * 24 * 60 * 60 * 1000;
const pendingMs = 5 * 60 * 1000;
const pruneBatch = 250;
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object'
  ? value as Record<string, unknown> : {};
const isUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const auditLabel = (value: unknown): value is string => typeof value === 'string' && label.test(value);
const isOutcome = (value: unknown): value is Outcome => typeof value === 'string' && outcomes.some(item => item === value);
const isHttpStatus = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value < 600;

function clientIdentifier(value: string | undefined) {
  if (!value || value.length > 512) return;
  if (/^[\w.-]+$/.test(value)) return value;
  const url = URL.parse(value);
  if (url?.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return value;
}

function safeDetails(value: unknown, source: string): AuditDetails {
  const input = object(value);
  const details: AuditDetails = {};
  for (const key of ['operationId', 'parentTraceId', 'assistantRunId', 'toolAttemptId'] as const) {
    if (isUuid(input[key])) details[key] = input[key];
  }
  if (isHttpStatus(input.httpStatus)) details.httpStatus = input.httpStatus;
  if (Array.isArray(input.items)) {
    const items = input.items.slice(0, 50).flatMap(value => {
      const item = object(value);
      if (!isOutcome(item.outcome) || item.outcome === 'running') return [];
      return [{ outcome: item.outcome, ...(isUuid(item.operationId) && { operationId: item.operationId }),
        ...(typeof item.operation === 'string' && restOperation.test(item.operation) && { operation: item.operation }),
        ...(isHttpStatus(item.httpStatus) && { httpStatus: item.httpStatus }) }];
    });
    if (items.length) details.items = items;
  }
  // CRM resource visibility can change. Only expose settings identifiers and field names controlled here.
  if (source === 'settings') {
    if (input.resourceType === 'connection' || input.resourceType === 'workspace_policy' ||
        input.resourceType === 'token_template' || input.resourceType === 'mcp_token') {
      details.resourceType = input.resourceType;
      if (isUuid(input.resourceId)) details.resourceId = input.resourceId;
    }
    if (Array.isArray(input.changedFields)) {
      const fields = ['enabled', 'revokedAt', 'maxTokenAgeDays', 'allowNonExpiringTokens', 'expiresAt', 'generation'];
      details.changedFields = fields.filter(field => (input.changedFields as unknown[]).includes(field));
    }
  }
  return details;
}

function sanitizedEvent(event: WorkspaceMcpAuditEvent) {
  if (!isUuid(event.traceId) || !sources.includes(event.source) || !isOutcome(event.outcome)) {
    throw new Error('Invalid MCP audit event');
  }
  return {
    orgId: event.orgId, actorId: event.actorId, source: event.source, outcome: event.outcome, traceId: event.traceId,
    clientId: clientIdentifier(event.clientId), connectionId: isUuid(event.connectionId) ? event.connectionId : undefined,
    tool: auditLabel(event.tool) ? event.tool : undefined,
    operation: event.operation && (auditLabel(event.operation) || restOperation.test(event.operation)) ? event.operation : undefined,
    reason: event.reason && knownReasons.has(event.reason) ? event.reason : undefined,
    durationMs: typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
      ? Math.max(0, Math.min(2_147_483_647, Math.round(event.durationMs))) : undefined,
    details: safeDetails(event.details, event.source),
  };
}

export function writeWorkspaceMcpAudit(event: WorkspaceMcpAuditEvent, tx?: TxClient) {
  const data = sanitizedEvent(event);
  if (event.phase !== 'finish') {
    return tx ? tx.mcpAuditEvent.create({ data }) : withTenant(event.orgId, () =>
      tenantTransaction(async client => client.mcpAuditEvent.create({ data }), { maxWait: 2000, timeout: 5000 }));
  }
  async function finish(client: TxClient) {
    const where = { orgId: data.orgId, traceId: data.traceId, source: data.source, actorId: data.actorId ?? null, outcome: 'running' };
    const current = await client.mcpAuditEvent.findFirst({ where });
    if (!current || data.outcome === 'running') return null;
    const updated = await client.mcpAuditEvent.updateManyAndReturn({ where, data: {
      outcome: data.outcome, operation: data.operation, reason: data.reason, durationMs: data.durationMs,
      details: { ...safeDetails(current.details, current.source), ...data.details },
    } });
    return updated[0] ?? null;
  }
  return tx ? finish(tx) : withTenant(event.orgId, () => tenantTransaction(finish, { maxWait: 2000, timeout: 5000 }));
}

function filterError(): never {
  throw Object.assign(new Error('Invalid MCP audit filter'), { statusCode: 400, code: 'INVALID_MCP_AUDIT_FILTER' });
}

function filterText(value: unknown, max = 512) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !value || value.length > max || /\p{Cc}/u.test(value)) return filterError();
  return value;
}

function filterDate(value: unknown) {
  const text = filterText(value, 35);
  if (!text) return;
  const parsed = new Date(text);
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.test(text) || !Number.isFinite(parsed.getTime())) {
    return filterError();
  }
  return parsed;
}

function cursorFilter(value: unknown): Pick<McpAuditEvent, 'createdAt' | 'id'> | undefined {
  const text = filterText(value, 200);
  if (!text) return;
  try {
    if (!/^[\w-]+$/.test(text)) return filterError();
    const cursor = object(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')));
    const createdAt = filterDate(cursor.createdAt);
    if (createdAt && isUuid(cursor.id)) return { createdAt, id: cursor.id };
  } catch { /* Invalid cursor. */ }
  return filterError();
}

function publicEvent(row: McpAuditEvent, cutoff: Date) {
  const stale = row.outcome === 'running' && row.createdAt <= cutoff;
  return { ...row, outcome: stale ? 'unknown' : row.outcome, reason: stale ? 'completion_unconfirmed' : row.reason,
    details: safeDetails(row.details, row.source) };
}

export async function listWorkspaceMcpAudit(orgId: string, actorRestriction: string | undefined, query: Record<string, unknown> = {}) {
  const actorId = filterText(query.actorId, 100);
  const traceId = filterText(query.traceId, 36);
  if (traceId && !isUuid(traceId)) return filterError();
  const source = filterText(query.source, 20);
  if (source && !sources.some(item => item === source)) return filterError();
  const outcome = filterText(query.outcome, 20);
  if (outcome && !isOutcome(outcome)) return filterError();
  const from = filterDate(query.from);
  const to = filterDate(query.to);
  if (from && to && from > to) return filterError();
  const limit = query.limit === undefined ? 30 : (typeof query.limit === 'number' ||
    (typeof query.limit === 'string' && /^\d{1,3}$/.test(query.limit))) ? Number(query.limit) : 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return filterError();
  const cursor = cursorFilter(query.cursor);
  const cutoff = new Date(Date.now() - pendingMs);
  const retainedAfter = new Date(Date.now() - retainedMs);
  const where: Prisma.McpAuditEventWhereInput = {
    orgId, actorId: actorRestriction ?? actorId, traceId, source,
    clientId: filterText(query.clientId), connectionId: filterText(query.connectionId, 100),
    tool: filterText(query.tool, 100), operation: filterText(query.operation, 200),
    createdAt: { gte: from && from > retainedAfter ? from : retainedAfter, lte: to },
  };
  if (actorRestriction && actorId && actorRestriction !== actorId) return { items: [], nextCursor: null };
  const constraints: Prisma.McpAuditEventWhereInput[] = [];
  if (outcome === 'unknown') constraints.push({ OR: [{ outcome }, { outcome: 'running', createdAt: { lte: cutoff } }] });
  else if (outcome === 'running') constraints.push({ outcome, createdAt: { gt: cutoff } });
  else if (outcome) where.outcome = outcome;
  if (cursor) constraints.push({ OR: [
    { createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } },
  ] });
  if (constraints.length) where.AND = constraints;
  const rows = await withTenant(orgId, async () => prisma.mcpAuditEvent.findMany({ where, take: limit + 1,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }));
  const items = rows.slice(0, limit).map(row => publicEvent(row, cutoff));
  const last = items.at(-1);
  const nextCursor = rows.length > limit && last
    ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id })).toString('base64url') : null;
  return { items, nextCursor };
}

export async function detailWorkspaceMcpAudit(orgId: string, actorRestriction: string | undefined, traceId: string) {
  if (!isUuid(traceId)) return null;
  const row = await withTenant(orgId, async () => prisma.mcpAuditEvent.findFirst({ where: {
    orgId, actorId: actorRestriction, traceId, createdAt: { gte: new Date(Date.now() - retainedMs) },
  } }));
  return row ? publicEvent(row, new Date(Date.now() - pendingMs)) : null;
}

export async function readWorkspaceMcpTrace(orgId: string, actorRestriction: string | undefined, traceId: string) {
  const event = await detailWorkspaceMcpAudit(orgId, actorRestriction, traceId);
  if (!event) return [];
  const { toolAttemptId } = event.details;
  if (event.source !== 'stdio' || !event.actorId || !toolAttemptId) return [event];

  const window = 15 * 60_000;
  const timestamp = event.createdAt.getTime();
  const now = Date.now();
  const siblings = await withTenant(orgId, () => prisma.mcpAuditEvent.findMany({
    where: {
      orgId, actorId: event.actorId, source: 'stdio', traceId: { not: traceId },
      details: { path: ['toolAttemptId'], equals: toolAttemptId },
      createdAt: { gte: new Date(Math.max(now - retainedMs, timestamp - window)), lte: new Date(timestamp + window) },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 29,
  }));
  const cutoff = new Date(now - pendingMs);
  return [event, ...siblings.map(row => publicEvent(row, cutoff))];
}

export function pruneWorkspaceMcpAudit(orgId: string) {
  return withTenant(orgId, () => tenantTransaction(async tx => {
    const createdAt = { lt: new Date(Date.now() - retainedMs) };
    const rows = await tx.mcpAuditEvent.findMany({ where: { orgId, createdAt }, take: pruneBatch,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true } });
    if (!rows.length) return 0;
    const result = await tx.mcpAuditEvent.deleteMany({ where: { orgId, createdAt, id: { in: rows.map(row => row.id) } } });
    return result.count;
  }, { maxWait: 2000, timeout: 5000 }));
}

export async function pruneExpiredWorkspaceMcpAudits(shouldStop: () => boolean = () => false) {
  const cutoff = new Date(Date.now() - retainedMs);
  // Bypass tenant scope only to discover organizations with expired events. Deletion stays tenant-scoped.
  const organizations = await runSystemQuery(() => tenantTransaction(tx => tx.$queryRaw<{ orgId: string }[]>`
    SELECT org_id AS "orgId"
    FROM (
      SELECT org_id, created_at FROM mcp_audit_events
      WHERE created_at < ${cutoff} ORDER BY created_at LIMIT 1000
    ) expired
    GROUP BY org_id ORDER BY MIN(created_at) LIMIT 20
  `, { maxWait: 2000, timeout: 5000 }));
  let deleted = 0;
  for (const { orgId } of organizations) {
    if (shouldStop()) break;
    try {
      deleted += await pruneWorkspaceMcpAudit(orgId);
    } catch {
      logger.warn('[mcp] Audit retention failed for a workspace', { orgId });
    }
  }
  return deleted;
}

export function mountWorkspaceMcpAuditRetention(app: FastifyInstance) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<unknown> | undefined;
  let stopping = false;
  app.addHook('onReady', async () => {
    timer = setInterval(() => {
      if (!pending) pending = pruneExpiredWorkspaceMcpAudits(() => stopping)
        .catch(() => logger.warn('[mcp] Audit retention scan failed'))
        .finally(() => { pending = undefined; });
    }, 15 * 60 * 1000).unref();
  });
  app.addHook('onClose', async () => {
    stopping = true;
    clearInterval(timer);
    await pending;
  });
}

const domainStates: Record<string, FinalOutcome> = {
  accepted: 'accepted', pending: 'accepted', queued: 'accepted', running: 'accepted', dispatching: 'accepted',
  proposed: 'accepted', in_progress: 'accepted', unknown: 'unknown', unconfirmed: 'unknown', busy: 'unknown',
  interrupted: 'unknown', denied: 'denied', blocked: 'denied', not_found: 'denied', partial: 'partial', failed: 'failed',
  error: 'failed', rejected: 'failed', conflict: 'failed', requires_web: 'failed', unconfigured: 'failed',
  success: 'success', ok: 'success', complete: 'success', completed: 'success', delivered: 'success',
};

function responseItem(value: unknown, fallback: FinalOutcome = 'success'): AuditItem {
  const payload = object(value);
  const operation = object(payload.operation);
  const scan = object(payload.scan);
  const message = object(payload.message);
  const metadata = object(payload.metadata ?? message.metadata);
  const candidate = payload.operationId ?? metadata.mcpOperationId ?? operation.operationId ?? scan.id;
  const operationId = isUuid(candidate) ? candidate : undefined;
  const requestState = payload.requestStatus === 'existing' ? operation.status ?? 'unknown' : payload.requestStatus;
  const status = metadata.sendStatus ??
    requestState ?? operation.status ?? scan.state ?? payload.status;
  if (status === 'approved' && operationId) return { outcome: 'accepted', operationId };
  const outcome = typeof status === 'string' && Object.hasOwn(domainStates, status) ? domainStates[status]
    : payload.ok === false ? 'failed'
      : payload.ok === true || payload.success === true || payload.zaloMsgId || message.zaloMsgId ? 'success'
        : operationId ? 'unknown' : fallback;
  return { outcome, ...(operationId && { operationId }) };
}

export function classifyWorkspaceMcpOutcome(status: number, value: unknown, mutating: boolean): {
  outcome: FinalOutcome; reason?: string; details: AuditDetails;
} {
  const details: AuditDetails = { httpStatus: status };
  if ([401, 403, 404].includes(status)) return { outcome: 'denied', reason: 'resource_denied', details };
  const payload = object(value);
  if (status === 409 && payload.code === 'MCP_WRITE_OUTCOME_UNKNOWN') {
    if (isUuid(payload.operationId)) details.operationId = payload.operationId;
    return { outcome: 'unknown', reason: 'completion_unconfirmed', details };
  }
  if (status === 409 && payload.code === 'MCP_WRITE_IN_PROGRESS') {
    if (isUuid(payload.operationId)) details.operationId = payload.operationId;
    return { outcome: 'accepted', details };
  }
  if (status >= 400) return { outcome: mutating && status >= 500 ? 'unknown' : 'failed', reason: 'rest_failed', details };
  if (!mutating) return { outcome: status === 202 ? 'accepted' : 'success', details };
  const { outcome, operationId } = responseItem(payload);
  if (operationId) details.operationId = operationId;
  if (Array.isArray(payload.results) && payload.results.length) {
    details.items = payload.results.slice(0, 50).map(item => responseItem(item, 'unknown'));
    const outcomes = new Set(details.items.map(item => item.outcome));
    return { outcome: outcomes.size > 1 ? 'partial' : details.items[0].outcome, details };
  }
  const errors = object(payload.group).errorMembers;
  if (Array.isArray(errors) && errors.length) return { outcome: 'partial', details };
  if (typeof payload.failed === 'number' && payload.failed > 0 && typeof payload.forwarded === 'number') {
    return { outcome: payload.forwarded > 0 ? 'partial' : 'failed', details };
  }
  return { outcome: status === 202 && outcome === 'success' ? 'accepted' : outcome, details };
}
