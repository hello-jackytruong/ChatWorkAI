import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createClient, createToolAttempt, CrmAuthorizationDenied, mcpScopes, mcpToolAttempt, toolAuditResult,
  type CrmOperation, type McpScope, type McpToolAttempt } from './client.ts';
import {chatbotServer,type ChatbotGrant} from './chatbot.ts';
import { createMcpServer } from './server.ts';

export type Operation = CrmOperation;
export type ExchangeResult = {
  scopes: string[];
  userId?: string;
  orgId?: string;
  actor?: 'human' | 'worker' | 'pat';
  clientId?: string;
  connectionId?: string;
  crmToken?: string;
  operation?: string;
  denied?: string;
  chatbot?:boolean;
  allowedTools?: string[];
};
type AuditResult = ReturnType<typeof toolAuditResult>;
type WorkspaceAudit = Partial<Pick<AuditResult, 'operation' | 'reason'>> & {
  orgId: string;
  actorId?: string;
  clientId?: string;
  connectionId?: string;
  tool?: string;
  source: 'oauth' | 'worker' | 'pat';
  traceId: string;
  phase?: 'finish';
  outcome: AuditResult['outcome'] | 'running';
  durationMs?: number;
  details?: Partial<AuditResult['details']> & { assistantRunId?: string };
};
type Options = {
  resource: string;
  issuer?: string;
  crmUrl: string;
  exchange: (token: string, operation?: Operation, preflight?: boolean) => Promise<ExchangeResult | null>;
  uploadRoot?: string;
  bridgeSecret: string;
  chatbotGrant?:(secret:string,auth:ExchangeResult)=>Promise<ChatbotGrant|null>;
  audit?: (event: Pick<ExchangeResult, 'actor' | 'userId' | 'orgId' | 'clientId' | 'connectionId'> & {
    tool: string; outcome: string; traceId: string;
  }) => void;
  workspaceAudit?: (event: WorkspaceAudit) => Promise<unknown>;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  approvalStatus?: boolean;
};

function toolCall(message: unknown): { id: string | number; name?: string } | undefined {
  if (!message || typeof message !== 'object') return;
  const rpc = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: { name?: unknown } };
  if (rpc.jsonrpc !== '2.0' || rpc.method !== 'tools/call' || (typeof rpc.id !== 'string' && typeof rpc.id !== 'number')) return;
  return { id: rpc.id, name: typeof rpc.params?.name === 'string' ? rpc.params.name : undefined };
}

function auditWriter(options: Options, auth: ExchangeResult, assistantRunId?: string) {
  async function write(attempt: McpToolAttempt, event: Pick<WorkspaceAudit, 'outcome' | 'reason' | 'operation' | 'phase' | 'details' | 'durationMs'>) {
    if (!auth.orgId || !options.workspaceAudit) return;
    const source = auth.actor === 'pat' ? 'pat' : auth.actor === 'worker' ? 'worker' : 'oauth';
    await options.workspaceAudit({ orgId: auth.orgId, actorId: auth.userId, source,
      clientId: auth.clientId, connectionId: auth.connectionId, tool: attempt.tool, traceId: attempt.traceId,
      ...event, details: { ...event.details, assistantRunId } });
  }

  function infrastructure(attempt: McpToolAttempt, outcome: string) {
    options.audit?.({ tool: attempt.tool ?? 'unknown_tool', outcome, actor: auth.actor,
      userId: auth.userId, orgId: auth.orgId, clientId: auth.clientId, connectionId: auth.connectionId, traceId: attempt.traceId });
  }

  return { write, infrastructure };
}

