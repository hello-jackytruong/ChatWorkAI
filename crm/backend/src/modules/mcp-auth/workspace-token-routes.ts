import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import { AdministrationError } from '../rbac/administration-policy.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { mcpTraceId } from './credential.js';
import { patScopes } from './token-catalog.js';
import { changeMcpTokenPolicy, getMcpToken, issueCombinedMcpToken, issueMcpToken, listMcpTokens, maximumTokenAgeDays,
  previewCombinedMcpToken, previewMcpToken, readMcpTokenCatalog, readMcpTokenPolicy, revokeMcpToken, rotateMcpToken,
  type CombinedIssueTokenInput, type IssueTokenInput, type TokenPolicyInput } from './workspace-tokens.js';
import { ReplacementExistsError } from './workspace-token-replacements.js';
import { maxCombinedToolSelection } from './workspace-token-snapshot.js';
import { mountMcpWorkspaceTokenTemplates } from './workspace-token-template-routes.js';

const base = '/api/v1/settings/mcp';
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const orgIdPattern = /^[\w:-]{1,160}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && orgIdPattern.test(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && mcpTraceId.test(value);
const version = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const scope = (request: FastifyRequest) => record(request.query).scope ?? 'mine';

function invalid(reply: FastifyReply, code = 'INVALID_MCP_TOKEN') {
  return reply.code(400).send({ code });
}

function writeError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof AdministrationError)) throw error;
  return reply.code(error.statusCode).send({ code: error.code ?? 'MCP_TOKEN_SUBJECT_NOT_FOUND',
    ...(error instanceof ReplacementExistsError && { tokenId: error.tokenId }) });
}

function wireExpiry({ expiresAt }: Record<string, unknown>) {
  if (expiresAt === null || expiresAt === undefined) return { expiresAt };
  if (typeof expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(expiresAt)) return;
  const expiry = new Date(expiresAt);
  const day = new Date(expiresAt.slice(0, 10) + 'T00:00:00Z');
  if (Number.isFinite(expiry.getTime()) && Number.isFinite(day.getTime()) && day.toISOString().startsWith(expiresAt.slice(0, 10))) {
    return { expiresAt: expiry };
  }
}

function strings(value: unknown, limit: number, validate: (item: string) => boolean): value is string[] {
  return Array.isArray(value) && value.length <= limit && value.every(item => typeof item === 'string' && validate(item)) &&
    value.length === new Set(value).size;
}

const toolName = (value: string) => /^[a-z_][a-z_0-9]{0,79}$/.test(value);
const groupId = (value: string) => /^[a-z][a-z_-]{0,39}$/.test(value);
const selectionVersionValid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function readIdentity(body: Record<string, unknown>, actorId: string) {
  const { label, userId, principalType = 'personal', selectionVersion } = body;
  if (typeof label !== 'string') return;
  const trimmedLabel = label.trim();
  if (!trimmedLabel || trimmedLabel.length > 80 || /[\p{Cc}\p{Cf}]/u.test(label) || label.includes('zcrm_mcp_') ||
      (userId !== undefined && !validId(userId)) || (selectionVersion !== undefined && !selectionVersionValid(selectionVersion)) ||
      (principalType !== 'personal' && principalType !== 'service') ||
      (principalType === 'service' && (!userId || userId === actorId))) return;
  const expiry = wireExpiry(body);
  if (expiry) return { ...expiry, label: trimmedLabel, userId, principalType, selectionVersion } as const;
}

function readIssue(request: FastifyRequest): IssueTokenInput | undefined {
  const body = record(request.body);
  const { toolGroups, scopes, zaloAccountIds = [], toolNames } = body;
  if (!strings(toolGroups, 128, groupId) || !toolGroups.length ||
      !strings(scopes, patScopes.length, value => patScopes.some(item => item === value)) || !scopes.length ||
      !strings(zaloAccountIds, 100, validId) || (toolNames !== undefined && (!strings(toolNames, 512, toolName) || !toolNames.length))) return;
  const identity = readIdentity(body, request.user.id);
  if (identity) return { ...identity, toolGroups, scopes, zaloAccountIds, toolNames };
}

const hasOnly = (body: Record<string, unknown>, keys: string[]) => Object.keys(body).every(key => keys.includes(key));

