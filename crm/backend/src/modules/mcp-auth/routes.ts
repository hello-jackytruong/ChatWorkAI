import { existsSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import type { FastifyInstance } from 'fastify';
import type { Configuration } from 'oidc-provider';
import {resolveRunGrant} from '../chatbot/engine/mcp.js';
import { config } from '../../config/index.js';
import { getRedis } from '../../shared/redis-client.js';
import { logger } from '../../shared/utils/logger.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { buildAccessPayload, login } from '../auth/auth-service.js';
import { issueCredential, restSecrets, type Operation } from './credential.js';
import { getMcpOperation } from './operation-policy.js';
import { createOAuthProvider, scopes, type CimdClient, type PilotClient } from './provider.js';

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

export function mountMcpRoutes(app: FastifyInstance, resource: URL, mcp: RequestListener, oauth: RequestListener) {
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
  mount([
    '/.well-known/oauth-authorization-server', '/.well-known/openid-configuration',
    '/auth', '/auth/:uid', '/interaction/:uid', '/token', '/token/revocation', '/jwks', '/me',
    '/session/end', '/session/end/confirm',
  ], oauth);
}

export function createRestExchange(exchange: ReturnType<typeof createOAuthProvider>['exchange']) {
  return async (token: string, operation?: Operation) => {
    const rule = operation && getMcpOperation(operation);
    if (operation && !rule) throw new Error('Unsupported MCP REST operation');
    const auth = await exchange(token);
    if (!auth || !await withTenant(auth.identity.orgId, () => userHasGrant(auth.identity.id, 'mcp', 'access'))) return null;
    const { identity, scopes, actor, clientId } = auth;
    if (rule && (!scopes.includes(rule.scope) || (auth.chatbot && !rule.chatbot))) return null;
    return {
      scopes, actor, clientId, ...(auth.chatbot ? {chatbot:true} : {}), userId: identity.id, orgId: identity.orgId,
      ...(operation && { crmToken: issueCredential(restSecrets.key, identity, operation, actor, clientId) }),
    };
  };
}

export function mountMcpStdioAuthorization(app: FastifyInstance) {
  app.post('/api/v1/mcp/stdio/authorize', {
    preHandler: [authMiddleware, requireGrant('mcp', 'access')],
  }, async (request, reply) => {
    const actor = request.user;
    if (actor.typ !== 'access' || !actor.sid || actor.tv === undefined) return reply.code(401).send();
    const operation = request.body as Operation;
    if (!getMcpOperation(operation)) return reply.code(400).send({ code: 'MCP_OPERATION_NOT_ALLOWED' });
    const credential = issueCredential(restSecrets.key, { ...actor, tv: actor.tv }, operation, 'stdio', 'stdio');
    reply.header('Cache-Control', 'no-store');
    logger.info('mcp_stdio_authorized', { userId: actor.id, orgId: actor.orgId, method: operation.method });
    return { credential };
  });
}

export async function registerMcpAuth(app: FastifyInstance) {
  const issuer = publicUrl(process.env.MCP_OAUTH_ISSUER || config.appUrl);
  const resource = publicUrl(process.env.MCP_RESOURCE_URL || new URL('/mcp', issuer).href);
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
  const redis = await getRedis();
  if (!redis) throw new Error('MCP OAuth requires Redis');

  const service = createOAuthProvider({
    issuer: issuer.origin,
    resource: resource.href,
    clients,
    cimdClients,
    cookieKey,
    jwks,
    redis,
    authenticate: login,
    findIdentity: async (id) => {
      try { return await buildAccessPayload(id, { requirePasswordSetup: true }); }
      catch (error) {
        if ((error as { statusCode?: number }).statusCode === 401) return null;
        throw error;
      }
    },
  });
  // Resolve the shared MCP runtime from the app image or the sibling repo package.
  const runtime = ['../../../mcp/src/http.ts', '../../../../mcp/src/http.ts']
    .map((path) => new URL(path, import.meta.url)).find((path) => existsSync(path));
  if (!runtime) throw new Error('MCP HTTP runtime was not installed');
  const { createMcpHttpHandler } = await import(runtime.href);
  const mcp: RequestListener = createMcpHttpHandler({
    resource: resource.href, issuer: issuer.origin,
    crmUrl: `http://127.0.0.1:${config.port}`, bridgeSecret: restSecrets.peer,
    uploadRoot: process.env.MCP_UPLOAD_ROOT,
    allowedOrigins: process.env.MCP_ALLOWED_ORIGINS?.split(',').map((origin) => origin.trim()),
    exchange: createRestExchange(service.exchange),
    chatbotGrant:resolveRunGrant,
    audit: (event: object) => logger.info('mcp_tool_call', event),
  });
  mountMcpRoutes(app, resource, mcp, service.handle);
  logger.info('[mcp-oauth] OAuth and MCP routes mounted on CRM HTTP server');
}
