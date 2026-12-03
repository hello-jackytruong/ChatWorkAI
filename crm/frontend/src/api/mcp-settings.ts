import { api } from '@/api/index';

export type McpScope = 'mine' | 'workspace';
export type McpFilters = Record<string, string>;

export interface McpCapabilities {
  canManage: boolean;
  canViewWorkspace: boolean;
  canViewAudit: boolean;
  canViewAllAudit: boolean;
  hasOwnConnections: boolean;
  workspaceEnabled: boolean;
  canCreateToken?: boolean;
  canRotateToken?: boolean;
  hasOwnTokens?: boolean;
  patEnabled?: boolean;
  patIssuanceEnabled?: boolean;
  patCombinedEnabled?: boolean;
  mcpUrl?: string;
  transportStatus?: 'available' | 'unavailable' | 'disabled';
}

export interface McpPolicy {
  enabled: boolean;
  version: number;
  updatedAt: string | null;
  updatedBy?: string | null;
}

export interface McpConnection {
  id: string;
  source: 'oauth';
  userId: string;
  userName?: string | null;
  clientId: string;
  clientName?: string | null;
  scopes: string[];
  consentedAt: string | null;
  connectedAt: string | null;
  lastUsedAt: string | null;
  status: string;
  expiresAt: string | null;
  revokedAt: string | null;
  cleanupPending?: boolean;
}

export interface McpAuditEvent {
  id: string;
  traceId: string;
  source: string;
  actorId: string | null;
  clientId: string | null;
  connectionId: string | null;
  tool: string | null;
  operation: string | null;
  outcome: string;
  reason: string | null;
  durationMs: number | null;
  details: {
    resourceType?: string;
    resourceId?: string;
    changedFields?: string[];
    operationId?: string;
    parentTraceId?: string;
    assistantRunId?: string;
    toolAttemptId?: string;
    httpStatus?: number;
    items?: { outcome: string; operationId?: string; httpStatus?: number }[];
  } | null;
  createdAt: string;
  updatedAt: string | null;
}

export interface McpPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface McpAccessToken {
  id: string;
  userId: string;
  createdBy: string;
  label: string;
  fingerprint: string;
  principalType: 'personal' | 'service';
  toolGroups: string[];
  tools: string[];
  scopes: string[];
  zaloAccountIds: string[];
  createdAt: string;
  issuedAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  generation: number;
  scopeMode?: McpTokenScopeMode;
  selection?: McpTokenSelection;
  nickSelection?: McpTokenNickSelection;
  granted?: McpTokenGrant;
  effective?: McpTokenGrant;
  replacementOf?: string | null;
  status: 'active' | 'paused' | 'access_lost' | 'expired' | 'revoked' | 'disabled';
}

export type McpNickPermission = 'read' | 'chat' | 'admin';

export interface McpCatalogTool {
  name: string;
  scope: string;
  available: boolean;
  reason?: string;
  nickPermission?: McpNickPermission;
  webPath?: string;
  requiredGrants?: string[];
  anyGrants?: string[];
  organizationAdmin?: boolean;
  personalOnly?: boolean;
}

export interface McpCatalogGroup {
  id: string;
  label: string;
  description?: string;
  scopes: string[];
  allowsAccountRestriction: boolean;
  requiresAccountRestriction?: boolean;
  toolCount: number;
  tools?: McpCatalogTool[];
}

export interface McpCatalogAccount {
  id: string;
  label: string;
  permissions: McpNickPermission[];
}

export interface McpTokenCatalog {
  groups: McpCatalogGroup[];
  accounts?: McpCatalogAccount[];
  scopes: string[];
  defaultTokenAgeDays: number;
  maxTokenAgeDays: number;
  allowNonExpiringTokens: boolean;
}

export interface McpTokenPrincipal {
  userId?: string;
  principalType?: McpAccessToken['principalType'];
}

export interface McpTokenCreate extends McpTokenPrincipal {
  label: string;
  toolGroups: string[];
  toolNames?: string[];
  scopes: string[];
  zaloAccountIds?: string[];
  expiresAt?: string | null;
  selectionVersion?: string;
}

