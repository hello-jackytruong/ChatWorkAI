import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Prisma, type McpAccessToken } from '@prisma/client';
import { isMcpPatEnabled } from '../../config/features.js';
import { prisma, type TxClient } from '../../shared/database/prisma-client.js';
import { runSystemQuery, withTenant } from '../../shared/tenant/tenant-context.js';
import { AdministrationError, isOrganizationAdmin, requireCurrentGrant, withAdministration,
  type AdministrationPrincipal } from '../rbac/administration-policy.js';
import { hasGrant, RESOURCE_ACTIONS, sanitizeGrants, type Resource } from '../rbac/permission-types.js';
import { zaloContentWhere } from '../zalo/zalo-access-middleware.js';
import { DISPLAYABLE_NICK_WHERE } from '../zalo/zalo-scope.js';
import { approvalStatusTool, canRequestPatApproval, isPatOperationAvailable, patAllowsOperation, patResourceId, patToolDefinition, patToolGroups,
  type Grant } from './token-catalog.js';
import { writeWorkspaceMcpAudit } from './workspace-audit.js';
import { lockMcpWorkspace } from './workspace-policy.js';

export { patAllowsOperation } from './token-catalog.js';

export type TokenStatus = 'active' | 'paused' | 'access_lost' | 'expired' | 'revoked' | 'disabled';
type TokenScope = { orgId: string; userId?: string };
type ManagementScope = 'mine' | 'workspace';
type ExpiryInput = { expiresAt?: Date | null };
export type IssueTokenInput = ExpiryInput & {
  label: string; scopes: string[]; toolGroups: string[]; zaloAccountIds: string[];
  principalType: 'personal' | 'service'; userId?: string;
};
export type TokenPolicyInput = {
  maxTokenAgeDays: number; allowNonExpiringTokens: boolean; expectedVersion: number;
};
export type PatDispatch = {
  orgId: string; actorId: string; connectionId?: string; generation?: number;
  operation?: string; tool?: string; url?: string;
};

export const defaultTokenAgeDays = 30;
export const maximumTokenAgeDays = 365;
const dayMs = 86_400_000;
const usageIntervalMs = 5 * 60_000;
const prefix = 'zcrm_mcp_';
const keyPattern = /^zcrm_mcp_[0-9a-f]{64}$/;
const policyFields = { enabled: true, version: true, updatedBy: true, updatedAt: true,
  maxTokenAgeDays: true, allowNonExpiringTokens: true } as const;
const defaultPolicy = { enabled: true, version: 0, updatedBy: null, updatedAt: null,
  maxTokenAgeDays: defaultTokenAgeDays, allowNonExpiringTokens: false };
const tokenFields = {
  id: true, orgId: true, userId: true, createdBy: true, label: true, fingerprint: true,
  toolGroups: true, tools: true, scopes: true, operations: true, zaloAccountIds: true,
  principalType: true, principalVersion: true, principalScopeHash: true, generation: true,
  issuedAt: true, createdAt: true, lastUsedAt: true, expiresAt: true, revokedAt: true, revokedReason: true,
} as const satisfies Prisma.McpAccessTokenSelect;
type Token = Pick<McpAccessToken, keyof typeof tokenFields>;

export function isMcpPatBearer(token: string) {
  return token.startsWith(prefix);
}

const hash = (input: string) => createHash('sha256').update(input).digest('hex');

function createSecret() {
  const secret = prefix + randomBytes(32).toString('hex');
  const keyHash = hash(secret);
  return { secret, keyHash, fingerprint: keyHash.slice(0, 16) };
}

function rejected(status: number, code: string): never {
  throw new AdministrationError(status, code, code);
}

const forbidden = () => rejected(403, 'RBAC_FORBIDDEN');
const notFound = () => rejected(404, 'MCP_TOKEN_NOT_FOUND');

async function workspacePolicy(orgId: string, db: TxClient) {
  return await db.mcpWorkspacePolicy.findUnique({ where: { orgId }, select: policyFields }) ?? defaultPolicy;
}

export function readMcpTokenPolicy(orgId: string) {
  return withTenant(orgId, async () => {
    const { enabled: _enabled, ...policy } = await workspacePolicy(orgId, prisma);
    return policy;
  });
}

