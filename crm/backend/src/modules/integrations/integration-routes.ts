import type { FastifyInstance } from 'fastify';
import type { Integration, Prisma, SyncLog } from '@prisma/client';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { auditOrganizationAction, isOrganizationMcp, runOrganizationAction } from '../mcp-auth/organization-actions.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { runSync } from './sync-engine.js';
import { validatePublicHttpsUrl } from '../../shared/utils/public-https-post.js';

const prefix = '/api/v1/integrations';
const settingsPath = '/settings/channels/integrations';
const supported = new Set(['google_sheets', 'telegram', 'zapier']);
const fieldsByType: Record<string, { ordinary: string[]; credentials: string[] }> = {
  google_sheets: { ordinary: ['spreadsheetId', 'sheetName'], credentials: ['apiKey'] },
  telegram: { ordinary: ['chatId'], credentials: ['botToken'] },
  zapier: { ordinary: [], credentials: ['webhookUrl'] },
  facebook: { ordinary: ['pageId'], credentials: ['pageAccessToken'] },
};

type Input = { type?: string; name?: string; enabled?: boolean; config?: Record<string, unknown> };
type Item = { Params: { id: string }; Body: Input };
type IntegrationState = Pick<Integration, 'id' | 'type' | 'name' | 'enabled' | 'lastSyncAt' | 'createdAt' | 'updatedAt' | 'config'>;
type LogState = Partial<SyncLog> & Pick<SyncLog, 'direction' | 'recordCount' | 'status'>;

const recordConfig = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function configured(type: string, config: Record<string, unknown>): boolean {
  const required = fieldsByType[type]?.credentials ?? [];
  return required.length > 0 && required.every((field) => typeof config[field] === 'string' && config[field] !== '');
}

function logState(log: LogState) {
  return {
    id: log.id, direction: log.direction, recordCount: log.recordCount, status: log.status, createdAt: log.createdAt,
    errorCode: log.status === 'failed' || log.status === 'partial' ? 'CONNECTOR_SYNC_FAILURE' : null,
  };
}

function integrationState(row: IntegrationState & { syncLogs?: LogState[] }, web = false) {
  const config = recordConfig(row.config);
  const state = {
    id: row.id, type: row.type, name: row.name, enabled: row.enabled, lastSyncAt: row.lastSyncAt,
    createdAt: row.createdAt, updatedAt: row.updatedAt, configured: configured(row.type, config),
    syncLogs: row.syncLogs?.map(logState), settingsPath,
  };
  if (!web) return state;
  const safeFields = fieldsByType[row.type]?.ordinary ?? [];
  return {
    ...state, config: Object.fromEntries(safeFields.filter((key) => typeof config[key] === 'string').map((key) => [key, config[key]])),
  };
}

function applyConfig(type: string, prior: unknown, input: Input, mcp: boolean): Prisma.InputJsonObject {
  const policy = fieldsByType[type];
  if (!policy) throw new Error('INVALID_INTEGRATION_TYPE');
  const config = recordConfig(prior);
  if (input.config !== undefined && (!input.config || typeof input.config !== 'object' || Array.isArray(input.config))) {
    throw new Error('INVALID_INTEGRATION_CONFIG');
  }
  for (const [field, value] of Object.entries(input.config ?? {})) {
    const credential = policy.credentials.includes(field);
    if ((!credential && !policy.ordinary.includes(field)) || typeof value !== 'string' || value.length > 2048) {
      throw new Error('INVALID_INTEGRATION_CONFIG');
    }
    if (mcp && credential) throw new Error('USE_WEB_FOR_INTEGRATION_CREDENTIALS');
    if (credential && value === '') continue; // An untouched write-only web field keeps its prior value.
    if (field === 'webhookUrl') {
      try { validatePublicHttpsUrl(value); } catch { throw new Error('INVALID_INTEGRATION_DESTINATION'); }
    }
    config[field] = value;
  }
  return Object.fromEntries(
    [...policy.ordinary, ...policy.credentials].filter((key) => typeof config[key] === 'string').map((key) => [key, config[key] as string]),
  );
}

function validateInput(input: Input) {
  if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 160)) return false;
  return input.enabled === undefined || typeof input.enabled === 'boolean';
}

