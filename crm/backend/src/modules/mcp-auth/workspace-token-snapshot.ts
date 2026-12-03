import type { McpScope } from './provider.js';
import { patScopes, type NickPermission } from './token-catalog.js';

export type TokenSelection =
  | { mode: 'full' }
  | { mode: 'template'; templateId: string; templateVersion: number }
  | { mode: 'custom'; groupIds: readonly string[]; includeTools: readonly string[]; excludeTools: readonly string[] };

export type TokenNickSelection =
  | { mode: 'none' }
  | { mode: 'allEligible' }
  | { mode: 'selected'; accountIds: readonly string[] };

export const nickPermissions = ['read', 'chat', 'admin'] as const;
export const maxTokenNicks = 100;
export const maxCombinedToolSelection = 2048;
export type NickGrants = Record<NickPermission, string[]>;
export type CombinedTokenOperation = { method: string; path: string };
type ToolTarget = { scopeMode: 'workspace'; nickPermission?: never } | { scopeMode: 'nick'; nickPermission: NickPermission };
export type CombinedTokenTool = ToolTarget & { name: string; groupId: string; scope: McpScope; operations: CombinedTokenOperation[] };
export type CombinedTokenSnapshot = {
  version: 2;
  selection: TokenSelection;
  nickSelection: TokenNickSelection;
  tools: CombinedTokenTool[];
  nickGrants: NickGrants;
  reportAccountIds?: string[];
};

export const emptyNickGrants = (): NickGrants => ({ read: [], chat: [], admin: [] });

export function combinedScopeMode(tools: readonly CombinedTokenTool[]) {
  const nick = tools.some(tool => tool.scopeMode === 'nick');
  const workspace = tools.some(tool => tool.scopeMode === 'workspace');
  return nick ? (workspace ? 'mixed' : 'nick') : 'workspace';
}

export function describePatOperation(operation: string): CombinedTokenOperation {
  const separator = operation.indexOf(' ');
  const method = operation.slice(0, separator);
  const path = operation.slice(separator + 1);
  return { method, path };
}

const accountId = /^[\w:-]{1,160}$/;
const groupId = /^[a-z][a-z_-]{0,39}$/;
const toolName = /^[a-z_][a-z_0-9]{0,79}$/;
const templateId = /^[a-z0-9][a-z0-9_-]{0,159}$/;
const operationMethod = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
const operationPath = /^\/api\/v1\/(?:[\w-]+|:id)(?:\/(?:[\w-]+|:id))*$/;

function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
}

function strings(value: unknown, pattern: RegExp, max = Number.MAX_SAFE_INTEGER): value is string[] {
  return Array.isArray(value) && value.length <= max && value.length === new Set(value).size &&
    value.every(item => typeof item === 'string' && pattern.test(item));
}

function selection(value: unknown): value is TokenSelection {
  if (!record(value, ['mode', 'templateId', 'templateVersion', 'groupIds', 'includeTools', 'excludeTools'])) return false;
  if (value.mode === 'full') return record(value, ['mode']);
  if (value.mode === 'template') return record(value, ['mode', 'templateId', 'templateVersion']) &&
    typeof value.templateId === 'string' && templateId.test(value.templateId) &&
    typeof value.templateVersion === 'number' && Number.isSafeInteger(value.templateVersion) && value.templateVersion > 0;
  return value.mode === 'custom' && record(value, ['mode', 'groupIds', 'includeTools', 'excludeTools']) &&
    strings(value.groupIds, groupId, 128) && strings(value.includeTools, toolName, maxCombinedToolSelection) &&
    strings(value.excludeTools, toolName, maxCombinedToolSelection) &&
    value.groupIds.length + value.includeTools.length > 0;
}

function nickSelection(value: unknown): value is TokenNickSelection {
  if (!record(value, ['mode', 'accountIds'])) return false;
  if (value.mode === 'none' || value.mode === 'allEligible') return record(value, ['mode']);
  return value.mode === 'selected' && strings(value.accountIds, accountId, maxTokenNicks) && value.accountIds.length > 0;
}

function operation(value: unknown, legacy: boolean): value is CombinedTokenOperation {
  return record(value, legacy ? ['method', 'path', 'requiresApproval'] : ['method', 'path']) &&
    typeof value.method === 'string' && operationMethod.test(value.method) &&
    typeof value.path === 'string' && operationPath.test(value.path) && (!legacy || typeof value.requiresApproval === 'boolean');
}

function tool(value: unknown, legacy: boolean): value is CombinedTokenTool {
  return record(value, ['name', 'groupId', 'scope', 'scopeMode', 'nickPermission', 'operations']) &&
    typeof value.name === 'string' && toolName.test(value.name) &&
    typeof value.groupId === 'string' && groupId.test(value.groupId) && patScopes.some(scope => value.scope === scope) &&
    (value.scopeMode === 'nick' ? nickPermissions.some(permission => value.nickPermission === permission)
      : value.scopeMode === 'workspace' && !Object.hasOwn(value, 'nickPermission')) &&
    Array.isArray(value.operations) && value.operations.length > 0 && value.operations.every(item => operation(item, legacy)) &&
    new Set(value.operations.map(item => item.method + ' ' + item.path)).size === value.operations.length;
}

function nickGrants(value: unknown): value is NickGrants {
  return record(value, nickPermissions) && nickPermissions.every(permission => strings(value[permission], accountId, maxTokenNicks));
}

export function readCombinedTokenSnapshot(value: unknown): CombinedTokenSnapshot | undefined {
  if (!record(value, ['version', 'selection', 'nickSelection', 'tools', 'nickGrants', 'reportAccountIds']) ||
      (value.version !== 1 && value.version !== 2) ||
      !selection(value.selection) || !nickSelection(value.nickSelection) || !nickGrants(value.nickGrants) ||
      !Array.isArray(value.tools) || !value.tools.length || !value.tools.every(item => tool(item, value.version === 1)) ||
      new Set(value.tools.map(item => item.name)).size !== value.tools.length) return;
  const { tools, nickGrants: grants } = value;
  const grantedIds = new Set(Object.values(grants).flat());
  if (grantedIds.size > maxTokenNicks || (value.nickSelection.mode === 'none' && grantedIds.size)) return;
  if (value.nickSelection.mode === 'selected') {
    const selected = new Set(value.nickSelection.accountIds);
    if ([...grantedIds].some(id => !selected.has(id))) return;
  }
  if (nickPermissions.some(permission => (grants[permission].length > 0) !== tools.some(item => item.nickPermission === permission))) return;
  const hasReports = tools.some(item => item.groupId === 'reports_read');
  if (hasReports ? !strings(value.reportAccountIds, accountId) : Object.hasOwn(value, 'reportAccountIds')) return;
  const snapshot = value as CombinedTokenSnapshot;
  if (value.version === 2) return snapshot;
  // Version 1 records the former review requirement alongside each frozen operation.
  return { ...snapshot, version: 2, tools: tools.map(item => ({ ...item,
    operations: item.operations.map(({ method, path }) => ({ method, path })),
  })) };
}
