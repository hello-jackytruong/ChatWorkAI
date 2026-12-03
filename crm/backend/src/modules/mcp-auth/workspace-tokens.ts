import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Prisma, type McpAccessToken } from '@prisma/client';
import { isMcpPatCombinedEnabled, isMcpPatEnabled } from '../../config/features.js';
import { prisma, type TxClient } from '../../shared/database/prisma-client.js';
import { runSystemQuery, withTenant } from '../../shared/tenant/tenant-context.js';
import { AdministrationError, isOrganizationAdmin, requireCurrentGrant, withAdministration,
  type AdministrationPrincipal } from '../rbac/administration-policy.js';
import { hasGrant, RESOURCE_ACTIONS, sanitizeGrants, type Resource } from '../rbac/permission-types.js';
import { zaloContentWhere } from '../zalo/zalo-access-middleware.js';
import { DISPLAYABLE_NICK_WHERE } from '../zalo/zalo-scope.js';
import { availablePatOperations, legacyPatOperationGrants, patAllowsOperation,
  patOperationGrant, patResourceId, patToolDefinition, patToolGroups, publicPatCatalog, type Grant, type NickPermission } from './token-catalog.js';
import { combinedScopeMode, describePatOperation, emptyNickGrants, maxTokenNicks, nickPermissions, readCombinedTokenSnapshot,
  type CombinedTokenOperation, type CombinedTokenSnapshot, type CombinedTokenTool, type TokenNickSelection,
  type TokenSelection } from './workspace-token-snapshot.js';