function readSelection(value: unknown): CombinedIssueTokenInput['selection'] | undefined {
  const body = record(value);
  const { mode } = body;
  if (mode === 'full' && hasOnly(body, ['mode'])) return { mode };
  if (mode === 'template') {
    const { templateId, templateVersion } = body;
    if (hasOnly(body, ['mode', 'templateId', 'templateVersion']) && typeof templateId === 'string' &&
        /^[a-z0-9][a-z0-9_-]{0,159}$/.test(templateId) && version(templateVersion) && templateVersion > 0) {
      return { mode, templateId, templateVersion };
    }
  }
  if (mode === 'custom') {
    const { groupIds, includeTools, excludeTools } = body;
    if (hasOnly(body, ['mode', 'groupIds', 'includeTools', 'excludeTools']) &&
        strings(groupIds, 128, groupId) && strings(includeTools, maxCombinedToolSelection, toolName) &&
        strings(excludeTools, maxCombinedToolSelection, toolName) &&
        (groupIds.length || includeTools.length)) return { mode, groupIds, includeTools, excludeTools };
  }
}

function readNickSelection(value: unknown): CombinedIssueTokenInput['nickSelection'] | undefined {
  const body = record(value);
  const { mode, accountIds } = body;
  if ((mode === 'none' || mode === 'allEligible') && hasOnly(body, ['mode'])) return { mode };
  if (mode === 'selected' && hasOnly(body, ['mode', 'accountIds']) && strings(accountIds, 100, validId) && accountIds.length) {
    return { mode, accountIds };
  }
}

function readReplacement(value: unknown): CombinedIssueTokenInput['replacement'] {
  const body = record(value);
  const { sourceTokenId, sourceGeneration, requestId, mode } = body;
  if (hasOnly(body, ['sourceTokenId', 'sourceGeneration', 'requestId', 'mode']) && uuid(sourceTokenId) &&
      version(sourceGeneration) && uuid(requestId) && (mode === 'copy' || mode === 'refresh')) {
    return { sourceTokenId, sourceGeneration, requestId, mode };
  }
}

function readCombinedIssue(request: FastifyRequest): CombinedIssueTokenInput | undefined {
  const body = record(request.body);
  if (!hasOnly(body, ['label', 'userId', 'principalType', 'expiresAt', 'selectionVersion', 'selection',
    'nickSelection', 'replacement', 'acceptPartial'])) return;
  const identity = readIdentity(body, request.user.id);
  const selection = readSelection(body.selection);
  const nickSelection = readNickSelection(body.nickSelection);
  const replacement = readReplacement(body.replacement);
  const { acceptPartial } = body;
  if (identity && selection && nickSelection && (body.replacement === undefined || replacement) &&
      (acceptPartial === undefined || typeof acceptPartial === 'boolean')) {
    return { ...identity, selection, nickSelection, replacement, acceptPartial };
  }
}

const combinedRequest = (body: unknown) => ['selection', 'nickSelection', 'replacement', 'acceptPartial']
  .some(key => key in record(body));

function readPolicy(body: unknown): TokenPolicyInput | undefined {
  const { expectedVersion, maxTokenAgeDays, allowNonExpiringTokens } = record(body);
  if (!version(expectedVersion) || !version(maxTokenAgeDays) || maxTokenAgeDays < 1 || maxTokenAgeDays > maximumTokenAgeDays ||
      typeof allowNonExpiringTokens !== 'boolean') return;
  return { expectedVersion, maxTokenAgeDays, allowNonExpiringTokens };
}

function workspaceRead(request: FastifyRequest) {
  return userHasGrant(request.user.id, 'mcp_workspace', 'access', { orgId: request.user.orgId });
}

function forbidden(reply: FastifyReply) {
  return reply.code(403).send({ code: 'RBAC_FORBIDDEN' });
}