export interface McpTokenPreview {
  tools: string[];
  toolGroups: string[];
  scopes: string[];
  zaloAccountIds: string[];
  expiresAt: string | null;
  selectionVersion: string;
}

export interface McpToolSelection {
  groupIds: string[];
  includeTools: string[];
  excludeTools: string[];
}

export type McpTokenSelection =
  | { mode: 'full' }
  | { mode: 'template'; templateId: string; templateVersion: number }
  | ({ mode: 'custom' } & McpToolSelection);

export type McpTokenNickSelection =
  | { mode: 'none' | 'allEligible' }
  | { mode: 'selected'; accountIds: string[] };

export type McpTokenScopeMode = 'workspace' | 'nick' | 'mixed';

export interface McpTokenReplacement {
  sourceTokenId: string;
  sourceGeneration: number;
  requestId: string;
  mode: 'copy' | 'refresh';
}

export interface McpCombinedTokenCreate extends McpTokenPrincipal {
  label: string;
  selection: McpTokenSelection;
  nickSelection: McpTokenNickSelection;
  replacement?: McpTokenReplacement;
  expiresAt?: string | null;
  selectionVersion?: string;
  acceptPartial?: true;
}

export interface McpGrantedOperation {
  method: string;
  path: string;
}

export interface McpGrantedTool {
  name: string;
  groupId: string;
  scope: string;
  scopeMode: 'workspace' | 'nick';
  nickPermission?: McpNickPermission;
  operations: McpGrantedOperation[];
}

export interface McpTokenExcluded {
  code: string;
  tool?: string;
  groupId?: string;
  accountId?: string;
  operation?: McpGrantedOperation;
}

export interface McpTokenGrant {
  tools: McpGrantedTool[];
  nickGrants: Record<McpNickPermission, string[]>;
}

export interface McpTokenDiffItems {
  tools: string[];
  operations: (McpGrantedOperation & { tool: string })[];
  nicks: { accountId: string; permission: McpNickPermission }[];
}

export interface McpTokenReplacementDiff {
  added: McpTokenDiffItems;
  removed: McpTokenDiffItems;
  unchanged: McpTokenDiffItems;
  sourceRestricted?: boolean;
  changedTools?: { name: string; before: McpTokenToolScope; after: McpTokenToolScope }[];
}

export type McpTokenToolScope = Pick<McpGrantedTool, 'scope' | 'scopeMode' | 'nickPermission'> & { groupId?: string };

export interface McpCombinedTokenPreview {
  scopeMode: McpTokenScopeMode;
  tools: McpGrantedTool[];
  nickGrants: Record<McpNickPermission, string[]>;
  excluded: McpTokenExcluded[];
  missingRequiredTools: string[];
  requiresPartialConfirmation: boolean;
  expiresAt: string | null;
  selectionVersion: string;
  replacementDiff?: McpTokenReplacementDiff;
}

export interface McpTokenTemplateDraft extends McpToolSelection {
  name: string;
  description: string;
  requiredTools: string[];
}

export interface McpTokenTemplate extends McpTokenTemplateDraft {
  id: string;
  version: number;
  source: 'builtin' | 'workspace';
}

export interface McpTokenIssued {
  token: McpAccessToken;
  secret: string;
}

