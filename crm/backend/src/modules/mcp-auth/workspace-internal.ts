import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { isChatbotMcpWritesEnabled, isMcpInternalEnabled } from '../../config/features.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import type { ModelTool } from '../ai/providers/openai-compat.js';
import { loadCurrentPrincipal, type PrincipalClaim } from '../auth/current-principal.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { internalToolPolicy as catalog, internalMcpTools, type InternalRule } from './internal-tool-policy.js';
import { issueCredential, mcpTraceId, restSecrets, type Operation } from './credential.js';
import { getMcpOperation } from './operation-policy.js';
import { writeWorkspaceMcpAudit } from './workspace-audit.js';
import { authorizeMcpDispatch } from './workspace-policy.js';

type LocalTool = { name: string; description?: string; inputSchema: ModelTool['function']['parameters'] };
type Registry = {
  tools: LocalTool[];
  call(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }>;
  close(): Promise<void>;
};
type LocalRuntime = {
  openInternalMcp(tools: string[], authorize: (op: Operation) => Promise<Record<string, string>>, inject: typeof fetch): Promise<Registry>;
};
const currentAttempt = new AsyncLocalStorage<string>();
const clientId = 'workspace-assistant';

function hasToolGrants(rule: InternalRule, actor: PrincipalClaim) {
  const scope = { orgId: actor.orgId };
  return withTenant(actor.orgId, async () => {
    if (!await userHasGrant(actor.id, rule.resource, rule.action, scope)) return false;
    return !rule.additionalGrant || await userHasGrant(actor.id, rule.resource, rule.additionalGrant, scope);
  }, { userId: actor.id });
}

export async function openWorkspaceMcp(
  app: FastifyInstance, actor: PrincipalClaim, runId: string, selected: string[], allowWrites: boolean,
) {
  if (!isMcpInternalEnabled() || !actor.sid || actor.tv === undefined) return null;
  const principal = { orgId: actor.orgId, actorId: actor.id, tv: actor.tv, sid: actor.sid, source: 'internal' as const };
  if (await authorizeMcpDispatch(principal, false)) return null;
  const tools = await Promise.all(internalMcpTools.filter(name => selected.includes(name)).map(async name => {
    const rule: InternalRule = catalog[name];
    if (name === 'send_message' && !app.workspaceMcpWriteGuard) return null;
    if (rule.write && (!allowWrites || !isChatbotMcpWritesEnabled())) return null;
    return await hasToolGrants(rule, actor) ? name : null;
  }));
  const allowed = tools.filter(name => name !== null);
  if (!allowed.length) return null;

  const runtimeFile = ['../../../../mcp/src/internal.ts', '../../../mcp/src/internal.ts']
    .map(path => new URL(path, import.meta.url)).find(path => existsSync(path));
  if (!runtimeFile) throw new Error('Workspace MCP runtime is unavailable.');
  const { openInternalMcp } = await import(runtimeFile.href) as LocalRuntime;
  const registry = await openInternalMcp(allowed, async operation => {
    const tool = operation.tool as keyof typeof catalog | undefined;
    const rule = getMcpOperation(operation);
    if (!tool || !allowed.includes(tool) || !rule || !await hasToolGrants(catalog[tool], actor)) {
      throw new Error('scope_revoked');
    }
    const operationPath = `${rule.method} ${rule.path}`;
    const toolOperation = catalog[tool].operation;
    const permitted = tool === 'get_crm_report'
      ? operationPath.startsWith(toolOperation) && rule.scope === 'crm:read'
      : operationPath === toolOperation;
    if (!permitted) throw new Error('scope_revoked');
    const identity = await loadCurrentPrincipal(actor);
    if (!identity) throw new Error('scope_revoked');
    const credential = issueCredential(restSecrets.key, { ...identity, sid: actor.sid }, operation, 'internal', clientId, {
      scope: rule.scope, tool, traceId: currentAttempt.getStore(),
    });
    return { 'x-zalocrm-mcp-credential': credential, 'x-zalocrm-mcp-bridge': restSecrets.peer };
  }, async (input, options) => {
    const url = new URL(String(input));
    if (url.origin !== 'http://127.0.0.1' || options?.signal?.aborted ||
        (options?.body != null && typeof options.body !== 'string')) throw new Error('Unsupported workspace request.');
    const method = options?.method ?? 'GET';
    if (method !== 'GET' && method !== 'POST') throw new Error('Unsupported workspace request method.');
    const headers = Object.fromEntries(new Headers(options?.headers));
    const reply = await app.inject({ url: url.pathname + url.search, method, headers,
      ...(typeof options?.body === 'string' && { payload: options.body }) });
    return new Response(reply.statusCode === 204 ? null : reply.body, {
      status: reply.statusCode,
      headers: { 'content-type': String(reply.headers['content-type'] ?? 'application/json') },
    });
  });
  return {
    tools: registry.tools.map(({ name, description, inputSchema }) => {
      if (name !== 'send_message') return { name, schema: { type: 'function' as const, function: { name, description: description ?? '', parameters: inputSchema } } };
      return { name, schema: { type: 'function' as const, function: { name,
        description: 'Send a Zalo message now to the selected CRM conversation.',
        parameters: { type: 'object', properties: { conversationId: { type: 'string' }, content: { type: 'string' } },
          required: ['conversationId', 'content'], additionalProperties: false },
      } } };
    }),
    async call(name: string, args: Record<string, unknown>, invocationId: string) {
      const traceId = randomUUID();
      const event = { orgId: actor.orgId, actorId: actor.id, source: 'internal' as const, tool: name,
        clientId, traceId, details: { assistantRunId: runId } };
      const selectedTool = allowed.find(tool => tool === name);
      const denial = await authorizeMcpDispatch(principal, false) ??
        (!selectedTool || !await hasToolGrants(catalog[selectedTool], actor) ? 'MCP_ACCESS_DENIED' : null);
      if (denial) {
        await writeWorkspaceMcpAudit({ ...event, outcome: 'denied', reason: denial });
        throw new Error('scope_revoked');
      }
      await writeWorkspaceMcpAudit({ ...event, outcome: 'running' });
      const started = Date.now();
      let outcome: 'success' | 'failed' | 'unknown' = 'unknown';
      let operationId: string | undefined;
      try {
        const input = name === 'send_message' ? {
          conversationId: args.conversationId,
          content: args.content,
          echoId: createHash('sha256').update(runId + ':' + invocationId).digest('hex'),
        } : args;
        const response = await currentAttempt.run(traceId, () => registry.call(name, input));
        const output = response.structuredContent;
        if (response.isError || !output) {
          outcome = 'failed';
          throw new Error('tool_failed');
        }
        if (name === 'send_message') {
          const metadata = output.metadata as Record<string, unknown> | undefined;
          const id = output.operationId ?? metadata?.mcpOperationId;
          if (typeof id === 'string' && mcpTraceId.test(id)) operationId = id;
        }
        outcome = 'success';
        return { output, operationId, traceId };
      } finally {
        await writeWorkspaceMcpAudit({ ...event, phase: 'finish', outcome, durationMs: Date.now() - started,
          details: { ...event.details, operationId } }).catch(() => { /* Keep the start for reconciliation. */ });
      }
    },
    close: registry.close,
  };
}