export function mountMcpWorkspaceTokens(app: FastifyInstance, options: {
  patEnabled: () => boolean; issuanceEnabled: () => boolean; attachmentAvailable?: (userId: string) => Promise<boolean>;
}) {
  mountMcpWorkspaceTokenTemplates(app);
  const canIssue = () => options.patEnabled() && options.issuanceEnabled();
  app.register(async routes => {
    routes.addHook('preHandler', authMiddleware);
    routes.addHook('preHandler', async (request, reply) => {
      if (request.mcpProvenance || request.user.typ !== 'access' || !request.user.sid) return reply.code(401).send();
    });
    routes.addHook('onSend', async (_request, reply, payload) => {
      reply.header('Cache-Control', 'no-store');
      return payload;
    });

    routes.get(base + '/token-catalog', async (request, reply) => {
      const { userId = request.user.id, principalType = 'personal' } = record(request.query);
      if (!validId(userId) || (principalType !== 'personal' && principalType !== 'service') ||
          (principalType === 'service' && userId === request.user.id)) return invalid(reply);
      try {
        const catalog = await readMcpTokenCatalog(request.user, userId, canIssue(), options.attachmentAvailable);
        return { ...catalog, scopes: patScopes };
      } catch (error) { return writeError(reply, error); }
    });

    routes.get(base + '/token-policy', async (request, reply) => {
      if (!(await workspaceRead(request))) return forbidden(reply);
      return readMcpTokenPolicy(request.user.orgId);
    });

    function policyHandler(preview: boolean) {
      return async (request: FastifyRequest, reply: FastifyReply) => {
        const input = readPolicy(request.body);
        if (!input) return invalid(reply, 'INVALID_MCP_POLICY');
        try { return await changeMcpTokenPolicy(request.user, input, preview); }
        catch (error) { return writeError(reply, error); }
      };
    }
    routes.post(base + '/token-policy/preview', policyHandler(true));
    routes.patch(base + '/token-policy', policyHandler(false));

    routes.get(base + '/tokens', async (request, reply) => {
      const visibility = scope(request);
      const { userId, cursor, limit } = record(request.query);
      if ((visibility !== 'mine' && visibility !== 'workspace') || (userId !== undefined && !validId(userId)) ||
          (cursor !== undefined && !uuid(cursor)) ||
          (limit !== undefined && (typeof limit !== 'string' || !/^[1-9][0-9]?$/.test(limit) || Number(limit) > 50))) {
        return invalid(reply, 'INVALID_MCP_TOKEN_FILTER');
      }
      const { orgId, id } = request.user;
      if (visibility === 'workspace' && !(await workspaceRead(request))) return forbidden(reply);
      if (visibility === 'mine' && userId !== undefined && userId !== id) return { items: [], nextCursor: null };
      return listMcpTokens({ orgId, userId: visibility === 'mine' ? id : userId },
        { cursor, limit: limit === undefined ? 25 : Number(limit) }, options.patEnabled());
    });

    routes.get<{ Params: { id: string } }>(base + '/tokens/:id', async (request, reply) => {
      const visibility = scope(request);
      if (!uuid(request.params.id) || (visibility !== 'mine' && visibility !== 'workspace')) return invalid(reply);
      const { orgId, id } = request.user;
      if (visibility === 'workspace' && !(await workspaceRead(request))) return forbidden(reply);
      const token = await getMcpToken({ orgId, userId: visibility === 'mine' ? id : undefined }, request.params.id, options.patEnabled());
      return token ?? reply.code(404).send({ code: 'MCP_TOKEN_NOT_FOUND' });
    });

    routes.post(base + '/tokens/preview', async (request, reply) => {
      if (combinedRequest(request.body)) {
        const input = readCombinedIssue(request);
        if (!input) return invalid(reply);
        try { return await previewCombinedMcpToken(request.user, input, canIssue, options.attachmentAvailable); }
        catch (error) { return writeError(reply, error); }
      }
      const input = readIssue(request);
      if (!input) return invalid(reply);
      try { return await previewMcpToken(request.user, input, canIssue, options.attachmentAvailable); }
      catch (error) { return writeError(reply, error); }
    });

    routes.post(base + '/tokens', async (request, reply) => {
      if (combinedRequest(request.body)) {
        const input = readCombinedIssue(request);
        if (!input) return invalid(reply);
        try { return reply.code(201).send(await issueCombinedMcpToken(request.user, input, canIssue, options.attachmentAvailable)); }
        catch (error) { return writeError(reply, error); }
      }
      const input = readIssue(request);
      if (!input) return invalid(reply);
      try { return reply.code(201).send(await issueMcpToken(request.user, input, canIssue, options.attachmentAvailable)); }
      catch (error) { return writeError(reply, error); }
    });

    routes.post<{ Params: { id: string } }>(base + '/tokens/:id/rotate', async (request, reply) => {
      const visibility = scope(request);
      const body = record(request.body);
      const expiry = wireExpiry(body);
      if (!uuid(request.params.id) || (visibility !== 'mine' && visibility !== 'workspace') || !expiry || !version(body.expectedGeneration)) {
        return invalid(reply);
      }
      try {
        return await rotateMcpToken(request.user, visibility, request.params.id, { ...expiry, expectedGeneration: body.expectedGeneration }, canIssue);
      } catch (error) { return writeError(reply, error); }
    });

    routes.post<{ Params: { id: string } }>(base + '/tokens/:id/revoke', async (request, reply) => {
      const visibility = scope(request);
      if (!uuid(request.params.id) || (visibility !== 'mine' && visibility !== 'workspace')) return invalid(reply);
      try { return await revokeMcpToken(request.user, visibility, request.params.id); }
      catch (error) { return writeError(reply, error); }
    });
  });
}