export interface McpTokenAgePolicy {
  maxTokenAgeDays: number;
  allowNonExpiringTokens: boolean;
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface McpTokenPolicyChange {
  expectedVersion: number;
  maxTokenAgeDays: number;
  allowNonExpiringTokens: boolean;
}

export interface McpTokenPolicyImpact {
  activeCount: number;
  shortenedCount: number;
  revokedCount: number;
}

const root = '/settings/mcp';

export const mcpSettingsApi = {
  async capabilities(signal: AbortSignal) {
    return (await api.get<McpCapabilities>(`${root}/capabilities`, { signal })).data;
  },
  async policy(signal: AbortSignal) {
    return (await api.get<McpPolicy>(`${root}/policy`, { signal })).data;
  },
  async changePolicy(enabled: boolean, expectedVersion: number) {
    return (await api.patch<McpPolicy>(`${root}/policy`, { enabled, expectedVersion })).data;
  },
  async connections(params: McpFilters, signal: AbortSignal) {
    return (await api.get<McpPage<McpConnection>>(`${root}/connections`, { params, signal })).data;
  },
  async connection(id: string, scope: McpScope, signal: AbortSignal) {
    return (await api.get<McpConnection>(`${root}/connections/${encodeURIComponent(id)}`, { params: { scope }, signal })).data;
  },
  async revoke(id: string, scope: McpScope) {
    return (await api.post<McpConnection>(`${root}/connections/${encodeURIComponent(id)}/revoke`, {}, { params: { scope } })).data;
  },
  async audit(params: McpFilters, signal: AbortSignal) {
    return (await api.get<McpPage<McpAuditEvent>>(`${root}/audit`, { params, signal })).data;
  },
  async trace(traceId: string, scope: McpScope, signal: AbortSignal) {
    return (await api.get<{ items: McpAuditEvent[] }>(`${root}/audit/${encodeURIComponent(traceId)}`, { params: { scope }, signal })).data;
  },
  async tokens(params: McpFilters, signal: AbortSignal) {
    return (await api.get<McpPage<McpAccessToken>>(`${root}/tokens`, { params, signal })).data;
  },
  async tokenCatalog(params: McpTokenPrincipal, signal: AbortSignal) {
    return (await api.get<McpTokenCatalog>(`${root}/token-catalog`, { params, signal })).data;
  },
  async previewToken(input: McpTokenCreate, signal: AbortSignal) {
    return (await api.post<McpTokenPreview>(`${root}/tokens/preview`, input, { signal })).data;
  },
  async previewCombinedToken(input: McpCombinedTokenCreate, signal: AbortSignal) {
    return (await api.post<McpCombinedTokenPreview>(`${root}/tokens/preview`, input, { signal })).data;
  },
  async tokenTemplates(signal: AbortSignal) {
    return (await api.get<{ items: McpTokenTemplate[] }>(`${root}/token-templates`, { signal })).data;
  },
  async createTokenTemplate(input: McpTokenTemplateDraft) {
    return (await api.post<{ item: McpTokenTemplate }>(`${root}/token-templates`, input)).data.item;
  },
  async changeTokenTemplate(id: string, input: { expectedVersion: number } & (Partial<McpTokenTemplateDraft> | { archived: true })) {
    return (await api.patch<{ item: McpTokenTemplate }>(`${root}/token-templates/${encodeURIComponent(id)}`, input)).data.item;
  },
  async createToken(input: McpTokenCreate | McpCombinedTokenCreate) {
    return (await api.post<McpTokenIssued>(`${root}/tokens`, input)).data;
  },
  async rotateToken(id: string, scope: McpScope, expectedGeneration: number, expiresAt?: string | null) {
    return (await api.post<McpTokenIssued>(`${root}/tokens/${encodeURIComponent(id)}/rotate`, {
      expectedGeneration, ...(expiresAt !== undefined && { expiresAt }),
    }, { params: { scope } })).data;
  },
  async revokeToken(id: string, scope: McpScope) {
    return (await api.post<McpAccessToken>(`${root}/tokens/${encodeURIComponent(id)}/revoke`, {}, { params: { scope } })).data;
  },
  async tokenPolicy(signal: AbortSignal) {
    return (await api.get<McpTokenAgePolicy>(`${root}/token-policy`, { signal })).data;
  },
  async previewTokenPolicy(input: McpTokenPolicyChange) {
    return (await api.post<McpTokenPolicyImpact>(`${root}/token-policy/preview`, input)).data;
  },
  async changeTokenPolicy(input: McpTokenPolicyChange) {
    return (await api.patch<McpTokenAgePolicy & McpTokenPolicyImpact>(`${root}/token-policy`, input)).data;
  },
};