async function loadPrincipal(db: TxClient, orgId: string, userId: string) {
  const user = await db.user.findFirst({
    where: { orgId, id: userId, isActive: true, passwordChangedAt: { not: null } },
    select: { id: true, orgId: true, role: true, email: true, phone: true, jwtTokenVersion: true,
      permissionGroup: { select: { orgId: true, archivedAt: true, grants: true } },
      departmentMember: { select: { deptRole: true, department: { select: { id: true, orgId: true, path: true, archivedAt: true } } } },
    },
  });
  if (!user) return null;
  const group = user.permissionGroup;
  const grants = group?.orgId === orgId && !group.archivedAt ? sanitizeGrants(group.grants) : {};
  const admin = isOrganizationAdmin(user.role);
  const identity = { id: user.id, orgId, role: user.role, email: user.email ?? user.phone ?? user.id, tv: user.jwtTokenVersion };
  const member = user.departmentMember;
  const department = member?.department.orgId === orgId && !member.department.archivedAt
    ? [member.department.id, member.department.path, member.deptRole] : null;
  return { admin, identity, grants, department };
}

type Principal = NonNullable<Awaited<ReturnType<typeof loadPrincipal>>>;

async function issuancePrincipals(tx: TxClient, orgId: string, actorId: string, userId: string) {
  // withAdministration already holds the organization and actor locks. Check grants before
  // loading a delegation target so a denied caller cannot distinguish employee identifiers.
  if (actorId !== userId) await tx.$queryRaw`
    SELECT id FROM users WHERE org_id = ${orgId} AND id = ${userId} FOR NO KEY UPDATE`;
  const issuing = await loadPrincipal(tx, orgId, actorId);
  const principal = actorId === userId ? issuing : await loadPrincipal(tx, orgId, userId);
  if (!issuing || !principal || !canUse(issuing, ['mcp', 'access']) || !canUse(principal, ['mcp', 'access'])) {
    return forbidden();
  }
  return { issuing, principal };
}

function canUse(principal: Principal, [resource, action]: Grant) {
  return principal.admin || hasGrant(principal.grants, resource, action);
}

function allowsTool(principal: Principal, definition: NonNullable<ReturnType<typeof patToolDefinition>>) {
  return (!definition.organizationAdmin || principal.admin) && definition.grants.every(grant => canUse(principal, grant));
}

async function reportAccountIds(db: TxClient, orgId: string, userId: string) {
  return (await db.zaloAccount.findMany({
    where: { orgId, privacyMode: 'sub', AND: [DISPLAYABLE_NICK_WHERE, zaloContentWhere(userId)] },
    select: { id: true }, orderBy: { id: 'asc' },
  })).map(account => account.id);
}

const scopedResources = Object.keys(RESOURCE_ACTIONS).filter(resource =>
  RESOURCE_ACTIONS[resource as Resource].includes('view_all')) as Resource[];

function scopeCeiling(principal: Principal, reports?: string[]) {
  // Row access continues to run in CRM. Role, department scope, and view-wide grant changes
  // cannot enlarge the authority minted into an existing credential.
  return hash(JSON.stringify([principal.identity.role, principal.admin ? null : principal.department,
    principal.admin ? [] : scopedResources.filter(resource => hasGrant(principal.grants, resource, 'view_all')),
    process.env.CONTACT_VIEW_ALL_ENABLED === 'true' && hasGrant(principal.grants, 'contact', 'view_all'), reports]));
}

function expiresAt(input: ExpiryInput, policy: Pick<typeof defaultPolicy, 'maxTokenAgeDays' | 'allowNonExpiringTokens'>, now: Date) {
  if (input.expiresAt === null) {
    if (!policy.allowNonExpiringTokens) rejected(400, 'MCP_TOKEN_NON_EXPIRING_DISABLED');
    return null;
  }
  const end = now.getTime() + policy.maxTokenAgeDays * dayMs;
  if (input.expiresAt === undefined) return new Date(now.getTime() + Math.min(defaultTokenAgeDays, policy.maxTokenAgeDays) * dayMs);
  if (input.expiresAt.getTime() <= now.getTime() || input.expiresAt.getTime() > end) rejected(400, 'MCP_TOKEN_EXPIRY_INVALID');
  return input.expiresAt;
}

function currentExpiry(token: Token, policy: Pick<typeof defaultPolicy, 'maxTokenAgeDays' | 'allowNonExpiringTokens'>, now: Date) {
  return token.expiresAt === null ? policy.allowNonExpiringTokens
    : token.expiresAt > now && token.issuedAt.getTime() + policy.maxTokenAgeDays * dayMs > now.getTime();
}

