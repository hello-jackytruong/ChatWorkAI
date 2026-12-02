import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import type { FastifyInstance } from 'fastify';
import type { Configuration } from 'oidc-provider';
import {resolveRunGrant} from '../chatbot/engine/mcp.js';
import { config } from '../../config/index.js';
import { getRedis } from '../../shared/redis-client.js';
import { logger } from '../../shared/utils/logger.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { buildAccessPayload, login } from '../auth/auth-service.js';
import { issueCredential, mcpTraceId, restSecrets, type Operation } from './credential.js';
import { writeWorkspaceMcpAudit } from './workspace-audit.js';
import { createWorkspaceConnections } from './workspace-connections.js';
import { mcpWorkspaceDenial, readMcpWorkspacePolicy } from './workspace-policy.js';
import { mountMcpWorkspaceSettings } from './workspace-settings-routes.js';
import { isMcpOAuthEnabled, isMcpPatEnabled, isMcpPatIssuanceEnabled } from '../../config/features.js';
import { getMcpOperation } from './operation-policy.js';
import { createOAuthProvider, scopes, type CimdClient, type PilotClient } from './provider.js';
import { authenticateMcpPat, isMcpPatBearer } from './workspace-tokens.js';
import { patAllowsOperation } from './token-catalog.js';
import { mountMcpWorkspaceTokens } from './workspace-token-routes.js';
import { mountWorkspaceApprovalRuntime } from './approval-runtime.js';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error('Missing ' + name);
  return value;
}

function secret(name: string) {
  const value = required(name);
  if (value.length < 32) throw new Error(name + ' must have at least 32 characters');
  return value;
}

function publicUrl(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) {
    throw new Error('MCP requires HTTPS or a local loopback HTTP URL');
  }
  return url;
}

function loadCimdClients(): CimdClient[] {
  if (!process.env.MCP_OAUTH_CIMD_CLIENTS_JSON) return [];
  let clients: CimdClient[];
  try { clients = JSON.parse(process.env.MCP_OAUTH_CIMD_CLIENTS_JSON) as CimdClient[]; }
  catch { throw new Error('MCP_OAUTH_CIMD_CLIENTS_JSON must contain valid client policies'); }
  const https = (value: unknown) => {
    const url = typeof value === 'string' ? URL.parse(value) : null;
    return !!url && url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search;
  };
  if (!Array.isArray(clients) || clients.some((client) => !client || !https(client.clientId) ||
    typeof client.name !== 'string' || !client.name || !Array.isArray(client.redirectUris) ||
    !client.redirectUris.length || client.redirectUris.some((uri) => !https(uri)) ||
    (client.jwksUri !== undefined && !https(client.jwksUri))) ||
    new Set(clients.map((client) => client.clientId)).size !== clients.length) {
    throw new Error('Configure unique HTTPS clients and callbacks for OAuth CIMD');
  }
  return clients;
}

function loadClients() {
  let clients: PilotClient[];
  try { clients = JSON.parse(process.env.MCP_OAUTH_CLIENTS_JSON ?? '[]') as PilotClient[]; }
  catch { throw new Error('MCP_OAUTH_CLIENTS_JSON must contain valid client registrations'); }
  if (!Array.isArray(clients) || new Set(clients.map((client) => client?.client_id)).size !== clients.length) {
    throw new Error('Configure unique OAuth client registrations');
  }
  for (const client of clients) {
    if (!client || typeof client.client_id !== 'string' || !client.client_id ||
      !Array.isArray(client.grant_types) || !Array.isArray(client.redirect_uris)) {
      throw new Error('Invalid OAuth client registration');
    }
    const method = client.token_endpoint_auth_method;
    if (client.worker) {
      const worker = client.worker;
      if (client.redirect_uris.length || method !== 'client_secret_basic' || client.grant_types.length !== 1 ||
        client.grant_types[0] !== 'client_credentials' || !worker.orgId || !worker.userId ||
        !Array.isArray(worker.scopes) || !worker.scopes.length || worker.scopes.some((scope) => !scopes.includes(scope))) {
        throw new Error('Invalid OAuth workflow registration');
      }
    } else if (!client.redirect_uris.length || !['none', 'client_secret_basic', 'client_secret_post'].includes(method ?? '') ||
      !client.grant_types.includes('authorization_code') ||
      client.grant_types.some((grant) => grant !== 'authorization_code' && grant !== 'refresh_token')) {
      throw new Error('Invalid interactive OAuth registration');
    }
    if (method !== 'none' && (typeof client.client_secret !== 'string' || client.client_secret.length < 32)) {
      throw new Error('Confidential OAuth clients must use a strong client secret');
    }
  }
  return clients;
}

