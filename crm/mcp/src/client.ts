import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export const id = z.string().regex(/^[\w:-]+$/).max(160);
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
};

type CrmAuthorization = string | ((operation: { method: string; url: string }) => Promise<Record<string, string>>);

export function createClient(base: string, authorization: CrmAuthorization) {
  const origin = new URL(base);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) {
    throw new Error('Set ZALOCRM_URL to the CRM base URL.');
  }
  if (typeof authorization === 'string' && !authorization.trim()) throw new Error('Set ZALOCRM_TOKEN to a CRM access token.');

  return async (path: string, { query, method, body }: Request = {}) => {
    const url = new URL(origin);
    url.pathname = origin.pathname.replace(/\/$/, '') + '/api/v1' + path;
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (typeof authorization === 'string') {
      headers.Authorization = 'Bearer ' + authorization;
      headers['X-ZaloCRM-MCP-Client'] = 'stdio';
    }
    else Object.assign(headers, await authorization({ method: method ?? 'GET', url: url.pathname + url.search }));
    const multipart = body instanceof FormData;
    if (body && !multipart) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, {
      method, headers, body: multipart ? body : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(multipart ? 120_000 : 30_000),
    }).catch(() => {
      throw new Error(method ? 'CRM request failed. Check its outcome before retrying.' : 'CRM is unreachable or the request timed out.');
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const code = typeof payload?.code === 'string' && /^[\w-]+$/.test(payload.code) ? ' (' + payload.code + ')' : '';
      const hint = response.status === 401 ? (typeof authorization === 'string'
        ? ' Renew the CRM access token and restart the MCP server.' : ' Reconnect your ZaloCRM account.') :
        method && response.status >= 500 ? ' Check its outcome before retrying.' : '';
      throw new Error('CRM returned HTTP ' + response.status + code + '.' + hint);
    }
    if (response.status === 204) return { ok: true };
    return response.json();
  };
}

export type CrmClient = ReturnType<typeof createClient>;

export const mcpScopes = ['crm:read', 'crm:write', 'group:admin', 'crm:admin'] as const;
export type McpScope = typeof mcpScopes[number];
export type ToolAuthorization = {
  scopes: ReadonlySet<string>;
  toolScopes: Map<string, McpScope>;
  resourceMetadata: string;
  uploadDirectory?: string;
  audit?: (tool: string, outcome: 'ok' | 'denied' | 'error') => void;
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
  if (authorization && name === 'send_attachments' && !authorization.uploadDirectory) return;
  authorization?.toolScopes.set(name, scope);
  const schema = z.object(inputSchema);
  server.registerTool<z.ZodObject<{}>, typeof schema>(name, {
    description, inputSchema: schema,
    annotations: { readOnlyHint: readOnly, destructiveHint: destructive },
    ...(authorization ? { _meta: { securitySchemes: [{ type: 'oauth2', scopes: [scope] }] } } : {}),
  }, async (input) => {
    if (authorization && !authorization.scopes.has(scope)) {
      authorization.audit?.(name, 'denied');
      return {
        isError: true,
        content: [{ type: 'text', text: 'This tool requires the ' + scope + ' scope.' }],
        _meta: { 'mcp/www_authenticate': [
          `Bearer resource_metadata="${authorization.resourceMetadata}", error="insufficient_scope", error_description="Tool scope required", scope="${scope}"`,
        ] },
      };
    }
    try {
      const output = await execute(input as z.output<z.ZodObject<S>>);
      authorization?.audit?.(name, 'ok');
      const result = output && typeof output === 'object' && !Array.isArray(output) ? output : { data: output };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
    } catch (error) {
      authorization?.audit?.(name, 'error');
      const message = error instanceof Error ? error.message : 'CRM request failed.';
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  });
}