function instrumentToolCalls(transport: StreamableHTTPServerTransport, audit: ReturnType<typeof auditWriter>,
  knownTool: (name: string) => boolean, requestOpen: () => boolean, restricted: boolean) {
  const receive = transport.onmessage;
  const send = transport.send.bind(transport);
  const pending = new Map<string | number, { attempt: McpToolAttempt; startedAt: number }>();
  transport.onmessage = (message, extra) => {
    const call = toolCall(message);
    if (!call) return receive?.(message, extra);
    const attempt = createToolAttempt(call.name && knownTool(call.name) ? call.name : undefined);
    const startedAt = performance.now();
    void audit.write(attempt, { outcome: 'running' }).then(async () => {
      if (!requestOpen()) {
        await audit.write(attempt, { outcome: 'failed', phase: 'finish', reason: 'client_disconnected',
          durationMs: Math.round(performance.now() - startedAt) });
        return;
      }
      if (restricted && call.name && !attempt.tool) attempt.result = { outcome: 'denied', reason: 'run_grant_denied' };
      pending.set(call.id, { attempt, startedAt });
      mcpToolAttempt.run(attempt, () => receive?.(message, extra));
    }, async () => {
      audit.infrastructure(attempt, 'audit_start_unavailable');
      await send({ jsonrpc: '2.0', id: call.id, error: {
        code: -32603, message: 'MCP audit is unavailable.', data: { traceId: attempt.traceId },
      } });
    }).catch(() => audit.infrastructure(attempt, 'unknown'));
  };
  transport.send = async (message, options) => {
    if (('result' in message || 'error' in message) && 'id' in message && message.id != null) {
      const entry = pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        const { attempt, startedAt } = entry;
        const isError = 'error' in message || ('result' in message && message.result.isError === true);
        const result = toolAuditResult(attempt, isError);
        try {
          await audit.write(attempt, { ...result, phase: 'finish', durationMs: Math.round(performance.now() - startedAt) });
        } catch {
          audit.infrastructure(attempt, 'audit_finish_unavailable');
        }
        audit.infrastructure(attempt, result.outcome === 'success' ? 'ok' : result.outcome === 'failed' ? 'error' : result.outcome);
        if ('result' in message) {
          message.result._meta = { ...message.result._meta, 'zalocrm/traceId': attempt.traceId };
        } else if ('error' in message && message.error.data === undefined) {
          message.error.data = { traceId: attempt.traceId };
        }
      }
    }
    await send(message, options);
  };
}

function respond(res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

export async function privateUploadDirectory(root: string | undefined, userId: string | undefined) {
  if (!root || !userId || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(userId)) return undefined;
  try {
    const parent = await realpath(root);
    const expected = join(parent, userId);
    const directory = await realpath(expected);
    if (directory === expected && dirname(directory) === parent && (await stat(directory)).isDirectory()) return directory;
  } catch { /* No upload directory provisioned for this identity. */ }
  return undefined;
}

async function readJson(req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      req.resume();
      respond(res, 413, { error: 'payload_too_large' }, { Connection: 'close' });
      return null;
    }
    chunks.push(chunk);
  }
  try { return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }; }
  catch {
    respond(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return null;
  }
}