export function mountMcpRoutes(app: FastifyInstance, resource: URL, mcp: RequestListener, oauth?: RequestListener) {
  const mount = (urls: string[], handler: RequestListener) => {
    for (const url of urls) {
      app.all(url, {
        onRequest: (request, reply, done) => {
          reply.hijack();
          handler(request.raw, reply.raw);
          done();
        },
      }, (_request, reply) => reply.code(500).send());
    }
  };
  mount([resource.pathname, '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource' + resource.pathname], mcp);
  if (oauth) mount([
    '/.well-known/oauth-authorization-server', '/.well-known/openid-configuration',
    '/auth', '/auth/:uid', '/interaction/:uid', '/token', '/token/revocation', '/jwks', '/me',
    '/session/end', '/session/end/confirm',
  ], oauth);
}

type OAuthExchange = Awaited<ReturnType<ReturnType<typeof createOAuthProvider>['exchange']>>;
type PatExchange = Awaited<ReturnType<typeof authenticateMcpPat>>;

export function createRestExchange(exchange: (token: string) => Promise<OAuthExchange | PatExchange>) {
  return async (token: string, operation?: Operation, preflight = false) => {
    const rule = operation && getMcpOperation(operation);
    if (operation && !rule) throw new Error('Unsupported MCP REST operation');
    const auth = await exchange(token);
    if (!auth) return null;
    const { identity, scopes } = auth;
    const pat = 'tools' in auth;
    const actor = pat ? 'pat' : auth.actor;
    const clientId = pat ? 'pat' : auth.clientId;
    const chatbot = !pat && auth.chatbot;
    const connectionId = auth.connectionId;
    const generation = auth.generation;
    const approvalStatus = pat && auth.tools.includes('get_mcp_approval_status');
    const effectiveScopes = approvalStatus ? [...new Set([...scopes, 'crm:read'])] : scopes;
    const result = { scopes: effectiveScopes, actor, clientId, userId: identity.id, orgId: identity.orgId,
      connectionId, ...(chatbot && { chatbot: true }), ...(pat && { allowedTools: auth.tools }) };
    if (pat && 'denied' in auth && typeof auth.denied === 'string') return operation ? null : { ...result, denied: auth.denied };
    const denial = await mcpWorkspaceDenial(identity.orgId, identity.id);
    if (denial) {
      if (operation) return null;
      return { ...result, denied: denial === 'MCP_WORKSPACE_PAUSED' ? 'workspace_paused' : 'mcp_access_denied' };
    }
    if (!operation || !rule) return result;
    const canonical = rule.method + ' ' + rule.path;
    const statusOperation = canonical === 'GET /api/v1/mcp/approvals/:id';
    if ((statusOperation ? !effectiveScopes.length : !scopes.includes(rule.scope)) ||
        (chatbot && !rule.chatbot) || (pat && (statusOperation
          ? !approvalStatus || operation.tool !== 'get_mcp_approval_status'
          : !patAllowsOperation({
            ...auth, zaloAccountIds: auth.nickAccountsByTool.get(operation.tool ?? '') ?? [],
          }, canonical, operation.tool, operation.url)))) return null;
    if (preflight) return { ...result, operation: canonical };
    return { ...result, operation: canonical,
      crmToken: issueCredential(restSecrets.key, identity, operation, actor, clientId, {
        connectionId, generation, traceId: operation.traceId, scope: rule.scope, tool: operation.tool,
        ...(pat && { serviceToken: 'principalType' in auth && auth.principalType === 'service' }),
      }) };
  };
}

