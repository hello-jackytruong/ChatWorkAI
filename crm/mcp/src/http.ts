import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createClient, mcpScopes, type McpScope } from './client.ts';
import {chatbotServer,type ChatbotGrant} from './chatbot.ts';
import { createMcpServer } from './server.ts';

export type Operation = { method: string; url: string };
export type ExchangeResult = {
  scopes: string[];
  userId?: string;
  orgId?: string;
  actor?: 'human' | 'worker';
  clientId?: string;
  crmToken?: string;
  chatbot?:boolean;
};
type Options = {
  resource: string;
  issuer: string;
  crmUrl: string;
  exchange: (token: string, operation?: Operation) => Promise<ExchangeResult | null>;
  uploadRoot?: string;
  bridgeSecret: string;
  chatbotGrant?:(secret:string,auth:ExchangeResult)=>Promise<ChatbotGrant|null>;
  audit?: (event: Omit<ExchangeResult, 'scopes' | 'crmToken'> & { tool: string; outcome: string }) => void;
  allowedHosts?: string[];
  allowedOrigins?: string[];
};

function respond(res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function privateUploadDirectory(root: string | undefined, userId: string | undefined) {
  if (!root || !userId || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(userId)) return undefined;
  try {
    const parent = await realpath(root);
    const expected = join(parent, userId);
    const directory = await realpath(expected);
    if (directory === expected && dirname(directory) === parent) return directory;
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
      res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate');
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
        authorization_servers: [options.issuer],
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
    const grant=restricted && auth.chatbot && typeof header==='string' ? await options.chatbotGrant?.(header,auth) : null;
    if(restricted && !grant) return respond(res,403,{error:'run_grant_denied'});
    const crm = createClient(options.crmUrl, async (operation) => {
      const delegated = await options.exchange(token, operation);
      if (!delegated?.crmToken || delegated.userId !== auth.userId || delegated.orgId !== auth.orgId ||
        auth.scopes.some((scope) => !delegated.scopes.includes(scope))) {
        throw new Error('CRM authorization changed. Reconnect your ZaloCRM account.');
      }
      return { 'X-ZaloCRM-MCP-Credential': delegated.crmToken, 'X-ZaloCRM-MCP-Bridge': options.bridgeSecret };
    });
    const toolScopes = new Map<string, McpScope>();
    const scopes = new Set(auth.scopes);
    const audit = options.audit && ((tool: string, outcome: string) => options.audit?.({
      tool, outcome, actor: auth.actor, userId: auth.userId, orgId: auth.orgId, clientId: auth.clientId,
    }));
    const server = grant ? chatbotServer(grant,crm) : createMcpServer(crm, {
      scopes, toolScopes, audit, resourceMetadata,
      uploadDirectory: await privateUploadDirectory(options.uploadRoot, auth.userId),
    });
    res.once('close', () => { void server.close().catch(() => {}); });
    let body: unknown;
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json') {
      const parsed = await readJson(req, res);
      if (!parsed) return;
      body = parsed.value;
      const missing = new Set<McpScope>();
      for (const rpc of Array.isArray(body) ? body : [body]) {
        const name = rpc?.method === 'tools/call' ? rpc.params?.name : undefined;
        const scope = typeof name === 'string' ? toolScopes.get(name) : undefined;
        if (scope && !scopes.has(scope)) {
          audit?.(name, 'denied');
          missing.add(scope);
        }
      }
      if (missing.size) {
        const needed = mcpScopes.filter((scope) => scopes.has(scope) || missing.has(scope)).join(' ');
        const authError = challenge + `, error="insufficient_scope", scope="${needed}"`;
        return respond(res, 403, { error: 'insufficient_scope', scope: needed }, { 'WWW-Authenticate': authError });
      }
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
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
