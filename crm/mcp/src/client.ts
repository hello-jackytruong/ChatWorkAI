import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export const id = z.string().regex(/^[\w:-]+$/).max(160);
export const optionalIdempotencyKey = id.optional().describe('Use a unique key for each intended action. Reuse the same key and inputs when retrying.');
export const page = {
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(100).default(20),
};
export const segment = encodeURIComponent;
type Query = Record<string, string | number | boolean | undefined>;
type Request = {
  query?: Query;
  method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: Record<string, unknown> | FormData;
  idempotencyKey?: string;
  readOnly?: true;
};

export type CrmOperation = { method: string; url: string; traceId?: string; tool?: string };
type CrmAuthorization = string | ((operation: CrmOperation, recordOperation: (name?: string) => void) => Promise<Record<string, string>>);

type Outcome = 'denied' | 'accepted' | 'success' | 'failed' | 'unknown' | 'partial';
type AuditItem = { outcome: Outcome; operationId?: string; operation?: string; httpStatus?: number };
type Result = AuditItem & { reason?: string; items?: AuditItem[] };
type RestResult = Result & { mutating: boolean };
export type McpToolAttempt = {
  traceId: string;
  tool?: string;
  rest: RestResult[];
  executed?: boolean;
  result?: Result;
};
export class CrmAuthorizationDenied extends Error {}
export const mcpToolAttempt = new AsyncLocalStorage<McpToolAttempt>();

