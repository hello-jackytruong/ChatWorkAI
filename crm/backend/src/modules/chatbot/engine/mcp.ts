import { botTools } from './connected-tools.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { config } from '../../../config/index.js';
import { isChatbotMcpWritesEnabled, isMcpOAuthEnabled } from '../../../config/features.js';
import { prisma, tenantTransaction } from '../../../shared/database/prisma-client.js';
import { withTenant } from '../../../shared/tenant/tenant-context.js';
import { hasZaloAccess } from '../../zalo/zalo-access-middleware.js';
import { userHasGrant } from '../../rbac/permission-group-service.js';
import { assertContactEditable } from '../../contacts/contact-scope.js';
import { checkAssistantEvidence, getAssistantRevision, getAssistant } from '../catalog/service.js';
import { getRun } from './store.js';
import { actorHasGrants } from '../channel-context.js';
import { authorizeMcpDispatch, mcpWorkspaceDenial } from '../../mcp-auth/workspace-policy.js';
import { loadBot, scopedSql } from '../store.js';
import { visibleTools, validArgs } from './tools.js';
import type { RunInput } from './store.js';

type Auth = {
  clientId?: string;
  orgId?: string;
  userId?: string;
  actor?: string;
  scopes: string[];
  chatbot?: boolean;
};
type Client = (path: string, opts: { method: 'POST'; body: Record<string, string> }) => Promise<unknown>;
type Registration = {
  client_id: string;
  client_secret: string;
  worker?: { orgId: string; userId: string; scopes: string[]; chatbot?: boolean };
};
type Grant = { runId: string; i: RunInput; allowed: string[]; clientId: string; expires: number };
const active = new Map<string, Grant>();
function registration(i: Pick<RunInput, 'orgId' | 'principalId'>): Registration | undefined {
  if (!isMcpOAuthEnabled()) return;
  let clients: Registration[];
  try {
    const configured: unknown = JSON.parse(process.env.MCP_OAUTH_CLIENTS_JSON ?? '[]');
    clients = Array.isArray(configured) ? configured : [];
  } catch {
    return;
  }
  return clients.find(
    (c) =>
      c?.worker?.chatbot === true &&
      Array.isArray(c.worker.scopes) &&
      c.worker.orgId === i.orgId &&
      c.worker.userId === i.principalId &&
      c.worker.scopes.includes('crm:write'),
  );
}
async function contactFor(i: RunInput, runId: string) {
  const run = await getRun(i.orgId, runId);
  if (
    !run ||
    run.decision !== 'running' ||
    run.principalId !== i.principalId ||
    run.assistantId !== i.assistantId ||
    run.accountId !== i.accountId ||
    run.threadId !== i.threadId ||
    run.botId !== i.botId ||
    run.botRevision !== i.botRevision ||
    run.permission !== i.permission ||
    run.mode !== i.mode ||
    run.kind !== i.kind ||
    !run.revisionId ||
    !(await checkAssistantEvidence(i.orgId, i.assistantId, run.revisionId))
  )
    return null;
  if (
    i.kind === 'customer' &&
    (await getAssistant(i.orgId, i.assistantId)).publishedRevisionId !== run.revisionId
  )
    return null;
  const bot = i.botId ? await loadBot(scopedSql, i.orgId, i.botId) : null;
  if (
    !bot ||
    bot.revision !== i.botRevision ||
    bot.assistantId !== i.assistantId ||
    !bot.accountIds.includes(i.accountId ?? '') ||
    (i.kind === 'customer' && (!bot.enabled || bot.principalId !== i.principalId))
  )
    return null;
  if (!i.threadId || !i.accountId || !i.botId || !(await i.recheck?.())) return null;
  const user = await prisma.user.findFirst({
    where: { orgId: i.orgId, id: i.principalId, isActive: true },
    select: { role: true },
  });
  if (
    !user ||
    !await actorHasGrants(scopedSql, i.orgId, i.principalId, [
      ['mcp', 'access'], ['contact', 'edit'], ['conversation', 'access'],
    ]) ||
    !(await hasZaloAccess({
      userId: i.principalId,
      orgId: i.orgId,
      zaloAccountId: i.accountId,
      role: user.role,
      minPermission: 'chat',
    }))
  )
    return null;
  const conv = await prisma.conversation.findFirst({
    where: {
      id: i.threadId,
      orgId: i.orgId,
      zaloAccountId: i.accountId,
      deletedAt: null,
      threadType: 'user',
      isVirtual: false,
      zaloAccount: { archivedAt: null, privacyMode: 'sub' },
    },
    select: { contactId: true },
  });
  if (!conv?.contactId) return null;
  try {
    await assertContactEditable({
      orgId: i.orgId, userId: i.principalId, legacyRole: user.role, contactId: conv.contactId,
    });
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 403) return null;
    throw error;
  }
  return conv.contactId;
}
async function canUseCrmTool(i: RunInput, tool: string) {
  if (tool === 'add_contact_note') return true; // contactFor checks contact.edit and write scope.
  return tool === 'create_appointment' && await userHasGrant(i.principalId, 'appointment', 'create');
}
export async function resolveRunGrant(key: string, auth: Auth) {
  const g = active.get(key);
  if (
    !g ||
    g.expires <= Date.now() ||
    !auth.chatbot ||
    auth.actor !== 'worker' ||
    g.clientId !== auth.clientId ||
    registration(g.i)?.client_id !== g.clientId ||
    auth.orgId !== g.i.orgId ||
    auth.userId !== g.i.principalId ||
    !auth.scopes.includes('crm:write')
  )
    return null;
  const i = g.i;
  if (await mcpWorkspaceDenial(i.orgId, i.principalId) || !(await withTenant(i.orgId, () => contactFor(i, g.runId)))) return null;
  return {
    assistantRunId: g.runId,
    tools: (await Promise.all(g.allowed.map(async (tool) => await canUseCrmTool(i, tool) ? tool : null))).filter(tool => tool !== null),
    execute: (tool: string, args: Record<string, string>, client: Client) =>
      withTenant(i.orgId, async () => {
        if (
          active.get(key) !== g ||
          Date.now() >= g.expires ||
          !g.allowed.includes(tool) ||
          registration(i)?.client_id !== g.clientId ||
          !await canUseCrmTool(i, tool) ||
          !validArgs(tool, args)
        )
          throw new Error('grant_denied');
        const contactId = await contactFor(i, g.runId);
        if (!contactId) throw new Error('scope_revoked');
        const live = i.kind === 'customer' && i.mode === 'auto';
        if (live && !isChatbotMcpWritesEnabled())
          throw new Error('writes_disabled');
        const id = randomUUID();
        const status = live ? 'dispatching' : 'proposed';
        const claimed = await tenantTransaction(async (tx) => {
          if (await authorizeMcpDispatch({ orgId: i.orgId, actorId: i.principalId, source: 'worker' })) {
            throw new Error('scope_revoked');
          }
          const activeRun = await tx.$queryRaw<
            { id: string }[]
          >`SELECT id FROM chatbot_runs WHERE org_id=${i.orgId}
        AND id=${g.runId} AND decision='running' FOR UPDATE`;
          if (!activeRun.length) return 0;
          return tx.$executeRaw`INSERT INTO chatbot_operations(id,org_id,run_id,tool,status,detail,contact_id)
      VALUES(${id},${i.orgId},${g.runId},${tool},${status},${JSON.stringify(args)}::jsonb,${contactId}) ON CONFLICT(org_id,run_id,tool) DO NOTHING`;
        });
        if (!claimed) throw new Error('operation_already_claimed');
        if (!live) return { operationId: id, status };
        let outcome = 'unknown';
        try {
          if (!isChatbotMcpWritesEnabled() || registration(i)?.client_id !== g.clientId ||
              !await canUseCrmTool(i, tool) || !(await contactFor(i, g.runId))) {
            outcome = 'denied';
            throw new Error('scope_revoked');
          }
          if (tool === 'add_contact_note')
            await client('/contacts/' + encodeURIComponent(contactId) + '/notes', {
              method: 'POST',
              body: { body: args.body },
            });
          else if (tool === 'create_appointment')
            await client('/appointments', { method: 'POST', body: { ...args, contactId } });
          else throw new Error('unclassified_tool');
          outcome = 'ok';
        } finally {
          await tenantTransaction(
            (tx) =>
              tx.$executeRaw`UPDATE chatbot_operations SET status=${outcome} WHERE org_id=${i.orgId} AND id=${id}`,
          );
        }
        return { operationId: id, status: outcome };
      }),
  };
}