function project(token: Token, status: TokenStatus) {
  const { id, userId, createdBy, label, fingerprint, principalType, toolGroups, tools, scopes, zaloAccountIds,
    createdAt, issuedAt, lastUsedAt, expiresAt, revokedAt, revokedReason, generation } = token;
  return { id, userId, createdBy, label, fingerprint, principalType, toolGroups, tools, scopes, zaloAccountIds,
    createdAt, issuedAt, lastUsedAt, expiresAt, revokedAt, revokedReason, generation, status };
}

async function requireWorkspaceManagement(tx: TxClient, actor: Parameters<typeof requireCurrentGrant>[1]) {
  await requireCurrentGrant(tx, actor, 'mcp_workspace', 'access');
  await requireCurrentGrant(tx, actor, 'mcp_workspace', 'edit');
}

function scopeWhere(orgId: string, id: string, scope: ManagementScope): TokenScope {
  return { orgId, ...(scope === 'mine' && { userId: id }) };
}

async function activeNickIds(db: TxClient, orgId: string, ids: string[], users: string[], permission: 'read' | 'chat' | 'admin') {
  if (!ids.length) return [];
  return (await db.zaloAccount.findMany({
    where: { orgId, id: { in: ids }, archivedAt: null, privacyMode: 'sub', AND: users.map(id => zaloContentWhere(id, permission)) },
    select: { id: true },
  })).map(account => account.id);
}

function strongestNickPermission(tools: NonNullable<ReturnType<typeof patToolDefinition>>[]) {
  if (tools.some(item => item.nick?.permission === 'admin')) return 'admin';
  if (tools.some(item => item.nick?.permission === 'chat')) return 'chat';
  return 'read';
}

async function issuerCeiling(db: TxClient, issuing: Principal, principal: Principal, groups: string[], ids: string[]) {
  const { id, orgId } = principal.identity;
  const issuerId = issuing.identity.id;
  const other = id !== issuerId;
  if (other && (!issuing.admin && (!ids.length || principal.admin))) forbidden();
  if (other && principal.identity.role === 'owner' && issuing.identity.role !== 'owner') forbidden();
  if (other && principal.identity.role === 'admin' && issuing.identity.role !== 'owner') forbidden();
  const accounts = groups.includes('reports_read') ? await reportAccountIds(db, orgId, id) : undefined;
  if (other && accounts?.length) {
    const issuerAccounts = new Set(await reportAccountIds(db, orgId, issuerId));
    if (accounts.some(account => !issuerAccounts.has(account))) forbidden();
  }
  return scopeCeiling(principal, accounts);
}

function issueSelection(issuing: Principal, principal: Principal, input: IssueTokenInput) {
  const groups = patToolGroups.filter(group => input.toolGroups.includes(group.id));
  if (groups.length !== input.toolGroups.length ||
      groups.some(group => !!group.accountBound !== (input.zaloAccountIds.length > 0))) {
    rejected(400, 'MCP_TOKEN_RESTRICTION_UNAVAILABLE');
  }
  const selected = groups.map(group => group.tools.filter(definition =>
    input.scopes.includes(definition.scope) && definition.operations.some(isPatOperationAvailable)));
  if (selected.some(tools => !tools.length) || input.scopes.some(scope => !selected.flat().some(item => item.scope === scope))) {
    rejected(400, 'MCP_TOKEN_SCOPE_UNAVAILABLE');
  }
  const allowed = selected.map(tools => tools.filter(definition => allowsTool(issuing, definition) && allowsTool(principal, definition)));
  if (allowed.some(tools => !tools.length) || input.scopes.some(scope => !allowed.flat().some(item => item.scope === scope))) forbidden();
  return allowed.flat();
}

async function auditToken(tx: TxClient, orgId: string, actorId: string, operation: string, tokenId: string,
  changedFields?: string[], reason?: string) {
  await writeWorkspaceMcpAudit({ orgId, actorId, source: 'settings', outcome: 'success', operation,
    connectionId: tokenId, traceId: randomUUID(), reason, details: { changedFields } }, tx);
}