export function createToolAttempt(tool?: string): McpToolAttempt {
  return { traceId: randomUUID(), tool, rest: [] };
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object'
  ? value as Record<string, unknown> : {};
const domainStates: Record<string, Outcome> = {
  accepted: 'accepted', pending: 'accepted', queued: 'accepted', running: 'accepted', dispatching: 'accepted',
  proposed: 'accepted', in_progress: 'accepted', unknown: 'unknown', unconfirmed: 'unknown', busy: 'unknown',
  interrupted: 'unknown', denied: 'denied', blocked: 'denied', not_found: 'denied', partial: 'partial', failed: 'failed',
  error: 'failed', rejected: 'failed', conflict: 'failed', requires_web: 'failed', unconfigured: 'failed',
  success: 'success', ok: 'success', complete: 'success', completed: 'success', delivered: 'success',
};

function domainItem(value: unknown): AuditItem | undefined {
  const payload = object(value);
  const operation = object(payload.operation);
  const scan = object(payload.scan);
  const rawId = payload.operationId ?? operation.operationId ?? scan.id;
  const operationId = typeof rawId === 'string' && uuid.test(rawId) ? rawId : undefined;
  const requestState = payload.requestStatus === 'existing' ? operation.status ?? 'unknown' : payload.requestStatus;
  const status = object(payload.metadata).sendStatus ?? object(object(payload.message).metadata).sendStatus ??
    requestState ?? operation.status ?? scan.state ?? payload.status;
  if (typeof status === 'string' && Object.hasOwn(domainStates, status)) return { outcome: domainStates[status], operationId };
  if (payload.ok === false) return { outcome: 'failed', operationId };
  if (payload.ok === true) return { outcome: 'success', operationId };
  return operationId ? { outcome: 'unknown', operationId } : undefined;
}

function domainOutcome(value: unknown): Result | undefined {
  const payload = object(value);
  if (Array.isArray(payload.results) && payload.results.length) {
    const items = payload.results.slice(0, 50).map(item => domainItem(item) ?? { outcome: 'unknown' as const });
    const outcomes = new Set(items.map(item => item.outcome));
    return { outcome: outcomes.size > 1 ? 'partial' : items[0].outcome, items };
  }
  if (Array.isArray(object(payload.group).errorMembers) && (object(payload.group).errorMembers as unknown[]).length) {
    return { outcome: 'partial' };
  }
  if (typeof payload.failed === 'number' && payload.failed > 0 && typeof payload.forwarded === 'number') {
    return { outcome: payload.forwarded > 0 ? 'partial' : 'failed' };
  }
  return domainItem(payload);
}

export function toolAuditResult(attempt: McpToolAttempt, isError: boolean) {
  const writes = attempt.rest.filter(result => result.mutating);
  const observations = writes.length ? writes : attempt.rest;
  const single = observations[0];
  const outcomes = new Set(observations.map(result => result.outcome));
  const outcome = outcomes.size > 1 ? 'partial' : single?.outcome;
  const final = attempt.result ?? (isError && !attempt.executed ? { outcome: 'failed' as const, reason: 'validation_failed' } : undefined);
  const selected = (final?.outcome === 'success' && outcome && outcome !== 'success') ||
    (observations.length > 1 && final?.items) ? undefined : final;
  const operationId = selected?.operationId ?? (observations.length === 1 ? single?.operationId : undefined);
  return {
    outcome: selected?.outcome ?? outcome ?? 'success',
    reason: selected?.reason ?? (observations.length === 1 ? single?.reason : undefined),
    operation: observations.length === 1 ? single?.operation : undefined,
    details: {
      operationId,
      httpStatus: observations.length === 1 ? single?.httpStatus : undefined,
      items: observations.length > 1 ? observations.slice(0, 50).map(({ outcome, operationId, operation, httpStatus }) => ({
        outcome, operationId, operation, httpStatus,
      })) : selected?.items ?? single?.items,
    },
  };
}

export async function executeMcpTool<T>(name: string, execute: () => Promise<T>, mutating: boolean) {
  const current = mcpToolAttempt.getStore();
  const attempt = current ?? createToolAttempt(name);
  attempt.executed = true;
  return mcpToolAttempt.run(attempt, async () => {
    try {
      const result = await execute();
      if (current && mutating) attempt.result = domainOutcome(result);
      return result;
    } catch (error) {
      if (current) {
        const observations = attempt.rest;
        if (observations.length === 0) {
          const reason = error instanceof CrmAuthorizationDenied ? 'authorization_changed'
            : error instanceof Error && ['grant_denied', 'scope_revoked', 'writes_disabled'].includes(error.message)
              ? 'run_grant_denied' : 'tool_failed';
          attempt.result = { outcome: reason === 'tool_failed' ? 'failed' : 'denied', reason };
        } else if (observations.every(observation => observation.outcome === 'success')) {
          attempt.result = { outcome: mutating ? 'unknown' : 'failed', reason: 'tool_failed' };
        }
      }
      throw error;
    }
  });
}

export function createClient(
  base: string, authorization: CrmAuthorization, fetcher = fetch,
  preflight?: (operation: CrmOperation) => Promise<void>,
) {
  const origin = new URL(base);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) {
    throw new Error('Set ZALOCRM_URL to the CRM base URL.');
  }
  if (typeof authorization === 'string' && !authorization.trim()) throw new Error('Set ZALOCRM_TOKEN to a CRM access token.');

  const crmUrl = (path: string, query: Query = {}) => {
    const url = new URL(origin);
    url.pathname = origin.pathname.replace(/\/$/, '') + '/api/v1' + path;
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  };

  const call = async (path: string, { query, method, body, idempotencyKey, readOnly }: Request = {}) => {
    const url = crmUrl(path, query);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (method && idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const attempt = mcpToolAttempt.getStore();
    const mutating = method !== undefined && !readOnly;
    const observation: RestResult = { mutating, outcome: 'unknown' };
    attempt?.rest.push(observation);
    if (typeof authorization === 'string') {
      headers.Authorization = 'Bearer ' + authorization;
      headers['X-ZaloCRM-MCP-Client'] = 'stdio';
    } else {
      try {
        Object.assign(headers, await authorization({ method: method ?? 'GET', url: url.pathname + url.search,
          ...(attempt && { traceId: attempt.traceId, tool: attempt.tool }) }, name => { observation.operation = name; }));
      } catch (error) {
        if (error instanceof CrmAuthorizationDenied) Object.assign(observation, { outcome: 'denied', reason: 'authorization_changed' });
        else Object.assign(observation, { outcome: 'failed', reason: 'authorization_unavailable' });
        throw error;
      }
    }
    const multipart = body instanceof FormData;
    if (body && !multipart) headers['Content-Type'] = 'application/json';
    const response = await fetcher(url, {
      method, headers, body: multipart ? body : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(multipart ? 120_000 : 30_000),
    }).catch(() => {
      Object.assign(observation, { outcome: mutating ? 'unknown' : 'failed', reason: 'rest_unavailable' });
      throw new Error(mutating ? 'CRM request failed. Check its outcome before retrying.' : 'CRM is unreachable or the request timed out.');
    });
    observation.httpStatus = response.status;
    const receiptId = response.headers.get('x-mcp-operation-id');
    if (!response.ok) {
      const denied = [401, 403, 404].includes(response.status);
      Object.assign(observation, { outcome: denied ? 'denied' : mutating && response.status >= 500 ? 'unknown' : 'failed',
        reason: denied ? 'resource_denied' : 'rest_failed' });
      const payload = await response.json().catch(() => null);
      const code = typeof payload?.code === 'string' && /^[\w-]+$/.test(payload.code) ? ' (' + payload.code + ')' : '';
      const outcomeUnknown = payload?.code === 'MCP_WRITE_OUTCOME_UNKNOWN';
      const writeConflict = outcomeUnknown || payload?.code === 'MCP_WRITE_IN_PROGRESS';
      if (mutating && response.status === 409 && writeConflict) {
        observation.outcome = outcomeUnknown ? 'unknown' : 'accepted';
        observation.reason = outcomeUnknown ? 'completion_unconfirmed' : undefined;
        if (typeof payload.operationId === 'string' && uuid.test(payload.operationId)) observation.operationId = payload.operationId;
      }
      const hint = response.status === 401 ? (typeof authorization === 'string'
        ? ' Renew the CRM access token and restart the MCP server.' : ' Reconnect your ZaloCRM account.') :
        mutating && (response.status >= 500 || outcomeUnknown) ? ' Check its outcome before retrying.' : '';
      const operation = observation.operationId ? ' Operation ID ' + observation.operationId + '.' : '';
      throw new Error('CRM returned HTTP ' + response.status + code + '.' + operation + hint);
    }
    if (response.status === 204) {
      observation.outcome = 'success';
      return { ok: true };
    }
    const result = await response.json().catch(error => {
      Object.assign(observation, { outcome: mutating ? 'unknown' : 'failed', reason: 'rest_failed' });
      throw error;
    });
    const effect = (mutating && domainOutcome(result)) || { outcome: 'success' as const };
    Object.assign(observation, effect, response.status === 202 && effect.outcome === 'success' ? { outcome: 'accepted' } : undefined);
    if (mutating && receiptId && uuid.test(receiptId)) observation.operationId ??= receiptId;
    return result;
  };
  return Object.assign(call, preflight ? {
    preflight: async (path: string, { method, query }: Pick<Request, 'method' | 'query'> = {}) => {
      const url = crmUrl(path, query);
      const attempt = mcpToolAttempt.getStore();
      await preflight({ method: method ?? 'GET', url: url.pathname + url.search,
        ...(attempt && { traceId: attempt.traceId, tool: attempt.tool }) });
    },
  } : {});
}

export type CrmClient = ReturnType<typeof createClient>;

export const mcpScopes = ['crm:read', 'crm:write', 'group:admin', 'crm:admin'] as const;
export type McpScope = typeof mcpScopes[number];
export type ToolAuthorization = {
  scopes: ReadonlySet<string>;
  toolScopes: Map<string, McpScope>;
  resourceMetadata: string;
  uploadDirectory?: string;
  allowedTools?: ReadonlySet<string>;
  oauth?: boolean;
};
const toolAuthorization = new WeakMap<McpServer, ToolAuthorization>();
export function setToolAuthorization(server: McpServer, authorization: ToolAuthorization) {
  toolAuthorization.set(server, authorization);
}

const groupAdminTools = new Set([
  'create_group', 'add_group_members', 'remove_group_members', 'add_group_deputy', 'remove_group_deputy',
  'transfer_group_ownership', 'rename_group', 'get_group_invite_link', 'set_group_invite_link_enabled',
  'list_pending_group_members', 'review_pending_group_members', 'list_blocked_group_members',
  'block_group_member', 'unblock_group_member', 'update_group_settings', 'create_group_poll', 'lock_group_poll',
]);

export function tool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  description: string,
  inputSchema: S,
  execute: (input: z.output<z.ZodObject<S>>) => Promise<unknown>,
  readOnly = true,
  destructive = false,
  requiredScope?: McpScope,
) {
  const authorization = toolAuthorization.get(server);
  const scope = requiredScope ?? (groupAdminTools.has(name) ? 'group:admin' : readOnly ? 'crm:read' : 'crm:write');
  if (authorization?.allowedTools && !authorization.allowedTools.has(name)) return;
  if (authorization && name === 'send_attachments' && !authorization.uploadDirectory) return;
  authorization?.toolScopes.set(name, scope);
  const schema = z.object(inputSchema);
  server.registerTool<z.ZodObject<{}>, typeof schema>(name, {
    description, inputSchema: schema,
    annotations: { readOnlyHint: readOnly, destructiveHint: destructive },
    ...(authorization && authorization.oauth !== false ? { _meta: { securitySchemes: [{ type: 'oauth2', scopes: [scope] }] } } : {}),
  }, async (input) => {
    if (authorization && !authorization.scopes.has(scope)) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'This tool requires the ' + scope + ' scope.' }],
        _meta: { 'mcp/www_authenticate': [
          `Bearer resource_metadata="${authorization.resourceMetadata}", error="insufficient_scope", error_description="Tool scope required", scope="${scope}"`,
        ] },
      };
    }
    try {
      const output = await executeMcpTool(name, () => execute(input as z.output<z.ZodObject<S>>), !readOnly);
      const result = output && typeof output === 'object' && !Array.isArray(output) ? output : { data: output };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'CRM request failed.';
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  });
}