export async function openToolGrant(i: RunInput, runId: string, allowlist: string[]) {
  if (
    !['write', 'full'].includes(i.permission ?? '') ||
    !i.threadId ||
    i.kind === 'replay' ||
    i.kind === 'owner'
  )
    return null;
  const client = registration(i);
  if (!client || await mcpWorkspaceDenial(i.orgId, i.principalId) || !(await contactFor(i, runId))) return null;
  const run = await getRun(i.orgId, runId);
  const revision = await getAssistantRevision(i.orgId, i.assistantId, run.revisionId!);
  const candidates = visibleTools(
    i.permission!,
    allowlist.filter((t) => botTools(i.botConfig, revision.toolAllowlist).includes(t)),
    ['add_contact_note', 'create_appointment'],
  ).filter((n) => !n.endsWith('document') && !n.endsWith('documents'));
  const tools = (await Promise.all(candidates.map(async (tool) => await canUseCrmTool(i, tool) ? tool : null)))
    .filter(tool => tool !== null);
  if (!tools.length) return null;
  const issuer = new URL(process.env.MCP_OAUTH_ISSUER || config.appUrl);
  const resource = new URL(process.env.MCP_RESOURCE_URL || '/mcp', issuer).href;
  const key = randomBytes(32).toString('hex');
  let token = '',
    until = 0;
  const grant = { runId, i, allowed: tools, clientId: client.client_id, expires: Date.now() + 150000 };
  active.set(key, grant);
  async function rpc(method: string, params: object) {
    if (until <= Date.now()) {
      const r = await fetch(new URL('/token', issuer), {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
        headers: {
          Authorization:
            'Basic ' +
            Buffer.from(
              encodeURIComponent(client!.client_id) + ':' + encodeURIComponent(client!.client_secret),
            ).toString('base64'),
        },
        body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'crm:write', resource }),
      });
      if (!r.ok) throw new Error('worker_token_denied');
      const data = (await r.json()) as { access_token: string; expires_in: number };
      token = data.access_token;
      until = Date.now() + Math.min(120, Math.max(0, data.expires_in - 5)) * 1000;
    }
    const r = await fetch(resource, {
      method: 'POST',
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token,
        'X-ZaloCRM-Run-Grant': key,
        'MCP-Protocol-Version': '2025-03-26',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
    });
    if (!r.ok) throw new Error('mcp_unavailable');
    const data = (await r.json()) as {
      error?: object;
      result?: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] };
    };
    if (data.error || data.result?.isError || !data.result) throw new Error('mcp_tool_failed');
    return data.result;
  }
  try {
    const names = (await rpc('tools/list', {})).tools?.map((t) => t.name) ?? [];
    return {
      tools: tools.filter((n) => names.includes(n)),
      call: async (name: string, args: Record<string, string>) => {
        const res = await rpc('tools/call', { name, arguments: args });
        return JSON.parse(res.content?.[0].text ?? '{}') as { operationId: string; status: string };
      },
      close: () => active.delete(key),
    };
  } catch {
    active.delete(key);
    return null;
  }
}