export function issueMcpToken(actor: AdministrationPrincipal, input: IssueTokenInput, issuance: () => boolean) {
  const { orgId, id: actorId } = actor;
  const userId = input.userId ?? actorId;
  return withTenant(orgId, () => withAdministration(actor, [], async (tx, manager) => {
    await requireCurrentGrant(tx, manager, 'mcp_token', 'create');
    if (userId !== actorId) await requireWorkspaceManagement(tx, manager);
    await lockMcpWorkspace(tx, orgId);
    if (!issuance()) rejected(403, 'MCP_TOKEN_ISSUANCE_DISABLED');
    const policy = await workspacePolicy(orgId, tx);
    if (!policy.enabled) rejected(403, 'MCP_WORKSPACE_PAUSED');
    const { issuing, principal } = await issuancePrincipals(tx, orgId, actorId, userId);
    const principalScopeHash = await issuerCeiling(tx, issuing, principal, input.toolGroups, input.zaloAccountIds);
    const selected = issueSelection(issuing, principal, input);
    const accounts = await activeNickIds(tx, orgId, input.zaloAccountIds, [actorId, userId], strongestNickPermission(selected));
    if (accounts.length !== input.zaloAccountIds.length) return forbidden();
    const { secret, ...verifier } = createSecret();
    const now = new Date();
    const token = await tx.mcpAccessToken.create({
      data: { orgId, userId, createdBy: actorId, label: input.label, ...verifier, principalScopeHash,
        principalVersion: principal.identity.tv, principalType: input.principalType, scopes: input.scopes,
        tools: selected.map(item => item.name), operations: [...new Set(selected.flatMap(item => item.operations.filter(isPatOperationAvailable)))],
        zaloAccountIds: input.zaloAccountIds, toolGroups: input.toolGroups, issuedAt: now, expiresAt: expiresAt(input, policy, now) },
      select: tokenFields,
    });
    await auditToken(tx, orgId, actorId, 'token_issue', token.id);
    return { token: project(token, 'active'), secret };
  }), { userId: actorId });
}

async function effectiveTools(db: TxClient, token: Token, principal: Principal,
  loadReportAccounts = () => reportAccountIds(db, token.orgId, token.userId)) {
  if (!canUse(principal, ['mcp', 'access']) || principal.identity.tv !== token.principalVersion) return [];
  const accounts = token.toolGroups.includes('reports_read') ? await loadReportAccounts() : undefined;
  if (scopeCeiling(principal, accounts) !== token.principalScopeHash) return [];
  const operations = new Set(token.operations.filter(isPatOperationAvailable));
  const tools = token.tools.filter(name => {
    const definition = patToolDefinition(name);
    return definition && token.scopes.includes(definition.scope) && allowsTool(principal, definition) &&
      definition.operations.some(operation => operations.has(operation));
  });
  if (!token.zaloAccountIds.length) return tools;
  const permissions = [...new Set(tools.flatMap(name => {
    const permission = patToolDefinition(name)?.nick?.permission;
    return permission ? [permission] : [];
  }))];
  const current = await Promise.all(permissions.map(async permission =>
    [permission, (await activeNickIds(db, token.orgId, token.zaloAccountIds, [token.userId], permission)).length > 0] as const));
  const allowed = new Set(current.flatMap(([permission, available]) => available ? [permission] : []));
  return tools.filter(name => {
    const permission = patToolDefinition(name)?.nick?.permission;
    return permission && allowed.has(permission);
  });
}

export async function authenticateMcpPat(secret: string) {
  if (!isMcpPatEnabled() || !keyPattern.test(secret)) return null;
  const keyHash = hash(secret);
  // Before a Bearer authenticates, the only cross-tenant query is the exact verifier lookup.
  const lookup = await runSystemQuery(() => prisma.mcpAccessToken.findUnique({ where: { keyHash }, select: { id: true, orgId: true } }));
  if (!lookup) return null;
  return withTenant(lookup.orgId, async () => {
    const token = await prisma.mcpAccessToken.findFirst({ where: { ...lookup, keyHash, revokedAt: null }, select: tokenFields });
    if (!token) return null;
    const [policy, principal] = await Promise.all([workspacePolicy(token.orgId, prisma), loadPrincipal(prisma, token.orgId, token.userId)]);
    if (!principal || principal.identity.tv !== token.principalVersion) return null;
    const tools = await effectiveTools(prisma, token, principal);
    const now = new Date();
    if (!currentExpiry(token, policy, now)) return null;
    const operations = token.operations;
    const scopes = [...new Set(tools.map(tool => patToolDefinition(tool)!.scope))];
    if (canRequestPatApproval(tools, operations)) tools.push(approvalStatusTool);
    const result = { identity: principal.identity, scopes, tools, operations, zaloAccountIds: token.zaloAccountIds,
      principalType: token.principalType === 'service' ? 'service' as const : 'personal' as const,
      connectionId: token.id, generation: token.generation };
    if (!tools.length) return { ...result, denied: 'mcp_access_denied' };
    if (!policy.enabled) return { ...result, denied: 'workspace_paused' };
    if (!token.lastUsedAt || now.getTime() - token.lastUsedAt.getTime() >= usageIntervalMs) {
      await prisma.mcpAccessToken.updateMany({
        where: { ...lookup, userId: token.userId, generation: token.generation, revokedAt: null,
          OR: [{ lastUsedAt: null }, { lastUsedAt: { lte: new Date(now.getTime() - usageIntervalMs) } }] },
        data: { lastUsedAt: now },
      });
    }
    return result;
  });
}