import { resolveTokenTemplate } from './workspace-token-templates.js';
import { capReplacementGrant, describeReplacement, readReplacementSource, type TokenReplacement } from './workspace-token-replacements.js';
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
  toolNames?: string[]; selectionVersion?: string;
};
export type CombinedIssueTokenInput = ExpiryInput & {
  label: string; principalType: 'personal' | 'service'; userId?: string;
  selection: TokenSelection; nickSelection: TokenNickSelection; selectionVersion?: string; acceptPartial?: boolean;
  replacement?: TokenReplacement;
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
  toolGroups: true, tools: true, scopes: true, operations: true, operationGrants: true, zaloAccountIds: true,
  issuerScopeHash: true, combinedSnapshot: true, replacementOf: true, replacementRequestId: true,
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

function canIssueToken(principal: Principal) {
  return canUse(principal, ['mcp', 'access']) && canUse(principal, ['mcp_token', 'create']);
}

function canManageWorkspace(principal: Principal) {
  return canUse(principal, ['mcp_workspace', 'access']) && canUse(principal, ['mcp_workspace', 'edit']);
}

function allowsTool(principal: Principal, definition: Pick<ToolDefinition, 'grants' | 'organizationAdmin' | 'anyGrant'>) {
  return (!definition.organizationAdmin || principal.admin) && definition.grants.every(grant => canUse(principal, grant)) &&
    (!definition.anyGrant || definition.anyGrant.some(grant => canUse(principal, grant)));
}

async function reportAccountIds(db: TxClient, orgId: string, userId: string) {
  return (await db.zaloAccount.findMany({
    where: { orgId, privacyMode: 'sub', AND: [DISPLAYABLE_NICK_WHERE, zaloContentWhere(userId)] },
    select: { id: true }, orderBy: { id: 'asc' },
  })).map(account => account.id);
}

function includesReportAccounts(issuerIds: string[], subjectIds: string[]) {
  const issuerAccounts = new Set(issuerIds);
  return subjectIds.every(id => issuerAccounts.has(id));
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

function issuerCeilingHash(issuer: Principal) {
  return hash(JSON.stringify([issuer.identity.tv, scopeCeiling(issuer)]));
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

type CombinedGrantProjection = Pick<CombinedTokenSnapshot, 'tools' | 'nickGrants'>;

function project(token: Token, status: TokenStatus, current?: CombinedGrantProjection) {
  const { id, userId, createdBy, label, fingerprint, principalType, toolGroups, tools, scopes, zaloAccountIds,
    createdAt, issuedAt, lastUsedAt, expiresAt, revokedAt, revokedReason, generation } = token;
  const common = { id, userId, createdBy, label, fingerprint, principalType, toolGroups, tools, scopes, zaloAccountIds,
    createdAt, issuedAt, lastUsedAt, expiresAt, revokedAt, revokedReason, generation, status };
  const snapshot = readCombinedTokenSnapshot(token.combinedSnapshot);
  if (!snapshot) return common;
  return { ...common, tools: snapshot.tools.map(item => item.name),
    toolGroups: [...new Set(snapshot.tools.map(item => item.groupId))], scopes: [...new Set(snapshot.tools.map(item => item.scope))],
    zaloAccountIds: [...new Set(Object.values(snapshot.nickGrants).flat())].sort(),
    scopeMode: combinedScopeMode(snapshot.tools), selection: snapshot.selection, nickSelection: snapshot.nickSelection,
    replacementOf: token.replacementOf, granted: { tools: snapshot.tools, nickGrants: snapshot.nickGrants },
    effective: current ? { tools: current.tools, nickGrants: current.nickGrants } : { tools: [], nickGrants: emptyNickGrants() } };
}

async function requireWorkspaceManagement(tx: TxClient, actor: Parameters<typeof requireCurrentGrant>[1]) {
  await requireCurrentGrant(tx, actor, 'mcp_workspace', 'access');
  await requireCurrentGrant(tx, actor, 'mcp_workspace', 'edit');
}

function scopeWhere(orgId: string, id: string, scope: ManagementScope): TokenScope {
  return { orgId, ...(scope === 'mine' && { userId: id }) };
}

async function activeNickIds(db: TxClient, orgId: string, ids: string[], users: string[], permission: NickPermission) {
  if (!ids.length) return [];
  return (await db.zaloAccount.findMany({
    where: { orgId, id: { in: ids }, archivedAt: null, privacyMode: 'sub', AND: users.map(id => zaloContentWhere(id, permission)) },
    select: { id: true }, orderBy: { id: 'asc' },
  })).map(account => account.id);
}

function strongestNickPermission(tools: Pick<ToolDefinition, 'nick'>[]) {
  if (tools.some(item => item.nick?.permission === 'admin')) return 'admin';
  if (tools.some(item => item.nick?.permission === 'chat')) return 'chat';
  return 'read';
}

async function issuerCeiling(db: TxClient, issuing: Principal, principal: Principal, groups: string[], ids: string[]) {
  const { id, orgId } = principal.identity;
  const issuerId = issuing.identity.id;
  const other = id !== issuerId;
  if (other && !issuing.admin && !ids.length) forbidden();
  checkDelegation(issuing, principal);
  const accounts = groups.includes('reports_read') ? await reportAccountIds(db, orgId, id) : undefined;
  if (other && accounts?.length && !includesReportAccounts(await reportAccountIds(db, orgId, issuerId), accounts)) forbidden();
  return scopeCeiling(principal, accounts);
}

type ToolDefinition = NonNullable<ReturnType<typeof patToolDefinition>>;
type CanUpload = (userId: string) => Promise<boolean>;
const noUpload: CanUpload = async () => false;

function pairedGrants(token: Token) {
  return token.operationGrants.length ? token.operationGrants : legacyPatOperationGrants(token.tools, token.operations);
}

function checkDelegation(issuing: Principal, principal: Principal) {
  if (issuing.identity.id === principal.identity.id) return;
  if (principal.admin && issuing.identity.role !== 'owner') forbidden();
}

function canDelegateTool(issuing: Principal, principal: Principal, definition: ToolDefinition) {
  // For an administrator the CRM row scope is organization-wide, with nick and report
  // data still intersected separately. A restricted delegate can issue the original
  // nick-bound capabilities whose entire target is the selected nick or a record in it.
  if (issuing.identity.id === principal.identity.id) return true;
  return !definition.personalOnly && (issuing.admin || (!!definition.nick && !definition.rollout));
}

type NickAccess = { ownerUserId: string | null; access: { userId: string; permission: string }[] };

function eligibleNickPermissions(record: NickAccess, users: readonly string[]) {
  return nickPermissions.filter((_, level) => users.every(id =>
    record.ownerUserId === id || record.access.some(access => access.userId === id &&
      nickPermissions.indexOf(access.permission as NickPermission) >= level)));
}

export function readMcpTokenCatalog(actor: AdministrationPrincipal, userId: string, issuance: boolean, canUpload: CanUpload = noUpload) {
  const { orgId, id: actorId } = actor;
  return withTenant(orgId, async () => {
    const issuing = await loadPrincipal(prisma, orgId, actorId);
    if (!issuing) return forbidden();
    const other = userId !== actorId;
    const canIssue = canIssueToken(issuing);
    if (other && (!canIssue || !canManageWorkspace(issuing))) forbidden();
    const principal = other ? await loadPrincipal(prisma, orgId, userId) : issuing;
    if (!principal) return forbidden();
    checkDelegation(issuing, principal);
    if (other && !canUse(principal, ['mcp', 'access'])) forbidden();

    const policy = await workspacePolicy(orgId, prisma);
    const enabled = issuance && policy.enabled;
    const eligible = enabled && canIssue;
    const users = [actorId, userId];
    const [records, upload, reportScopeAllowed] = await Promise.all([
      eligible ? prisma.zaloAccount.findMany({
        where: { orgId, archivedAt: null, privacyMode: 'sub', AND: users.map(id => zaloContentWhere(id)) },
        select: { id: true, displayName: true, ownerUserId: true,
          access: { where: { userId: { in: users } }, select: { userId: true, permission: true } } },
        orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
      }) : [],
      eligible && canUpload(userId),
      eligible && other && issuing.admin ? Promise.all([
        reportAccountIds(prisma, orgId, actorId), reportAccountIds(prisma, orgId, userId),
      ]).then(([issuer, subject]) => includesReportAccounts(issuer, subject)) : !other,
    ]);
    const accounts = records.map(record => ({
      id: record.id, label: record.displayName || record.id,
      permissions: eligibleNickPermissions(record, users),
    }));
    const accountPermissions = new Set(accounts.flatMap(account => account.permissions));
    const groups = publicPatCatalog((item, groupId) => {
      if (!enabled) return 'issuance_disabled';
      if (item.personalOnly && other) return 'personal_only';
      if (!canIssue || !allowsTool(issuing, item) || !allowsTool(principal, item) ||
          !canDelegateTool(issuing, principal, patToolDefinition(item.name)!)) return 'missing_permission';
      if (groupId === 'reports_read' && !reportScopeAllowed) return 'missing_permission';
      if (item.nick && !accountPermissions.has(item.nick.permission)) return 'no_eligible_nick';
      if (item.name === 'send_attachments' && !upload) return 'tool_unavailable';
    });
    const { maxTokenAgeDays, allowNonExpiringTokens } = policy;
    return { groups, accounts, defaultTokenAgeDays, maxTokenAgeDays, allowNonExpiringTokens };
  }, { userId: actorId });
}

function issueSelection(issuing: Principal, principal: Principal, input: IssueTokenInput) {
  const groups = patToolGroups.filter(group => input.toolGroups.includes(group.id));
  if (groups.length !== input.toolGroups.length ||
      groups.some(group => !!group.accountBound !== (input.zaloAccountIds.length > 0))) {
    rejected(400, 'MCP_TOKEN_RESTRICTION_UNAVAILABLE');
  }
  const requested = input.toolNames && new Set(input.toolNames);
  const selected = groups.map(group => group.tools.filter(definition =>
    (!requested || requested.has(definition.name)) && input.scopes.includes(definition.scope) &&
    availablePatOperations(definition.name).length));
  const candidates = selected.flat();
  if (selected.some(tools => !tools.length) || (requested && candidates.length !== requested.size) ||
      input.scopes.some(scope => !candidates.some(item => item.scope === scope))) {
    rejected(400, 'MCP_TOKEN_SCOPE_UNAVAILABLE');
  }
  const allowed = selected.map(tools => tools.filter(definition =>
    allowsTool(issuing, definition) && allowsTool(principal, definition) &&
    canDelegateTool(issuing, principal, patToolDefinition(definition.name)!)));
  const items = allowed.flat();
  if (allowed.some(tools => !tools.length) || (requested && items.length !== requested.size) ||
      input.scopes.some(scope => !items.some(item => item.scope === scope))) forbidden();
  return items;
}

async function selectToken(tx: TxClient, actor: AdministrationPrincipal, issuing: Principal, principal: Principal,
  input: IssueTokenInput, policy: Awaited<ReturnType<typeof workspacePolicy>>, now: Date, canUpload: CanUpload) {
  const principalScopeHash = await issuerCeiling(tx, issuing, principal, input.toolGroups, input.zaloAccountIds);
  const issuerScopeHash = issuing.identity.id === principal.identity.id ? null : issuerCeilingHash(issuing);
  const selected = issueSelection(issuing, principal, input);
  const accounts = await activeNickIds(tx, actor.orgId, input.zaloAccountIds,
    [actor.id, principal.identity.id], strongestNickPermission(selected));
  if (accounts.length !== input.zaloAccountIds.length) forbidden();
  const tools = selected.map(item => item.name);
  if (input.toolNames && tools.includes('send_attachments') && !await canUpload(principal.identity.id)) {
    rejected(400, 'MCP_TOKEN_TOOL_UNAVAILABLE');
  }
  const operationGrants = selected.flatMap(item => availablePatOperations(item.name).map(operation => patOperationGrant(item.name, operation)));
  const expiry = expiresAt(input, policy, now);
  const selectionVersion = hash(JSON.stringify([actor.orgId, actor.id, principal.identity.id, principal.identity.tv,
    principalScopeHash, issuerScopeHash, policy.version, input.principalType, input.label, input.expiresAt,
    [...input.toolGroups].sort(), [...input.scopes].sort(), [...accounts].sort(), operationGrants]));
  return { principalScopeHash, issuerScopeHash, tools, operationGrants, expiresAt: expiry, selectionVersion };
}

async function auditToken(tx: TxClient, orgId: string, actorId: string, operation: string, tokenId: string,
  changedFields?: string[], reason?: string) {
  await writeWorkspaceMcpAudit({ orgId, actorId, source: 'settings', outcome: 'success', operation,
    connectionId: tokenId, traceId: randomUUID(), reason, details: { changedFields } }, tx);
}

function authorizeIssuance(actor: AdministrationPrincipal, input: IssueTokenInput, issuance: () => boolean,
  canUpload: CanUpload, preview: true): Promise<{
    tools: string[]; scopes: string[]; toolGroups: string[]; zaloAccountIds: string[]; expiresAt: Date | null;
    selectionVersion: string;
  }>;
function authorizeIssuance(actor: AdministrationPrincipal, input: IssueTokenInput, issuance: () => boolean,
  canUpload: CanUpload, preview: false): Promise<{ token: ReturnType<typeof project>; secret: string }>;
function authorizeIssuance(actor: AdministrationPrincipal, input: IssueTokenInput, issuance: () => boolean,
  canUpload: CanUpload, preview: boolean) {
  const { orgId, id: actorId } = actor;
  const userId = input.userId ?? actorId;
  const includesExpandedGroup = patToolGroups.some(group => group.rollout && input.toolGroups.includes(group.id));
  return withTenant(orgId, () => withAdministration(actor, [], async (tx, manager) => {
    await requireCurrentGrant(tx, manager, 'mcp_token', 'create');
    if (userId !== actorId) await requireWorkspaceManagement(tx, manager);
    await lockMcpWorkspace(tx, orgId);
    if (!issuance()) rejected(403, 'MCP_TOKEN_ISSUANCE_DISABLED');
    const policy = await workspacePolicy(orgId, tx);
    if (!policy.enabled) rejected(403, 'MCP_WORKSPACE_PAUSED');
    const { issuing, principal } = await issuancePrincipals(tx, orgId, actorId, userId);
    const now = new Date();
    const selected = await selectToken(tx, actor, issuing, principal, input, policy, now, canUpload);
    const { selectionVersion, ...snapshot } = selected;
    const { zaloAccountIds, toolGroups, scopes } = input;
    if (preview) {
      return { tools: selected.tools, expiresAt: selected.expiresAt, scopes, toolGroups, zaloAccountIds,
        selectionVersion };
    }
    if ((input.toolNames || includesExpandedGroup) && !input.selectionVersion) rejected(400, 'MCP_TOKEN_PREVIEW_REQUIRED');
    if (input.selectionVersion && selectionVersion !== input.selectionVersion) rejected(409, 'MCP_TOKEN_SELECTION_CHANGED');

    const { secret, ...verifier } = createSecret();
    const token = await tx.mcpAccessToken.create({
      data: { ...snapshot, orgId, userId, createdBy: actorId, label: input.label, ...verifier,
        principalVersion: principal.identity.tv, principalType: input.principalType, scopes, operations: [],
        zaloAccountIds, toolGroups, issuedAt: now },
      select: tokenFields,
    });
    await auditToken(tx, orgId, actorId, 'token_issue', token.id);
    return { token: project(token, 'active'), secret };
  }), { userId: actorId });
}

export function previewMcpToken(actor: AdministrationPrincipal, input: IssueTokenInput, issuance: () => boolean, canUpload = noUpload) {
  return authorizeIssuance(actor, input, issuance, canUpload, true);
}

export function issueMcpToken(actor: AdministrationPrincipal, input: IssueTokenInput, issuance: () => boolean, canUpload = noUpload) {
  return authorizeIssuance(actor, input, issuance, canUpload, false);
}

type CombinedExclusion = {
  code: string; tool?: string; groupId?: string; accountId?: string; operation?: CombinedTokenOperation;
};

async function combinedNickSelection(tx: TxClient, issuing: Principal, principal: Principal, selection: TokenNickSelection,
  hasPreview: boolean) {
  const { orgId, id } = principal.identity;
  const issuerId = issuing.identity.id;
  if (selection.mode === 'none') return { selectedIds: [], visibleIds: new Set<string>(), eligible: emptyNickGrants() };
  const users = [...new Set([id, issuerId])];
  const selectedIds = selection.mode === 'selected' ? [...selection.accountIds].sort() : undefined;
  const nicks = await tx.zaloAccount.findMany({
    where: { orgId, ...(selectedIds ? { id: { in: selectedIds } }
      : { archivedAt: null, privacyMode: 'sub', AND: users.map(userId => zaloContentWhere(userId)) }) },
    select: { id: true, ownerUserId: true, archivedAt: true, privacyMode: true,
      access: { where: { userId: { in: users } }, select: { userId: true, permission: true } } },
    take: maxTokenNicks + 1, orderBy: { id: 'asc' },
  });
  if (selectedIds && nicks.length !== selectedIds.length) {
    if (hasPreview) rejected(409, 'MCP_TOKEN_SELECTION_CHANGED');
    forbidden();
  }
  if (nicks.length > maxTokenNicks) {
    if (hasPreview) rejected(409, 'MCP_TOKEN_SELECTION_CHANGED');
    rejected(400, 'MCP_TOKEN_NICK_LIMIT');
  }
  const visibleIds = new Set<string>();
  const eligible = emptyNickGrants();
  for (const nick of nicks) {
    if (nick.archivedAt || nick.privacyMode !== 'sub') continue;
    if (eligibleNickPermissions(nick, [issuerId]).length) visibleIds.add(nick.id);
    for (const permission of eligibleNickPermissions(nick, users)) eligible[permission].push(nick.id);
  }
  return { selectedIds: selectedIds ?? eligible.read, visibleIds, eligible };
}

function normalizedSelection(selection: TokenSelection): TokenSelection {
  return selection.mode !== 'custom' ? selection : {
    mode: 'custom', groupIds: [...selection.groupIds].sort(), includeTools: [...selection.includeTools].sort(),
    excludeTools: [...selection.excludeTools].sort(),
  };
}

async function combinedRequestedTools(tx: TxClient, orgId: string, selection: TokenSelection, hasPreview: boolean) {
  const required = new Set<string>();
  const excluded: CombinedExclusion[] = [];
  if (selection.mode === 'full') return { requestsTool: () => true, required, excluded };
  const selectionRules = selection.mode === 'template'
    ? await resolveTokenTemplate(tx, orgId, selection.templateId, selection.templateVersion) : selection;
  if ('requiredTools' in selectionRules) {
    for (const name of selectionRules.requiredTools) required.add(name);
  }
  const groups = new Set(selectionRules.groupIds);
  const include = new Set(selectionRules.includeTools);
  const exclude = new Set(selectionRules.excludeTools);
  if (groups.size !== selectionRules.groupIds.length || include.size !== selectionRules.includeTools.length ||
      exclude.size !== selectionRules.excludeTools.length) rejected(400, 'MCP_TOKEN_SCOPE_UNAVAILABLE');

  const unknownGroups = [...groups].filter(id => !patToolGroups.some(group => group.id === id));
  if (selection.mode === 'custom' && (unknownGroups.length || [...include, ...exclude].some(name => !patToolDefinition(name)))) {
    if (hasPreview) rejected(409, 'MCP_TOKEN_SELECTION_CHANGED');
    rejected(400, 'MCP_TOKEN_SCOPE_UNAVAILABLE');
  }
  for (const groupId of unknownGroups) excluded.push({ groupId, code: 'tool_unavailable' });
  for (const tool of include) {
    if (!exclude.has(tool) && !patToolDefinition(tool)) excluded.push({ tool, code: 'tool_unavailable' });
  }
  return { requestsTool: (name: string, groupId: string) => !exclude.has(name) && (include.has(name) || groups.has(groupId)),
    required, excluded };
}

async function selectCombinedToken(tx: TxClient, issuing: Principal, principal: Principal, input: CombinedIssueTokenInput,
  policy: Awaited<ReturnType<typeof workspacePolicy>>, now: Date, canUpload: CanUpload) {
  const { orgId, id } = principal.identity;
  const other = issuing.identity.id !== id;
  if (input.principalType === 'service' && !other) rejected(400, 'INVALID_MCP_TOKEN');
  checkDelegation(issuing, principal);
  const selection = normalizedSelection(input.selection);
  const nickSelection = input.nickSelection.mode === 'selected'
    ? { mode: 'selected' as const, accountIds: [...input.nickSelection.accountIds].sort() } : input.nickSelection;
  const { requestsTool, required, excluded } = await combinedRequestedTools(tx, orgId, selection, !!input.selectionVersion);
  const includesReports = patToolGroups.find(group => group.id === 'reports_read')?.tools.some(tool =>
    requestsTool(tool.name, 'reports_read'));
  const [nicks, reports, issuerReports, uploaded] = await Promise.all([
    combinedNickSelection(tx, issuing, principal, nickSelection, !!input.selectionVersion),
    includesReports ? reportAccountIds(tx, orgId, id) : undefined,
    includesReports && other && issuing.admin ? reportAccountIds(tx, orgId, issuing.identity.id) : undefined,
    requestsTool('send_attachments', 'chat_send') && canUpload(id),
  ]);
  const reportScopeAllowed = !other || (!!issuerReports && !!reports && includesReportAccounts(issuerReports, reports));
  const catalog = publicPatCatalog((item, groupId) => {
    const definition = patToolDefinition(item.name)!;
    if (other && definition.personalOnly) return 'personal_only';
    if (!allowsTool(issuing, definition) || !allowsTool(principal, definition) ||
        !canDelegateTool(issuing, principal, definition) || (groupId === 'reports_read' && !reportScopeAllowed)) return 'missing_permission';
    if (definition.nick && !nicks.eligible[definition.nick.permission].length) return 'no_eligible_nick';
    if (item.name === 'send_attachments' && !uploaded) return 'tool_unavailable';
  });
  const tools: CombinedTokenTool[] = [];
  const nickGrants = emptyNickGrants();
  let partial = excluded.length > 0;
  for (const group of catalog) {
    for (const entry of group.tools) {
      if (!requestsTool(entry.name, group.id)) continue;
      const definition = patToolDefinition(entry.name)!;
      if (selection.mode !== 'full' && !definition.nick && other && !issuing.admin) forbidden();
      const identification = { tool: entry.name, groupId: group.id };
      const permission = definition.nick?.permission;
      if (entry.reason) {
        excluded.push({ ...identification, code: entry.reason });
        if (selection.mode !== 'full' || (entry.reason === 'no_eligible_nick' && nickSelection.mode !== 'none')) partial = true;
        if (entry.reason !== 'no_eligible_nick') continue;
      }
      if (permission) {
        const eligibleIds = new Set(nicks.eligible[permission]);
        for (const accountId of nicks.selectedIds) {
          if (eligibleIds.has(accountId)) continue;
          excluded.push({ ...identification, code: 'nick_permission_missing',
            ...(nicks.visibleIds.has(accountId) && { accountId }) });
          partial = true;
        }
      }
      if (entry.reason) continue;
      const available = availablePatOperations(entry.name);
      const operations = available.map(describePatOperation);
      for (const unavailable of definition.operations.filter(operation => !available.includes(operation))) {
        excluded.push({ ...identification, code: 'operation_unavailable', operation: describePatOperation(unavailable) });
        if (selection.mode !== 'full') partial = true;
      }
      const detail = { name: entry.name, groupId: group.id, scope: entry.scope, operations };
      if (permission) nickGrants[permission] = nicks.eligible[permission];
      tools.push(permission ? { ...detail, scopeMode: 'nick', nickPermission: permission } : { ...detail, scopeMode: 'workspace' });
    }
  }
  const missingRequiredTools = [...required].filter(name => !tools.some(item => item.name === name));
  for (const tool of missingRequiredTools) {
    if (!excluded.some(item => item.tool === tool)) excluded.push({ tool, code: 'tool_unavailable' });
  }
  const reportsGranted = tools.some(tool => tool.groupId === 'reports_read');
  const snapshot: CombinedTokenSnapshot = { version: 2, selection, nickSelection, tools, nickGrants,
    ...(reportsGranted && { reportAccountIds: reports! }) };
  const principalScopeHash = scopeCeiling(principal);
  const issuerScopeHash = other ? issuerCeilingHash(issuing) : null;
  const expiry = expiresAt(input, policy, now);
  const selectionVersion = hash(JSON.stringify([
    orgId, issuing.identity.id, issuing.identity.tv, id, principal.identity.tv, principalScopeHash, issuerScopeHash,
    policy.version, input.principalType, input.label, input.expiresAt === null ? null : input.expiresAt?.toISOString() ?? 'default',
    snapshot, nicks.selectedIds, nicks.eligible, issuerReports, excluded, missingRequiredTools,
  ]));
  const preview = { scopeMode: combinedScopeMode(tools), tools, nickGrants, excluded, missingRequiredTools,
    requiresPartialConfirmation: partial || !!missingRequiredTools.length, expiresAt: expiry, selectionVersion };
  return { snapshot, preview, principalScopeHash, issuerScopeHash };
}

type CombinedPreview = Awaited<ReturnType<typeof selectCombinedToken>>['preview'] & {
  replacementDiff?: ReturnType<typeof describeReplacement>;
};

function authorizeCombinedIssuance(actor: AdministrationPrincipal, input: CombinedIssueTokenInput, issuance: () => boolean,
  canUpload: CanUpload, previewOnly: true): Promise<CombinedPreview>;
function authorizeCombinedIssuance(actor: AdministrationPrincipal, input: CombinedIssueTokenInput, issuance: () => boolean,
  canUpload: CanUpload, previewOnly: false): Promise<{ token: ReturnType<typeof project>; secret: string }>;
function authorizeCombinedIssuance(actor: AdministrationPrincipal, input: CombinedIssueTokenInput, issuance: () => boolean,
  canUpload: CanUpload, previewOnly: boolean) {
  const { orgId, id: actorId } = actor;
  const userId = input.userId ?? actorId;
  return withTenant(orgId, () => withAdministration(actor, [], async (tx, manager) => {
    await requireCurrentGrant(tx, manager, 'mcp_token', 'create');
    if (userId !== actorId) await requireWorkspaceManagement(tx, manager);
    await lockMcpWorkspace(tx, orgId);
    if (!issuance() || !isMcpPatCombinedEnabled()) rejected(403, 'MCP_TOKEN_ISSUANCE_DISABLED');
    const policy = await workspacePolicy(orgId, tx);
    if (!policy.enabled) rejected(403, 'MCP_WORKSPACE_PAUSED');
    if (!previewOnly && !input.selectionVersion) rejected(400, 'MCP_TOKEN_PREVIEW_REQUIRED');
    const { issuing, principal } = await issuancePrincipals(tx, orgId, actorId, userId);
    const replacement = input.replacement;
    const original = replacement && await readReplacementSource(tx, orgId, userId, input.principalType, replacement, !previewOnly);
    let request = input;
    if (original && replacement?.mode === 'copy') {
      const reports = original.grants.tools.some(tool => tool.groupId === 'reports_read')
        ? await reportAccountIds(tx, orgId, userId) : undefined;
      if (scopeCeiling(principal, original.snapshot ? undefined : reports) !== original.source.principalScopeHash) {
        rejected(409, 'MCP_TOKEN_REPLACEMENT_SOURCE_CHANGED');
      }
      const retainReports = !original.snapshot || JSON.stringify(original.snapshot.reportAccountIds) === JSON.stringify(reports);
      const included = original.grants.tools.filter(tool =>
        patToolDefinition(tool.name) && (retainReports || tool.groupId !== 'reports_read')).map(tool => tool.name);
      const sourceNicks = [...new Set(Object.values(original.grants.nickGrants).flat())];
      const eligibleNicks = await activeNickIds(tx, orgId, sourceNicks, [actorId, userId], 'read');
      request = { ...input, selection: { mode: 'custom', groupIds: [], includeTools: included, excludeTools: [] },
        nickSelection: eligibleNicks.length ? { mode: 'selected', accountIds: eligibleNicks } : { mode: 'none' } };
    }
    const now = new Date();
    const selected = await selectCombinedToken(tx, issuing, principal, request, policy, now, canUpload);
    const { principalScopeHash, issuerScopeHash } = selected;
    const preview: CombinedPreview = selected.preview;
    let snapshot = selected.snapshot;
    if (original && replacement) {
      if (replacement.mode === 'copy') {
        snapshot = capReplacementGrant(snapshot, original.grants);
        if (!snapshot.tools.some(tool => tool.groupId === 'reports_read')) delete snapshot.reportAccountIds;
        if (original.snapshot) {
          snapshot.selection = original.snapshot.selection;
          snapshot.nickSelection = original.snapshot.nickSelection;
        }
      }
      preview.tools = snapshot.tools;
      preview.nickGrants = snapshot.nickGrants;
      preview.scopeMode = combinedScopeMode(snapshot.tools);
      const sourceRow = await tx.mcpAccessToken.findFirstOrThrow({ where: { id: original.source.id, orgId }, select: tokenFields });
      const sourceCurrent = await effectiveSelection(tx, sourceRow, principal);
      const sourceRestricted = !currentExpiry(sourceRow, policy, now) ||
        sourceCurrent.operationGrants.length < original.grants.tools.reduce((total, tool) => total + tool.operations.length, 0) ||
        nickPermissions.some(permission => (sourceCurrent.accounts.get(permission)?.length ?? 0) < original.grants.nickGrants[permission].length);
      preview.replacementDiff = describeReplacement(original.grants, snapshot, sourceRestricted);
      const { removed } = preview.replacementDiff;
      preview.requiresPartialConfirmation ||= removed.tools.length > 0 || removed.operations.length > 0 || removed.nicks.length > 0;
      preview.selectionVersion = hash(JSON.stringify([preview.selectionVersion, replacement, input.selection,
        input.nickSelection, snapshot, preview.replacementDiff]));
    }
    if (previewOnly) return preview;
    if (preview.selectionVersion !== input.selectionVersion) rejected(409, 'MCP_TOKEN_SELECTION_CHANGED');
    if (!snapshot.tools.length) rejected(400, 'MCP_TOKEN_SCOPE_UNAVAILABLE');
    if (preview.requiresPartialConfirmation && !input.acceptPartial) rejected(400, 'MCP_TOKEN_PARTIAL_CONFIRMATION_REQUIRED');
    const { secret, ...verifier } = createSecret();
    const token = await tx.mcpAccessToken.create({
      data: { orgId, userId, createdBy: actorId, label: input.label, ...verifier, issuedAt: now, expiresAt: preview.expiresAt,
        principalVersion: principal.identity.tv, principalType: input.principalType, principalScopeHash, issuerScopeHash,
        ...(replacement && { replacementOf: replacement.sourceTokenId, replacementRequestId: replacement.requestId }),
        combinedSnapshot: snapshot, toolGroups: [], tools: [], scopes: [], zaloAccountIds: [], operations: [], operationGrants: [] },
      select: tokenFields,
    });
    if (replacement) {
      await writeWorkspaceMcpAudit({ orgId, actorId, source: 'settings', operation: 'token_replace', connectionId: token.id,
        traceId: randomUUID(), outcome: 'success', details: { resourceType: 'mcp_token', resourceId: replacement.sourceTokenId } }, tx);
    } else {
      await auditToken(tx, orgId, actorId, 'token_issue', token.id);
    }
    return { token: project(token, 'active', snapshot), secret };
  }), { userId: actorId });
}

export function previewCombinedMcpToken(actor: AdministrationPrincipal, input: CombinedIssueTokenInput,
  issuance: () => boolean, canUpload = noUpload) {
  return authorizeCombinedIssuance(actor, input, issuance, canUpload, true);
}

export function issueCombinedMcpToken(actor: AdministrationPrincipal, input: CombinedIssueTokenInput,
  issuance: () => boolean, canUpload = noUpload) {
  return authorizeCombinedIssuance(actor, input, issuance, canUpload, false);
}

type EffectiveSelection = {
  tools: string[];
  operationGrants: string[];
  accounts: Map<NickPermission, string[]>;
  combined?: CombinedGrantProjection;
};
const emptySelection = (): EffectiveSelection => ({ tools: [], operationGrants: [], accounts: new Map() });

type SelectionLookups = {
  principal: (id: string) => Promise<Principal | null>;
  reports: (id: string) => Promise<string[]>;
};

function currentCombinedDefinition(tool: CombinedTokenTool, groupId: string | undefined) {
  const definition = patToolDefinition(tool.name);
  return definition && tool.groupId === groupId && tool.scope === definition.scope &&
    tool.nickPermission === definition.nick?.permission ? definition : undefined;
}

function currentToolGroupIds() {
  return new Map(patToolGroups.flatMap(group => group.tools.map(tool => [tool.name, group.id] as const)));
}

async function effectiveCombinedSelection(db: TxClient, token: Token, snapshot: CombinedTokenSnapshot, principal: Principal,
  issuing: Principal | null, lookups: SelectionLookups): Promise<EffectiveSelection> {
  const users = issuing ? [token.userId, issuing.identity.id] : [token.userId];
  const groups = currentToolGroupIds();
  const reportAccounts = snapshot.reportAccountIds && await lookups.reports(token.userId);
  const reportsAllowed = !snapshot.reportAccountIds || (!!reportAccounts &&
    JSON.stringify(reportAccounts) === JSON.stringify(snapshot.reportAccountIds) &&
    (!issuing || !reportAccounts.length || includesReportAccounts(await lookups.reports(issuing.identity.id), reportAccounts)));
  const entries = snapshot.tools.flatMap(tool => {
    const definition = currentCombinedDefinition(tool, groups.get(tool.name));
    if (!definition || (tool.groupId === 'reports_read' && !reportsAllowed) || !allowsTool(principal, definition) ||
        (issuing && (!allowsTool(issuing, definition) || !canDelegateTool(issuing, principal, definition)))) return [];
    const saved = new Set(tool.operations.map(operation => operation.method + ' ' + operation.path));
    const operations = availablePatOperations(tool.name).filter(operation => saved.has(operation)).map(describePatOperation);
    return operations.length ? [{ ...tool, operations }] : [];
  });
  const permissions = [...new Set(entries.flatMap(item => item.nickPermission ? [item.nickPermission] : []))];
  const accounts = new Map(await Promise.all(permissions.map(async permission =>
    [permission, await activeNickIds(db, token.orgId, snapshot.nickGrants[permission], users, permission)] as const)));
  const effective = entries.filter(item => !item.nickPermission || accounts.get(item.nickPermission)?.length);
  return {
    tools: effective.map(item => item.name),
    operationGrants: effective.flatMap(item => item.operations.map(operation => patOperationGrant(item.name, operation.method + ' ' + operation.path))),
    accounts,
    combined: { tools: effective, nickGrants: { ...emptyNickGrants(), ...Object.fromEntries(accounts) } },
  };
}

async function effectiveSelection(db: TxClient, token: Token, principal: Principal,
  lookups: SelectionLookups = { principal: id => loadPrincipal(db, token.orgId, id),
    reports: id => reportAccountIds(db, token.orgId, id) }): Promise<EffectiveSelection> {
  if (!canUse(principal, ['mcp', 'access']) || principal.identity.tv !== token.principalVersion) return emptySelection();
  const combined = token.combinedSnapshot !== null;
  if (combined && (!isMcpPatCombinedEnabled() ||
      (token.createdBy === token.userId) !== (token.issuerScopeHash === null))) return emptySelection();
  const reportAccounts = !combined && token.toolGroups.includes('reports_read') ? await lookups.reports(token.userId) : undefined;
  if (scopeCeiling(principal, reportAccounts) !== token.principalScopeHash) return emptySelection();
  let issuing: Principal | null = null;
  if (token.issuerScopeHash !== null) {
    issuing = await lookups.principal(token.createdBy);
    if (!issuing || !canIssueToken(issuing) || !canManageWorkspace(issuing) ||
        issuerCeilingHash(issuing) !== token.issuerScopeHash) return emptySelection();
    if (reportAccounts?.length && !includesReportAccounts(await lookups.reports(token.createdBy), reportAccounts)) return emptySelection();
  }
  if (combined) {
    const snapshot = readCombinedTokenSnapshot(token.combinedSnapshot);
    if (!snapshot || token.tools.length || token.scopes.length || token.operations.length || token.operationGrants.length) return emptySelection();
    return effectiveCombinedSelection(db, token, snapshot, principal, issuing, lookups);
  }
  const pairs = new Set(pairedGrants(token));
  const entries = token.tools.flatMap(name => {
    const definition = patToolDefinition(name);
    if (!definition || !token.scopes.includes(definition.scope) || !allowsTool(principal, definition) ||
        (definition.personalOnly && token.createdBy !== token.userId) ||
        (issuing && !allowsTool(issuing, definition))) return [];
    const grants = availablePatOperations(name).map(operation => patOperationGrant(name, operation))
      .filter(pair => pairs.has(pair));
    return grants.length ? [{ name, grants, permission: definition.nick?.permission }] : [];
  });
  const users = issuing ? [token.userId, issuing.identity.id] : [token.userId];
  const permissions = [...new Set(entries.flatMap(item => item.permission ? [item.permission] : []))];
  const accounts = new Map(await Promise.all(permissions.map(async permission =>
    [permission, await activeNickIds(db, token.orgId, token.zaloAccountIds, users, permission)] as const)));
  const active = entries.filter(item => item.permission
    ? (accounts.get(item.permission)?.length ?? 0) > 0 : !token.zaloAccountIds.length);
  return { tools: active.map(item => item.name), operationGrants: active.flatMap(item => item.grants), accounts };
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
    const { tools, operationGrants, accounts } = await effectiveSelection(prisma, token, principal);
    const now = new Date();
    if (!currentExpiry(token, policy, now)) return null;
    const scopes = [...new Set(tools.map(tool => patToolDefinition(tool)!.scope))];
    const nickAccountsByTool = new Map(tools.flatMap(name => {
      const permission = patToolDefinition(name)?.nick?.permission;
      return permission ? [[name, accounts.get(permission) ?? []] as const] : [];
    }));
    const result = { identity: principal.identity, scopes, tools, operationGrants, nickAccountsByTool,
      zaloAccountIds: token.combinedSnapshot === null ? token.zaloAccountIds : [...new Set([...accounts.values()].flat())].sort(),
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

export async function validateMcpPatDispatch(input: PatDispatch, tx?: TxClient,
  onNickScope?: (accountIds: readonly string[]) => void): Promise<boolean> {
  const { orgId, actorId, connectionId, generation, tool, operation, url } = input;
  if (!isMcpPatEnabled() || !connectionId || !Number.isSafeInteger(generation)) return false;
  const db = tx ?? prisma;
  return withTenant(orgId, async () => {
    const token = await db.mcpAccessToken.findFirst({ where: { id: connectionId, orgId, userId: actorId, generation, revokedAt: null }, select: tokenFields });
    if (!token) return false;
    const [policy, principal] = await Promise.all([workspacePolicy(orgId, db), loadPrincipal(db, orgId, actorId)]);
    if (!policy.enabled || !principal || !currentExpiry(token, policy, new Date())) return false;
    const { tools, operationGrants, accounts } = await effectiveSelection(db, token, principal);
    if (!tools.length) return false;
    if (!operation) return !tool || tools.includes(tool);
    const definition = tool && patToolDefinition(tool);
    if (!definition) return false;
    const accountIds = definition.nick ? accounts.get(definition.nick.permission) ?? [] : [];
    if (!patAllowsOperation({ tools, operationGrants, zaloAccountIds: accountIds }, operation, tool, url)) return false;
    if (!definition.nick) return true;
    const id = patResourceId(definition, url!);
    if (definition.nick.viaConversation) {
      const record = await db.conversation.findFirst({ where: {
        id, orgId, zaloAccountId: { in: accountIds }, deletedAt: null,
        zaloAccount: { orgId, archivedAt: null, privacyMode: 'sub', ...zaloContentWhere(actorId, definition.nick.permission) },
      }, select: { id: true } });
      if (!record) return false;
    } else if (definition.nick.viaFriend) {
      const record = await db.friend.findFirst({ where: {
        id, orgId, zaloAccountId: { in: accountIds }, removedAt: null,
      }, select: { id: true } });
      if (!record) return false;
    } else if (id && !accountIds.includes(id)) {
      return false;
    }
    onNickScope?.(accountIds);
    return true;
  }, { userId: actorId });
}

function projectionContext(orgId: string, enabled: boolean) {
  let policy: ReturnType<typeof workspacePolicy> | undefined;
  const principals = new Map<string, ReturnType<typeof loadPrincipal>>();
  const reportAccounts = new Map<string, ReturnType<typeof reportAccountIds>>();
  const now = new Date();
  const lookups: SelectionLookups = {
    principal(id) {
      const current = principals.get(id) ?? loadPrincipal(prisma, orgId, id);
      principals.set(id, current);
      return current;
    },
    reports(id) {
      const current = reportAccounts.get(id) ?? reportAccountIds(prisma, orgId, id);
      reportAccounts.set(id, current);
      return current;
    },
  };
  return async (token: Token) => {
    if (token.revokedAt) return project(token, 'revoked');
    const limits = await (policy ??= workspacePolicy(orgId, prisma));
    if (!currentExpiry(token, limits, now)) return project(token, 'expired');
    if (token.combinedSnapshot !== null && !isMcpPatCombinedEnabled()) return project(token, 'disabled');
    const current = await lookups.principal(token.userId);
    const effective = current && await effectiveSelection(prisma, token, current, lookups);
    if (!effective || !effective.tools.length) return project(token, 'access_lost');
    if (!limits.enabled) return project(token, 'paused');
    return enabled ? project(token, 'active', effective.combined) : project(token, 'disabled');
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

async function allowCombinedRotation(tx: TxClient, snapshot: CombinedTokenSnapshot, issuing: Principal, principal: Principal) {
  checkDelegation(issuing, principal);
  const groups = currentToolGroupIds();
  if (snapshot.tools.some(tool => {
    const definition = currentCombinedDefinition(tool, groups.get(tool.name));
    return !definition || !allowsTool(issuing, definition) || !allowsTool(principal, definition) ||
      !canDelegateTool(issuing, principal, definition);
  })) forbidden();
  const { orgId, id } = principal.identity;
  const actorId = issuing.identity.id;
  const users = [...new Set([actorId, id])];
  if (snapshot.reportAccountIds && actorId !== id &&
      !includesReportAccounts(await reportAccountIds(tx, orgId, actorId), snapshot.reportAccountIds)) forbidden();
  const permitted = await Promise.all(nickPermissions.map(async permission => {
    const cap = snapshot.nickGrants[permission];
    return (await activeNickIds(tx, orgId, cap, users, permission)).length === cap.length;
  }));
  if (!permitted.every(Boolean)) forbidden();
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
    const combined = token.combinedSnapshot !== null;
    if (combined && !isMcpPatCombinedEnabled()) rejected(403, 'MCP_TOKEN_ISSUANCE_DISABLED');
    const effective = await effectiveSelection(tx, token, principal);
    if (!effective.tools.length) return forbidden();
    if (combined) {
      const snapshot = readCombinedTokenSnapshot(token.combinedSnapshot);
      if (!snapshot) return forbidden();
      await allowCombinedRotation(tx, snapshot, issuing, principal);
    } else {
      const ceiling = await issuerCeiling(tx, issuing, principal, token.toolGroups, token.zaloAccountIds);
      if (ceiling !== token.principalScopeHash) return forbidden();
      const definitions = token.tools.map(patToolDefinition);
      if (definitions.some(definition => !definition || !allowsTool(issuing, definition) || !allowsTool(principal, definition) ||
          !canDelegateTool(issuing, principal, definition))) return forbidden();
      const accounts = await activeNickIds(tx, orgId, token.zaloAccountIds, [actorId, token.userId],
        strongestNickPermission(definitions.filter(item => item !== undefined)));
      if (accounts.length !== token.zaloAccountIds.length) return forbidden();
    }
    const { secret, ...verifier } = createSecret();
    const now = new Date();
    const [rotated] = await tx.mcpAccessToken.updateManyAndReturn({
      where: { ...where, userId: token.userId, generation: input.expectedGeneration, revokedAt: null },
      data: { ...verifier, generation: { increment: 1 }, issuedAt: now, expiresAt: expiresAt(input, policy, now), lastUsedAt: null },
      select: tokenFields,
    });
    if (!rotated) return rejected(409, 'MCP_TOKEN_CHANGED');
    await auditToken(tx, orgId, actorId, 'token_rotate', id, ['generation', 'expiresAt']);
    return { token: project(rotated, 'active', effective.combined), secret };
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