export function mountMcpStdioAuthorization(app: FastifyInstance) {
  app.post('/api/v1/mcp/stdio/authorize', {
    preHandler: authMiddleware,
  }, async (request, reply) => {
    const actor = request.user;
    if (actor.typ !== 'access' || !actor.sid || actor.tv === undefined || request.mcpProvenance) {
      return reply.code(401).send();
    }
    const operation = request.body as (Operation & { toolAttemptId?: unknown }) | undefined;
    const rule = operation && getMcpOperation(operation);
    const traceId = randomUUID();
    const toolAttemptId = typeof operation?.toolAttemptId === 'string' && mcpTraceId.test(operation.toolAttemptId)
      ? operation.toolAttemptId : undefined;
    const denial = await mcpWorkspaceDenial(actor.orgId, actor.id);
    if (denial || !rule || !operation) {
      await writeWorkspaceMcpAudit({
        orgId: actor.orgId, actorId: actor.id, source: 'stdio', traceId, outcome: 'denied',
        reason: denial ?? 'MCP_OPERATION_NOT_ALLOWED',
        operation: rule && rule.method + ' ' + rule.path,
        details: toolAttemptId ? { toolAttemptId } : undefined,
      });
      reply.header('X-ZaloCRM-Trace-Id', traceId);
      return reply.code(denial ? 403 : 400).send({ code: denial ?? 'MCP_OPERATION_NOT_ALLOWED' });
    }
    const credential = issueCredential(restSecrets.key, { ...actor, tv: actor.tv }, operation, 'stdio', 'stdio',
      { traceId, toolAttemptId, scope: rule.scope });
    reply.header('Cache-Control', 'no-store');
    return { credential };
  });
}

async function findWorkspaceIdentity(id: string) {
  try { return await buildAccessPayload(id, { requirePasswordSetup: true }); }
  catch (error) {
    if ((error as { statusCode?: number }).statusCode === 401) return null;
    throw error;
  }
}

function oauthSettings(issuer: URL, resource: URL) {
  const cookieKey = secret('MCP_OAUTH_COOKIE_KEY');
  if (cookieKey === config.jwtSecret || issuer.pathname !== '/' || resource.pathname !== '/mcp') {
    throw new Error('Use a separate OAuth cookie secret, a root issuer and the /mcp resource');
  }
  const clients = loadClients();
  const cimdClients = loadCimdClients();
  if (!clients.length && !cimdClients.length) throw new Error('Configure at least one MCP OAuth client');
  if (clients.some(({ client_id }) => cimdClients.some(({ clientId }) => clientId === client_id))) {
    throw new Error('Use unique client identifiers across OAuth registration methods');
  }
  let jwks: NonNullable<Configuration['jwks']>;
  try { jwks = JSON.parse(required('MCP_OAUTH_JWKS_JSON')) as typeof jwks; }
  catch { throw new Error('MCP_OAUTH_JWKS_JSON must contain a private signing JWKS'); }
  if (!jwks?.keys?.length) throw new Error('MCP_OAUTH_JWKS_JSON requires a persistent signing key');
  return { issuer: issuer.origin, resource: resource.href, clients, cimdClients, cookieKey, jwks };
}

async function loadMcpHttpRuntime() {
  const runtime = ['../../../mcp/src/http.ts', '../../../../mcp/src/http.ts']
    .map((path) => new URL(path, import.meta.url)).find((path) => existsSync(path));
  if (!runtime) throw new Error('MCP HTTP runtime was not installed');
  return await import(runtime.href);
}

