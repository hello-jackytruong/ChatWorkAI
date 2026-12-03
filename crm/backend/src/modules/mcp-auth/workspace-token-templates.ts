import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma, type TxClient } from '../../shared/database/prisma-client.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { AdministrationError, requireCurrentGrant, withAdministration,
  type AdministrationPrincipal } from '../rbac/administration-policy.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { patToolGroups } from './token-catalog.js';
import { mcpTraceId } from './credential.js';
import type { McpScope } from './provider.js';
import { writeWorkspaceMcpAudit } from './workspace-audit.js';
import { lockMcpWorkspace } from './workspace-policy.js';

type TemplateSelection = {
  groupIds: string[];
  includeTools: string[];
  excludeTools: string[];
  requiredTools: string[];
};
export type TokenTemplateDraft = TemplateSelection & { name: string; description: string };
export type TokenTemplateChange = { expectedVersion: number } &
  ({ archived: true } | { draft: Partial<TokenTemplateDraft> });
type TokenTemplate = TokenTemplateDraft & { id: string; version: number; source: 'builtin' | 'workspace' };
type GroupBoundary = { scope: McpScope; nickBound: boolean };
type BuiltinTemplate = Omit<TokenTemplate, 'source' | 'groupIds' | 'excludeTools'> & {
  groups: Readonly<Record<string, GroupBoundary>>;
};

const workspaceRead: GroupBoundary = { scope: 'crm:read', nickBound: false };
const nickRead: GroupBoundary = { scope: 'crm:read', nickBound: true };
const customerSupportGroups = { crm_search: workspaceRead, inbox_read: nickRead };
const customerSupportTools = ['search_contacts', 'list_appointments', 'list_conversations', 'list_conversation_messages'];
const builtins: readonly BuiltinTemplate[] = [
  { id: 'customer-support-read', name: 'CSKH chỉ đọc', description: 'Tra cứu khách hàng, lịch hẹn và đọc hội thoại.',
    version: 1, groups: customerSupportGroups, includeTools: [], requiredTools: customerSupportTools },
  { id: 'customer-support-reply', name: 'CSKH trả lời', description: 'Tra cứu thông tin, đọc hội thoại và gửi tin nhắn.',
    version: 1, groups: customerSupportGroups, includeTools: ['send_message'],
    requiredTools: [...customerSupportTools, 'send_message'] },
  { id: 'crm-reporting', name: 'Báo cáo CRM', description: 'Đọc, chạy và xuất báo cáo CRM.',
    version: 1, groups: { reports_read: workspaceRead }, includeTools: [],
    requiredTools: ['list_saved_reports', 'run_saved_report'] },
  { id: 'zalo-nick-operations', name: 'Vận hành nick Zalo', description: 'Đọc thông tin, kiểm tra sức khỏe và đồng bộ nick Zalo.',
    version: 1, groups: { zalo_nicks_read: nickRead, zalo_nicks_status: nickRead, zalo_health_summary: nickRead,
      zalo_nicks_sync: { scope: 'crm:write', nickBound: true } }, includeTools: [],
    requiredTools: ['list_zalo_accounts', 'get_zalo_health_summary', 'sync_zalo_nicks'] },
];

const publicFields = { id: true, name: true, description: true, version: true, groupIds: true,
  includeTools: true, excludeTools: true, requiredTools: true } as const satisfies Prisma.McpTokenTemplateSelect;

function reject(status: number, code: string): never {
  throw new AdministrationError(status, code, code);
}

function selectionOf({ groupIds, includeTools, excludeTools, requiredTools }: TemplateSelection): TemplateSelection {
  return { groupIds, includeTools, excludeTools, requiredTools };
}

function builtinTemplate({ groups, ...template }: BuiltinTemplate): TokenTemplate {
  const groupIds = Object.keys(groups);
  // A dynamic group can grow, but a new category of permission requires a template revision.
  const excludeTools = patToolGroups.flatMap(group => {
    if (!Object.hasOwn(groups, group.id)) return [];
    const boundary = groups[group.id];
    return group.tools.filter(tool => tool.scope !== boundary.scope || Boolean(tool.nick) !== boundary.nickBound)
      .map(tool => tool.name);
  });
  return { ...template, groupIds, excludeTools, includeTools: [...template.includeTools],
    requiredTools: [...template.requiredTools], source: 'builtin' };
}

function workspaceTemplate(item: Omit<TokenTemplate, 'source'>): TokenTemplate {
  const { id, name, description, version } = item;
  return { id, name, description, version, ...selectionOf(item), source: 'workspace' };
}