export async function validateMcpPatDispatch(input: PatDispatch, tx?: TxClient): Promise<boolean> {
  const { orgId, actorId, connectionId, generation, tool, operation, url } = input;
  if (!isMcpPatEnabled() || !connectionId || !Number.isSafeInteger(generation)) return false;
  const db = tx ?? prisma;
  return withTenant(orgId, async () => {
    const token = await db.mcpAccessToken.findFirst({ where: { id: connectionId, orgId, userId: actorId, generation, revokedAt: null }, select: tokenFields });
    if (!token) return false;
    const [policy, principal] = await Promise.all([workspacePolicy(orgId, db), loadPrincipal(db, orgId, actorId)]);
    if (!policy.enabled || !principal || !currentExpiry(token, policy, new Date())) return false;
    const tools = await effectiveTools(db, token, principal);
    if (!tools.length) return false;
    if (!operation) return tool === approvalStatusTool ? canRequestPatApproval(tools, token.operations) : !tool || tools.includes(tool);
    if (!patAllowsOperation({ ...token, tools }, operation, tool, url)) return false;
    const definition = patToolDefinition(tool!)!;
    if (!definition.nick) return true;
    const id = patResourceId(definition, url!)!;
    if (definition.nick.viaConversation) {
      return !!await db.conversation.findFirst({ where: {
        id, orgId, zaloAccountId: { in: token.zaloAccountIds }, deletedAt: null,
        zaloAccount: { orgId, archivedAt: null, privacyMode: 'sub', ...zaloContentWhere(actorId, definition.nick.permission) },
      }, select: { id: true } });
    }
    return (await activeNickIds(db, orgId, [id], [actorId], definition.nick.permission)).length === 1;
  }, { userId: actorId });
}

function projectionContext(orgId: string, enabled: boolean) {
  let policy: ReturnType<typeof workspacePolicy> | undefined;
  const principals = new Map<string, ReturnType<typeof loadPrincipal>>();
  const reportAccounts = new Map<string, ReturnType<typeof reportAccountIds>>();
  const now = new Date();
  return async (token: Token) => {
    if (token.revokedAt) return project(token, 'revoked');
    const limits = await (policy ??= workspacePolicy(orgId, prisma));
    if (!currentExpiry(token, limits, now)) return project(token, 'expired');
    const principal = principals.get(token.userId) ?? loadPrincipal(prisma, orgId, token.userId);
    principals.set(token.userId, principal);
    const current = await principal;
    if (!current || !(await effectiveTools(prisma, token, current, () => {
      const accounts = reportAccounts.get(token.userId) ?? reportAccountIds(prisma, orgId, token.userId);
      reportAccounts.set(token.userId, accounts);
      return accounts;
    })).length) return project(token, 'access_lost');
    if (!limits.enabled) return project(token, 'paused');
    return project(token, enabled ? 'active' : 'disabled');
  };
}