export function createMcpHttpHandler(options: Options) {
  const resource = new URL(options.resource);
  const metadataPath = '/.well-known/oauth-protected-resource' + resource.pathname;
  const resourceMetadata = new URL(metadataPath, resource).href;
  const challenge = `Bearer resource_metadata="${resourceMetadata}"`;
  const readChallenge = challenge + ', scope="crm:read"';
  async function route(req: IncomingMessage, res: ServerResponse) {
    const host = req.headers.host ?? '';
    const allowed = host === resource.host || /^127\.0\.0\.1(?::\d+)?$/.test(host) || options.allowedHosts?.includes(host);
    if (!allowed || (req.headers.origin && req.headers.origin !== resource.origin && !options.allowedOrigins?.includes(req.headers.origin))) {
      return respond(res, 403, { error: 'invalid_origin_or_host' });
    }
    const path = req.url?.split('?')[0];
    const isMetadata = path === metadataPath || path === '/.well-known/oauth-protected-resource';
    if (path !== resource.pathname && !isMetadata) return respond(res, 404, { error: 'not_found' });
    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, X-ZaloCRM-Trace-Id');
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': isMetadata ? 'GET' : 'POST',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
        });
        return res.end();
      }
    }
    if (req.method === 'GET' && isMetadata) {
      return respond(res, 200, {
        resource: resource.href,
        ...(options.issuer && { authorization_servers: [options.issuer] }),
        scopes_supported: mcpScopes,
        bearer_methods_supported: ['header'],
      });
    }
    if (isMetadata) return respond(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
    if (req.method !== 'POST') return respond(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
    const token = /^Bearer ([A-Za-z0-9._~+/=-]{1,4096})$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token) return respond(res, 401, { error: 'authentication_required' }, { 'WWW-Authenticate': readChallenge });
    const auth = await options.exchange(token);
    if (!auth) return respond(res, 401, { error: 'invalid_token' }, { 'WWW-Authenticate': readChallenge + ', error="invalid_token"' });
    const header=req.headers['x-zalocrm-run-grant'];
    const restricted=auth.chatbot || header!==undefined;
    const grant=!auth.denied && restricted && auth.chatbot && typeof header==='string' ? await options.chatbotGrant?.(header,auth) : null;
    const audit = auditWriter(options, auth, grant?.assistantRunId);
    const caller = auth;
    function checkDelegation(delegated: ExchangeResult | null) {
      if (!delegated || delegated.denied || delegated.userId !== caller.userId || delegated.orgId !== caller.orgId ||
        (caller.actor === 'pat' && delegated.connectionId !== caller.connectionId) ||
        caller.scopes.some((scope) => !delegated.scopes.includes(scope))) {
        throw new CrmAuthorizationDenied('CRM authorization changed. Reconnect your ZaloCRM account.');
      }
    }
    const crm = createClient(options.crmUrl, async (operation, recordOperation) => {
      const delegated = await options.exchange(token, operation);
      recordOperation(delegated?.operation);
      checkDelegation(delegated);
      if (!delegated?.crmToken) throw new CrmAuthorizationDenied('CRM authorization changed. Reconnect your ZaloCRM account.');
      return { 'X-ZaloCRM-MCP-Credential': delegated.crmToken, 'X-ZaloCRM-MCP-Bridge': options.bridgeSecret };
    }, undefined, auth.actor === 'pat' ? async (operation: Operation) => {
      checkDelegation(await options.exchange(token, operation, true));
    } : undefined);
    const toolScopes = new Map<string, McpScope>();
    const scopes = new Set(auth.scopes);
    const server = grant ? chatbotServer(grant,crm) : createMcpServer(crm, {
      scopes, toolScopes, resourceMetadata,
      allowedTools: auth.allowedTools && new Set(auth.allowedTools), oauth: auth.actor !== 'pat',
      uploadDirectory: auth.denied ? undefined : await privateUploadDirectory(options.uploadRoot, auth.userId),
    }, options.approvalStatus);
    res.once('close', () => { void server.close().catch(() => {}); });
    const knownTool = (name: string) => grant ? grant.tools.includes(name) : toolScopes.has(name);
    const recordDenied = async (call: { name?: string }, reason: string) => {
      const attempt = createToolAttempt(call.name && knownTool(call.name) ? call.name : undefined);
      try {
        await audit.write(attempt, { outcome: 'denied', reason });
      } catch {
        audit.infrastructure(attempt, 'audit_denied_unavailable');
      }
      audit.infrastructure(attempt, 'denied');
      return attempt.traceId;
    };
    let body: unknown;
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json') {
      const parsed = await readJson(req, res);
      if (!parsed) return;
      body = parsed.value;
    }
    const messages = Array.isArray(body) ? body : [body];
    const calls = messages.map(toolCall).filter(call => call !== undefined);
    const denyCalls = async (reason: string) => {
      for (const call of calls) {
        const traceId = await recordDenied(call, reason);
        if (calls.length === 1) res.setHeader('X-ZaloCRM-Trace-Id', traceId);
      }
    };
    if (auth.denied || (restricted && !grant)) {
      await denyCalls(auth.denied ?? 'run_grant_denied');
      if (auth.denied) {
        const code = auth.denied === 'workspace_paused' ? 'MCP_WORKSPACE_PAUSED'
          : auth.denied === 'connection_revoked' ? 'MCP_CONNECTION_REVOKED' : 'MCP_ACCESS_DENIED';
        return respond(res, 403, { error: auth.denied, code });
      }
      return respond(res, 403, { error: 'run_grant_denied' });
    }
    if (calls.length) {
      const requestIds = new Set<unknown>();
      for (const message of messages) {
        if (!message || typeof message !== 'object' || !('id' in message)) continue;
        if (requestIds.has(message.id)) return respond(res, 400, { error: 'duplicate_request_id' });
        requestIds.add(message.id);
      }
      if (auth.allowedTools && calls.some(call => !call.name || !auth.allowedTools!.includes(call.name))) {
        await denyCalls('tool_not_allowed');
        return respond(res, 403, { error: 'tool_not_allowed', code: 'MCP_TOOL_NOT_ALLOWED' });
      }
      const missing = new Set<McpScope>();
      for (const call of calls) {
        const scope = call.name && toolScopes.get(call.name);
        if (scope && !scopes.has(scope)) missing.add(scope);
      }
      if (missing.size) {
        await denyCalls('insufficient_scope');
        const needed = mcpScopes.filter((scope) => scopes.has(scope) || missing.has(scope)).join(' ');
        const authError = challenge + `, error="insufficient_scope", scope="${needed}"`;
        return respond(res, 403, { error: 'insufficient_scope', scope: needed }, { 'WWW-Authenticate': authError });
      }
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    instrumentToolCalls(transport, audit, knownTool, () => !res.destroyed && !res.writableEnded, !!grant);
    await transport.handleRequest(req, res, body);
  }
  return (req: IncomingMessage, res: ServerResponse) => {
    void route(req, res).catch(() => {
      if (!res.headersSent) respond(res, 503, { error: 'mcp_service_unavailable' });
      else if (!res.writableEnded) res.end();
    });
  };
}

export function createMcpHttpServer(options: Options) {
  return createServer(createMcpHttpHandler(options));
}