export async function resolveTokenTemplate(tx: TxClient, orgId: string, templateId: string, templateVersion: number) {
  const builtin = builtins.find(item => item.id === templateId);
  if (builtin) {
    if (builtin.version !== templateVersion) reject(409, 'MCP_TOKEN_SELECTION_CHANGED');
    return selectionOf(builtinTemplate(builtin));
  }
  if (!mcpTraceId.test(templateId)) reject(404, 'MCP_TOKEN_TEMPLATE_NOT_FOUND');
  const item = await tx.mcpTokenTemplate.findFirst({ where: { orgId, id: templateId },
    select: { ...publicFields, archivedAt: true } });
  if (!item) reject(404, 'MCP_TOKEN_TEMPLATE_NOT_FOUND');
  if (item.archivedAt || item.version !== templateVersion) reject(409, 'MCP_TOKEN_SELECTION_CHANGED');
  return selectionOf(item);
}

export function listTokenTemplates({ id, orgId }: AdministrationPrincipal) {
  return withTenant(orgId, async () => {
    const has = (resource: 'mcp' | 'mcp_workspace' | 'mcp_token', action: 'access' | 'create' | 'edit') =>
      userHasGrant(id, resource, action, { orgId });
    const canManage = await has('mcp_workspace', 'access') && await has('mcp_workspace', 'edit');
    if (!canManage && !(await has('mcp_token', 'create') && await has('mcp', 'access'))) reject(403, 'RBAC_FORBIDDEN');
    const items = await prisma.mcpTokenTemplate.findMany({ where: { orgId, archivedAt: null },
      orderBy: [{ name: 'asc' }, { id: 'asc' }], select: publicFields });
    return [...builtins.map(builtinTemplate), ...items.map(workspaceTemplate)];
  }, { userId: id });
}

function validateSelection(input: TemplateSelection) {
  const { groupIds, includeTools, excludeTools, requiredTools } = input;
  const groups = patToolGroups.filter(group => groupIds.includes(group.id));
  const knownTools = new Set(patToolGroups.flatMap(group => group.tools.map(tool => tool.name)));
  if (groups.length !== groupIds.length || [...includeTools, ...excludeTools, ...requiredTools].some(name => !knownTools.has(name))) {
    reject(400, 'INVALID_MCP_TOKEN_TEMPLATE');
  }
  const allowed = new Set([...groups.flatMap(group => group.tools.map(tool => tool.name)), ...includeTools]);
  for (const name of excludeTools) allowed.delete(name);
  if (!allowed.size || requiredTools.some(name => !allowed.has(name))) reject(400, 'INVALID_MCP_TOKEN_TEMPLATE');
}

function templateData(draft: TokenTemplateDraft) {
  validateSelection(draft);
  return { ...draft, normalizedName: draft.name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim() };
}

function mutateTemplate<T>(principal: AdministrationPrincipal, mutate: (tx: TxClient) => Promise<T>) {
  return withTenant(principal.orgId, () => withAdministration(principal, [], async (tx, actor) => {
    await requireCurrentGrant(tx, actor, 'mcp_workspace', 'access');
    await requireCurrentGrant(tx, actor, 'mcp_workspace', 'edit');
    await lockMcpWorkspace(tx, actor.orgId);
    try {
      return await mutate(tx);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        reject(409, 'MCP_TOKEN_TEMPLATE_NAME_TAKEN');
      }
      throw error;
    }
  }), { userId: principal.id });
}

function auditTemplate(tx: TxClient, principal: AdministrationPrincipal, action: 'create' | 'update' | 'archive', resourceId: string) {
  return writeWorkspaceMcpAudit({ orgId: principal.orgId, actorId: principal.id, source: 'settings',
    outcome: 'success', operation: 'token_template_' + action, traceId: randomUUID(),
    details: { resourceType: 'token_template', resourceId } }, tx);
}

export function createTokenTemplate(principal: AdministrationPrincipal, draft: TokenTemplateDraft) {
  return mutateTemplate(principal, async tx => {
    const item = await tx.mcpTokenTemplate.create({
      data: { ...templateData(draft), orgId: principal.orgId, createdBy: principal.id, updatedBy: principal.id },
      select: publicFields,
    });
    await auditTemplate(tx, principal, 'create', item.id);
    return workspaceTemplate(item);
  });
}

export function changeTokenTemplate(principal: AdministrationPrincipal, id: string, change: TokenTemplateChange) {
  return mutateTemplate(principal, async tx => {
    const where = { id, orgId: principal.orgId };
    const current = await tx.mcpTokenTemplate.findFirst({ where, select: { ...publicFields, archivedAt: true } });
    if (!current) reject(404, 'MCP_TOKEN_TEMPLATE_NOT_FOUND');
    if (current.archivedAt || current.version !== change.expectedVersion) reject(409, 'MCP_TOKEN_TEMPLATE_CHANGED');
    const data = 'archived' in change ? { archivedAt: new Date() }
      : templateData({ name: current.name, description: current.description, ...selectionOf(current), ...change.draft });
    const item = await tx.mcpTokenTemplate.update({ where,
      data: { ...data, version: { increment: 1 }, updatedBy: principal.id }, select: publicFields });
    await auditTemplate(tx, principal, 'archived' in change ? 'archive' : 'update', item.id);
    return workspaceTemplate(item);
  });
}