export function listMcpTokens(scope: TokenScope, input: { cursor?: string; limit: number }, enabled: boolean) {
  return withTenant(scope.orgId, async () => {
    const cursor = input.cursor && await prisma.mcpAccessToken.findFirst({
      where: { ...scope, id: input.cursor }, select: { createdAt: true, id: true },
    });
    if (input.cursor && !cursor) return { items: [], nextCursor: null };
    const rows = await prisma.mcpAccessToken.findMany({ where: { ...scope, ...(cursor ? { OR: [
      { createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ] } : {}) }, select: tokenFields,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: input.limit + 1 });
    const current = rows.slice(0, input.limit);
    return { items: await Promise.all(current.map(projectionContext(scope.orgId, enabled))),
      nextCursor: rows.length > input.limit ? current.at(-1)!.id : null };
  });
}

export function getMcpToken(scope: TokenScope, id: string, enabled: boolean) {
  return withTenant(scope.orgId, async () => {
    const token = await prisma.mcpAccessToken.findFirst({ where: { ...scope, id }, select: tokenFields });
    return token && projectionContext(scope.orgId, enabled)(token);
  });
}

export function rotateMcpToken(actor: AdministrationPrincipal, scope: ManagementScope, id: string,
  input: ExpiryInput & { expectedGeneration: number }, issuance: () => boolean) {
  const { orgId, id: actorId } = actor;
  const where = { ...scopeWhere(orgId, actorId, scope), id };
  return withTenant(orgId, () => withAdministration(actor, [], async (tx, manager) => {
    if (scope === 'workspace') await requireWorkspaceManagement(tx, manager);
    await requireCurrentGrant(tx, manager, 'mcp_token', 'edit');
    await lockMcpWorkspace(tx, orgId);
    if (!issuance()) rejected(403, 'MCP_TOKEN_ISSUANCE_DISABLED');
    const policy = await workspacePolicy(orgId, tx);
    if (!policy.enabled) rejected(403, 'MCP_WORKSPACE_PAUSED');
    const token = await tx.mcpAccessToken.findFirst({ where, select: tokenFields });
    if (!token) return notFound();
    if (token.revokedAt || token.generation !== input.expectedGeneration) rejected(409, 'MCP_TOKEN_CHANGED');
    const { issuing, principal } = await issuancePrincipals(tx, orgId, actorId, token.userId);
    if (principal.identity.tv !== token.principalVersion) return forbidden();
    const ceiling = await issuerCeiling(tx, issuing, principal, token.toolGroups, token.zaloAccountIds);
    if (ceiling !== token.principalScopeHash) return forbidden();
    const definitions = token.tools.map(patToolDefinition);
    if (definitions.some(definition => !definition || !allowsTool(issuing, definition) || !allowsTool(principal, definition))) return forbidden();
    const accounts = await activeNickIds(tx, orgId, token.zaloAccountIds, [actorId, token.userId], strongestNickPermission(definitions.filter(item => item !== undefined)));
    if (accounts.length !== token.zaloAccountIds.length) return forbidden();
    const { secret, ...verifier } = createSecret();
    const now = new Date();
    const [rotated] = await tx.mcpAccessToken.updateManyAndReturn({
      where: { ...where, userId: token.userId, generation: input.expectedGeneration, revokedAt: null },
      data: { ...verifier, generation: { increment: 1 }, issuedAt: now, expiresAt: expiresAt(input, policy, now), lastUsedAt: null },
      select: tokenFields,
    });
    if (!rotated) return rejected(409, 'MCP_TOKEN_CHANGED');
    await auditToken(tx, orgId, actorId, 'token_rotate', id, ['generation', 'expiresAt']);
    return { token: project(rotated, 'active'), secret };
  }), { userId: actorId });
}

export function revokeMcpToken(actor: AdministrationPrincipal, scope: ManagementScope, id: string) {
  const { orgId, id: actorId } = actor;
  const where = { ...scopeWhere(orgId, actorId, scope), id };
  return withTenant(orgId, () => withAdministration(actor, [], async (tx, manager) => {
    if (scope === 'workspace') await requireWorkspaceManagement(tx, manager);
    await lockMcpWorkspace(tx, orgId);
    const token = await tx.mcpAccessToken.findFirst({ where, select: tokenFields });
    if (!token) return notFound();
    if (token.revokedAt) return project(token, 'revoked');
    const revoked = await tx.mcpAccessToken.update({ where: { ...where, userId: token.userId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'token_revoked', generation: { increment: 1 } }, select: tokenFields });
    await auditToken(tx, orgId, actorId, 'token_revoke', id, ['revokedAt', 'generation'], 'token_revoked');
    return project(revoked, 'revoked');
  }), { userId: actorId });
}

type Counts = { activeCount: number; shortenedCount: number; revokedCount: number };
const emptyImpact: Counts = { activeCount: 0, shortenedCount: 0, revokedCount: 0 };

function affectedTokens(orgId: string, input: TokenPolicyInput, now: string) {
  return Prisma.sql`
    SELECT id, expires_at, issued_at + ${input.maxTokenAgeDays}::int * interval '24 hours' AS cutoff,
      CASE WHEN expires_at IS NULL THEN NOT ${input.allowNonExpiringTokens}::boolean
        ELSE issued_at + ${input.maxTokenAgeDays}::int * interval '24 hours' <= ${now}::timestamp END AS revoke
    FROM mcp_access_tokens
    WHERE org_id = ${orgId} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${now}::timestamp)`;
}

export function changeMcpTokenPolicy(actor: AdministrationPrincipal, input: TokenPolicyInput, preview: boolean) {
  const { orgId, id: actorId } = actor;
  return withTenant(orgId, () => withAdministration(actor, [], async (tx, manager) => {
    await requireWorkspaceManagement(tx, manager);
    await lockMcpWorkspace(tx, orgId);
    const { enabled: _enabled, ...current } = await workspacePolicy(orgId, tx);
    if (current.version !== input.expectedVersion) return rejected(409, 'MCP_POLICY_CHANGED');
    const now = new Date().toISOString();
    const candidates = affectedTokens(orgId, input, now);
    const [impact] = await tx.$queryRaw<Counts[]>`
      WITH affected AS (${candidates})
      SELECT count(*)::int AS "activeCount", count(*) FILTER (WHERE revoke)::int AS "revokedCount",
        count(*) FILTER (WHERE NOT revoke AND expires_at > cutoff)::int AS "shortenedCount"
      FROM affected`;
    const counts = impact ?? emptyImpact;
    if (preview) return counts;
    const { maxTokenAgeDays, allowNonExpiringTokens } = input;
    const changedFields = [
      ...(current.maxTokenAgeDays !== maxTokenAgeDays ? ['maxTokenAgeDays'] : []),
      ...(current.allowNonExpiringTokens !== allowNonExpiringTokens ? ['allowNonExpiringTokens'] : []),
    ];
    if (!changedFields.length) return { ...current, ...counts };
    const { enabled: _policyEnabled, ...changed } = await tx.mcpWorkspacePolicy.upsert({
      where: { orgId }, select: policyFields,
      create: { orgId, maxTokenAgeDays, allowNonExpiringTokens, updatedBy: actorId, version: 1 },
      update: { maxTokenAgeDays, allowNonExpiringTokens, updatedBy: actorId, version: { increment: 1 } },
    });
    if (counts.shortenedCount || counts.revokedCount) {
      await tx.$executeRaw`
        WITH affected AS (${candidates}), changed AS (
          UPDATE mcp_access_tokens AS token SET
            expires_at = CASE WHEN affected.revoke THEN token.expires_at ELSE affected.cutoff END,
            revoked_at = CASE WHEN affected.revoke THEN ${now}::timestamp ELSE NULL END,
            revoked_reason = CASE WHEN affected.revoke THEN 'token_expiry_policy' ELSE NULL END,
            generation = CASE WHEN affected.revoke THEN token.generation + 1 ELSE token.generation END,
            updated_at = ${now}::timestamp
          FROM affected
          WHERE token.org_id = ${orgId} AND token.id = affected.id
            AND (affected.revoke OR affected.expires_at > affected.cutoff)
          RETURNING token.id, affected.revoke
        )
        INSERT INTO mcp_audit_events (id, org_id, actor_id, source, connection_id, operation, outcome, trace_id,
            reason, details, created_at, updated_at)
        SELECT gen_random_uuid()::text, ${orgId}, ${actorId}, 'settings', changed.id,
          CASE WHEN changed.revoke THEN 'token_revoke' ELSE 'token_expiry_shorten' END, 'success', gen_random_uuid()::text,
          'token_expiry_policy', CASE WHEN changed.revoke THEN '{"changedFields":["revokedAt","generation"]}'::jsonb
            ELSE '{"changedFields":["expiresAt"]}'::jsonb END, ${now}::timestamp, ${now}::timestamp FROM changed`;
    }
    await writeWorkspaceMcpAudit({ orgId, actorId, source: 'settings', operation: 'token_policy_update',
      traceId: randomUUID(), outcome: 'success', reason: 'token_expiry_policy', details: { changedFields } }, tx);
    return { ...changed, ...counts };
  }), { userId: actorId });
}
