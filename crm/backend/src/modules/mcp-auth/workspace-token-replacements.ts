import type { McpAccessToken } from '@prisma/client';
import type { TxClient } from '../../shared/database/prisma-client.js';
import { AdministrationError } from '../rbac/administration-policy.js';
import { legacyPatOperationGrants, patToolDefinition, patToolGroups, type NickPermission } from './token-catalog.js';
import { describePatOperation, readCombinedTokenSnapshot, type CombinedTokenSnapshot, type CombinedTokenTool,
  type NickGrants } from './workspace-token-snapshot.js';

export type TokenReplacement = {
  sourceTokenId: string;
  sourceGeneration: number;
  requestId: string;
  mode: 'copy' | 'refresh';
};

export class ReplacementExistsError extends AdministrationError {
  constructor(readonly tokenId: string) {
    super(409, 'MCP_TOKEN_REPLACEMENT_EXISTS', 'MCP_TOKEN_REPLACEMENT_EXISTS');
  }
}

const sourceFields = {
  id: true, combinedSnapshot: true, generation: true, revokedAt: true, principalScopeHash: true,
  tools: true, toolGroups: true, scopes: true, operations: true, operationGrants: true, zaloAccountIds: true,
} as const;

type Source = Pick<McpAccessToken, keyof typeof sourceFields>;
type Grants = Pick<CombinedTokenSnapshot, 'tools' | 'nickGrants'>;

function sourceChanged(): never {
  throw new AdministrationError(409, 'MCP_TOKEN_REPLACEMENT_SOURCE_CHANGED', 'MCP_TOKEN_REPLACEMENT_SOURCE_CHANGED');
}

export async function readReplacementSource(tx: TxClient, orgId: string, userId: string, principalType: string,
  replacement: TokenReplacement, issuing: boolean) {
  const source = await tx.mcpAccessToken.findFirst({
    where: { id: replacement.sourceTokenId, orgId, userId, principalType },
    select: sourceFields,
  });
  if (!source) throw new AdministrationError(404, 'MCP_TOKEN_NOT_FOUND', 'MCP_TOKEN_NOT_FOUND');
  if (issuing) {
    const successor = await tx.mcpAccessToken.findFirst({
      where: { orgId, userId, replacementOf: source.id, replacementRequestId: replacement.requestId },
      select: { id: true },
    });
    if (successor) throw new ReplacementExistsError(successor.id);
  }
  if (source.generation !== replacement.sourceGeneration || source.revokedAt) sourceChanged();
  const snapshot = source.combinedSnapshot === null ? null : readCombinedTokenSnapshot(source.combinedSnapshot);
  if (source.combinedSnapshot !== null && !snapshot) sourceChanged();
  return { source, snapshot, grants: snapshot ?? legacyGrants(source) };
}

function legacyGrants(source: Source): Grants {
  const pairs = source.operationGrants.length ? source.operationGrants : legacyPatOperationGrants(source.tools, source.operations);
  const tools: CombinedTokenTool[] = [];
  const groups = new Map(patToolGroups.filter(group => source.toolGroups.includes(group.id))
    .flatMap(group => group.tools.map(tool => [tool.name, group.id] as const)));
  const operations = new Map<string, CombinedTokenTool['operations']>();
  for (const pair of pairs) {
    const separator = pair.indexOf(' ');
    if (separator < 0) continue;
    const tool = pair.slice(0, separator);
    const list = operations.get(tool) ?? [];
    list.push(describePatOperation(pair.slice(separator + 1)));
    operations.set(tool, list);
  }
  for (const name of source.tools) {
    const definition = patToolDefinition(name);
    const groupId = groups.get(name);
    const entries = operations.get(name);
    if (!definition || !groupId || !entries?.length) continue;
    if (Boolean(definition.nick) !== Boolean(source.zaloAccountIds.length) || !source.scopes.includes(definition.scope)) continue;
    const target = definition.nick ? { scopeMode: 'nick', nickPermission: definition.nick.permission } as const
      : { scopeMode: 'workspace' } as const;
    tools.push({ ...target, name, groupId, scope: definition.scope, operations: entries });
  }
  const permission = (level: NickPermission) => tools.some(tool => tool.nickPermission === level) ? source.zaloAccountIds : [];
  return { tools, nickGrants: { read: permission('read'), chat: permission('chat'), admin: permission('admin') } };
}

const operationId = (operation: { method: string; path: string }) => operation.method + ' ' + operation.path;
const levels = ['read', 'chat', 'admin'] as const;

function sameToolTarget(first: CombinedTokenTool, second: CombinedTokenTool) {
  return first.groupId === second.groupId && first.scope === second.scope &&
    first.scopeMode === second.scopeMode && first.nickPermission === second.nickPermission;
}

export function capReplacementGrant<T extends Grants>(grant: T, oldGrant: Grants): T {
  const original = new Map(oldGrant.tools.map(tool => [tool.name, tool]));
  const nickGrants: NickGrants = {
    read: grant.nickGrants.read.filter(id => oldGrant.nickGrants.read.includes(id)),
    chat: grant.nickGrants.chat.filter(id => oldGrant.nickGrants.chat.includes(id)),
    admin: grant.nickGrants.admin.filter(id => oldGrant.nickGrants.admin.includes(id)),
  };
  const tools = grant.tools.flatMap(tool => {
    const old = original.get(tool.name);
    if (!old || !sameToolTarget(old, tool) || (tool.nickPermission && !nickGrants[tool.nickPermission].length)) return [];
    const oldOperations = new Set(old.operations.map(operationId));
    const operations = tool.operations.filter(operation => oldOperations.has(operationId(operation)));
    return operations.length ? [{ ...tool, operations }] : [];
  });
  for (const level of levels) if (!tools.some(tool => tool.nickPermission === level)) nickGrants[level] = [];
  return { ...grant, tools, nickGrants };
}

function matching<T>(source: T[], other: T[], key: (value: T) => string, keepMatches: boolean) {
  const keys = new Set(other.map(key));
  return source.filter(item => keys.has(key(item)) === keepMatches);
}

export function describeReplacement(before: Grants, after: Grants, sourceRestricted = false) {
  const toolNames = (grants: Grants) => grants.tools.map(tool => tool.name).sort();
  const operations = (grants: Grants) => grants.tools.flatMap(tool => tool.operations.map(operation => ({ tool: tool.name, ...operation })));
  const nicks = (grant: Grants) => levels.flatMap(permission =>
    grant.tools.some(tool => tool.nickPermission === permission) ? grant.nickGrants[permission].map(accountId => ({ accountId, permission })) : []);
  const compare = (first: Grants, second: Grants, keepMatches = false) => ({
    tools: matching(toolNames(first), toolNames(second), value => value, keepMatches),
    operations: matching(operations(first), operations(second),
      value => `${value.tool} ${operationId(value)}`, keepMatches),
    nicks: matching(nicks(first), nicks(second), value => value.accountId + ' ' + value.permission, keepMatches),
  });
  const toolTarget = ({ groupId, scope, scopeMode, nickPermission }: CombinedTokenTool) => ({ groupId, scope, scopeMode, nickPermission });
  const beforeByTool = new Map(before.tools.map(tool => [tool.name, tool]));
  const changedTools = after.tools.flatMap(tool => {
    const prior = beforeByTool.get(tool.name);
    if (!prior || sameToolTarget(prior, tool)) return [];
    return [{ name: tool.name, before: toolTarget(prior), after: toolTarget(tool) }];
  });
  return {
    added: compare(after, before),
    removed: compare(before, after),
    unchanged: compare(after, before, true),
    changedTools, sourceRestricted,
  };
}