export async function registerMcpAuth(app: FastifyInstance, oauthEnabled = isMcpOAuthEnabled()) {
  const issuer = publicUrl(oauthEnabled && process.env.MCP_OAUTH_ISSUER || config.appUrl);
  const resource = publicUrl(process.env.MCP_RESOURCE_URL || new URL('/mcp', issuer).href);
  if (resource.pathname !== '/mcp') throw new Error('Use /mcp for the MCP resource');
  const oauth = oauthEnabled ? oauthSettings(issuer, resource) : undefined;
  const { createMcpHttpHandler } = await loadMcpHttpRuntime();

  let service: ReturnType<typeof createOAuthProvider> | undefined;
  let http: RequestListener | undefined;
  let redisConnection: Awaited<ReturnType<typeof getRedis>> = null;
  let providerRedis: Awaited<ReturnType<typeof getRedis>> = null;
  const isReady = () => !!http && redisConnection?.status === 'ready';
  const connections = createWorkspaceConnections({
    findIdentity: findWorkspaceIdentity,
    isEnabled: async orgId => (await readMcpWorkspacePolicy(orgId)).enabled,
    canUseMcp: identity => withTenant(identity.orgId, () =>
      userHasGrant(identity.id, 'mcp', 'access', { orgId: identity.orgId })),
    getSource: requestedIssuer => isReady() && requestedIssuer === issuer.origin ? service?.oauthStore : undefined,
  });
  async function initialize() {
    const redis = await getRedis();
    redisConnection = redis;
    if (!redis) return;
    if (!http || providerRedis !== redis) {
      const candidate = oauth && createOAuthProvider({
        ...oauth, redis, authenticate: login, findIdentity: findWorkspaceIdentity, connections,
      });
      http = createMcpHttpHandler({
        resource: resource.href, issuer: oauth?.issuer,
        crmUrl: `http://127.0.0.1:${config.port}`, bridgeSecret: restSecrets.peer,
        uploadRoot: process.env.MCP_UPLOAD_ROOT,
        allowedOrigins: process.env.MCP_ALLOWED_ORIGINS?.split(',').map((origin) => origin.trim()),
        exchange: createRestExchange(async token => {
          if (isMcpPatBearer(token)) return isMcpPatEnabled() ? authenticateMcpPat(token) : null;
          return await candidate?.exchange(token) ?? null;
        }),
        chatbotGrant: resolveRunGrant, approvalStatus: true,
        audit: (event: object) => logger.info('mcp_tool_call', event),
        workspaceAudit: writeWorkspaceMcpAudit,
      });
      service = candidate;
      providerRedis = redis;
    }
    return { service, http };
  }

  function availableHandler(kind: 'oauth' | 'mcp'): RequestListener {
    return (request, response) => {
      const unavailable = () => {
        if (response.headersSent) return response.end();
        response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify({ error: 'mcp_service_unavailable' }));
      };
      void initialize().then(current => {
        const handler = kind === 'oauth' ? current?.service?.handle : current?.http;
        if (handler) handler(request, response);
        else unavailable();
      }).catch(unavailable);
    };
  }

  await initialize();
  mountMcpRoutes(app, resource, availableHandler('mcp'), oauth ? availableHandler('oauth') : undefined);
  mountMcpWorkspaceSettings(app, connections, () => isReady() ? 'available' : 'unavailable', resource.href);
  let cursor = '0';
  let nextScan = 0;
  let nextCleanup = 0;
  let reconciling = false;
  const timer = setInterval(() => {
    const now = Date.now();
    if (reconciling || (nextScan > now && nextCleanup > now)) return;
    reconciling = true;
    void (async () => {
      const current = (await initialize())?.service;
      if (!current) return;
      if (nextCleanup <= now) {
        nextCleanup = now + 30_000;
        await connections.retryCleanup(issuer.origin).catch(() => logger.warn('[mcp] OAuth cleanup unavailable'));
      }
      if (nextScan <= now) {
        cursor = await current.reconcileConnections(cursor);
        if (cursor === '0') nextScan = now + 60_000;
      }
    })().catch(() => logger.warn('[mcp] OAuth connection reconciliation unavailable'))
      .finally(() => { reconciling = false; });
  }, 3000);
  timer.unref();
  app.addHook('onClose', async () => { clearInterval(timer); });
  logger.info('[mcp] HTTP routes mounted on CRM server');
}

export async function registerMcpWorkspaceRuntime(app: FastifyInstance) {
  mountMcpWorkspaceTokens(app, {
    patEnabled: isMcpPatEnabled, issuanceEnabled: isMcpPatIssuanceEnabled,
    async attachmentAvailable(userId) {
      if (!process.env.MCP_UPLOAD_ROOT) return false;
      const { privateUploadDirectory } = await loadMcpHttpRuntime();
      return !!await privateUploadDirectory(process.env.MCP_UPLOAD_ROOT, userId);
    },
  });
  mountWorkspaceApprovalRuntime(app);
  if (isMcpOAuthEnabled() || isMcpPatEnabled()) return registerMcpAuth(app);
  const connections = createWorkspaceConnections({
    findIdentity: findWorkspaceIdentity,
    isEnabled: async orgId => (await readMcpWorkspacePolicy(orgId)).enabled,
    canUseMcp: identity => withTenant(identity.orgId, () =>
      userHasGrant(identity.id, 'mcp', 'access', { orgId: identity.orgId })),
    getSource: () => undefined,
  });
  mountMcpWorkspaceSettings(app, connections, () => 'disabled');
}