export async function integrationRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  app.get(prefix, { preHandler: requireGrant('settings', 'access') }, async (request) => {
    const mcp = isOrganizationMcp(request);
    const integrations = await prisma.integration.findMany({
      where: { orgId: request.user!.orgId, ...(mcp && { type: { in: [...supported] } }) },
      orderBy: { createdAt: 'desc' },
      include: { syncLogs: { take: 5, orderBy: { createdAt: 'desc' } } },
    });
    return integrations.map((row) => integrationState(row, !mcp));
  });

  app.post<{ Body: Input }>(prefix, { preHandler: requireGrant('settings', 'create') }, async (request, reply) => {
    const actor = request.user!;
    const input = request.body ?? {};
    const mcp = isOrganizationMcp(request);
    const type = input.type;
    if (!type || !(mcp ? supported.has(type) : supported.has(type) || type === 'facebook') || !validateInput(input)) {
      return reply.code(400).send({ code: 'INVALID_INTEGRATION_CONFIG' });
    }
    const pat = request.mcpProvenance?.source === 'pat';
    if (pat && (Object.keys(input).some(key => !['type', 'name', 'operationId', 'enabled'].includes(key)) ||
        input.enabled === true)) {
      return reply.code(400).send({ code: 'USE_WEB_TO_CONFIGURE_INTEGRATION' });
    }
    let config: Prisma.InputJsonObject;
    try { config = applyConfig(type, {}, input, mcp); } catch (err) {
      return reply.code(400).send({ code: (err as Error).message });
    }
    return runOrganizationAction(request, reply, async () => {
      const row = await prisma.integration.create({
        data: { orgId: actor.orgId, type, name: input.name?.trim() ?? type, config, enabled: !pat && (input.enabled ?? true) && configured(type, config) },
      }).catch(() => null);
      if (!row) return reply.code(500).send({ code: 'INTEGRATION_CREATE_FAILED' });
      await auditOrganizationAction(actor, 'integration.create', 'integration', row.id, { type });
      reply.code(201);
      return integrationState(row, !mcp);
    });
  });

  app.put<Item>(prefix + '/:id', { preHandler: requireGrant('settings', 'edit') }, async (request, reply) => {
    const actor = request.user!;
    const { id } = request.params;
    const input = request.body ?? {};
    const mcp = isOrganizationMcp(request);
    const existing = await prisma.integration.findFirst({ where: { id, orgId: actor.orgId } });
    if (!existing || (mcp && !supported.has(existing.type))) return reply.code(404).send({ error: 'Integration not found' });
    if (!validateInput(input)) return reply.code(400).send({ code: 'INVALID_INTEGRATION_CONFIG' });

    let config: Prisma.InputJsonObject;
    try { config = applyConfig(existing.type, structuredClone(existing.config), input, mcp); } catch (err) {
      return reply.code(400).send({ code: (err as Error).message });
    }
    if (input.enabled === true && !configured(existing.type, config)) {
      return reply.code(409).send({ code: 'INTEGRATION_CREDENTIALS_REQUIRED', settingsPath });
    }
    const updated = await prisma.integration.update({
      where: { id, orgId: actor.orgId, updatedAt: existing.updatedAt },
      data: { name: input.name?.trim(), config: input.config === undefined ? undefined : config, enabled: input.enabled },
    }).catch(() => null);
    if (!updated) return reply.code(409).send({ code: 'INTEGRATION_UPDATE_CONFLICT' });
    await auditOrganizationAction(actor, 'integration.update', 'integration', id, { enabled: updated.enabled });
    return integrationState(updated, !mcp);
  });

  app.delete<Item>(prefix + '/:id', { preHandler: requireGrant('settings', 'edit') }, async (request, reply) => {
    const actor = request.user!;
    const { id } = request.params;
    const deleted = await prisma.integration.deleteMany({
      where: { id, orgId: actor.orgId, ...(isOrganizationMcp(request) && { type: { in: [...supported] } }) },
    });
    if (!deleted.count) return reply.code(404).send({ error: 'Integration not found' });
    await auditOrganizationAction(actor, 'integration.delete', 'integration', id);
    return { success: true };
  });

  app.post<Item>(prefix + '/:id/sync', { preHandler: requireGrant('settings', 'edit') }, async (request, reply) => {
    const actor = request.user!;
    const { id } = request.params;
    const integration = await prisma.integration.findFirst({ where: { id, orgId: actor.orgId } });
    if (!integration || (isOrganizationMcp(request) && !supported.has(integration.type))) {
      return reply.code(404).send({ error: 'Integration not found' });
    }
    if (!integration.enabled) return reply.code(400).send({ code: 'INTEGRATION_DISABLED' });
    return runOrganizationAction(request, reply, async () => {
      const log = logState(await runSync(integration));
      await auditOrganizationAction(actor, 'integration.sync', 'integration', id, { status: log.status });
      return log;
    });
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string; offset?: string } }>(
    prefix + '/:id/logs', { preHandler: requireGrant('settings', 'access') }, async (request, reply) => {
      const { id } = request.params;
      const integration = await prisma.integration.findFirst({ where: { id, orgId: request.user!.orgId } });
      if (!integration || (isOrganizationMcp(request) && !supported.has(integration.type))) {
        return reply.code(404).send({ error: 'Integration not found' });
      }
      const limit = Math.min(Math.max(Number.parseInt(request.query.limit ?? '', 10) || 50, 1), 100);
      const offset = Math.max(Number.parseInt(request.query.offset ?? '', 10) || 0, 0);
      const rows = await prisma.syncLog.findMany({
        where: { integrationId: id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1, skip: offset,
      });
      return rows.slice(0, limit).map(logState);
    },
  );
}
