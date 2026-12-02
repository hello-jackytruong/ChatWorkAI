import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { validatePublicHttpsUrl } from '../../shared/utils/public-https-post.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { auditOrganizationAction, isOrganizationMcp, runOrganizationAction } from '../mcp-auth/organization-actions.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { deliverWebhook } from './webhook-service.js';

const prefix = '/api/v1/settings';
const settingsPath = '/settings/dev/api';

export async function webhookSettingsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  app.get(prefix + '/webhook', { preHandler: requireGrant('webhook', 'access') }, async (request) => {
    const { orgId } = request.user!;
    const [url, secret] = await Promise.all([
      findSetting(orgId, 'webhook_url'),
      findSetting(orgId, 'webhook_secret'),
    ]);
    const metadata = { configured: Boolean(url?.valuePlain), secretConfigured: Boolean(secret?.valuePlain), updatedAt: url?.updatedAt ?? null };
    return isOrganizationMcp(request) ? metadata : {
      ...metadata,
      url: url?.valuePlain ?? null,
      secret: secret?.valuePlain ? '••••••••' : null,
    };
  });

  app.put<{ Body: { url?: string; secret?: string } }>(prefix + '/webhook', { preHandler: requireGrant('webhook', 'edit') }, async (request, reply) => {
    const actor = request.user!;
    const { url, secret } = request.body ?? {};
    if (isOrganizationMcp(request) && secret !== undefined) {
      return reply.code(400).send({ code: 'USE_WEB_FOR_WEBHOOK_SECRET' });
    }
    if (url !== undefined && (typeof url !== 'string' || url.length > 2048)) {
      return reply.code(400).send({ code: 'INVALID_WEBHOOK_URL' });
    }
    if (url) {
      try {
        validatePublicHttpsUrl(url);
      } catch {
        return reply.code(400).send({ code: 'INVALID_WEBHOOK_URL' });
      }
    }
    if (secret !== undefined && (typeof secret !== 'string' || secret.length > 4096)) {
      return reply.code(400).send({ code: 'INVALID_WEBHOOK_SECRET' });
    }
    try {
      await tenantTransaction(async (tx) => {
        if (url !== undefined) await tx.appSetting.upsert(settingUpdate(actor.orgId, 'webhook_url', url));
        if (secret !== undefined) await tx.appSetting.upsert(settingUpdate(actor.orgId, 'webhook_secret', secret));
      });
    } catch {
      return reply.code(500).send({ code: 'WEBHOOK_SAVE_FAILED' });
    }
    await auditOrganizationAction(actor, 'webhook.update', 'webhook', null, { urlChanged: url !== undefined, secretChanged: secret !== undefined });
    return { success: true };
  });

  app.post(prefix + '/webhook/test', { preHandler: requireGrant('webhook', 'edit') }, async (request, reply) => {
    const actor = request.user!;
    return runOrganizationAction(request, reply, async () => {
      const result = await deliverWebhook(actor.orgId, 'webhook.test', { message: 'Test event from Zalo CRM', orgId: actor.orgId });
      await auditOrganizationAction(actor, 'webhook.test', 'webhook', null, { status: result.status });
      return result;
    });
  });

  app.get(prefix + '/api-key/rotation-handoff', { preHandler: [requireGrant('webhook', 'access'), requireGrant('webhook', 'create')] }, async (request, reply) => {
    const setting = await findSetting(request.user!.orgId, 'public_api_key');
    reply.header('Cache-Control', 'no-store');
    return { status: 'requires_web', settingsPath, configured: Boolean(setting?.valuePlain), updatedAt: setting?.updatedAt ?? null };
  });

  app.post(prefix + '/api-key/generate', { preHandler: requireGrant('webhook', 'create') }, async (request, reply) => {
    if (isOrganizationMcp(request)) return reply.code(403).send({ code: 'USE_WEB_FOR_API_KEY' });
    const actor = request.user!;
    const key = 'zcrm_' + crypto.randomBytes(24).toString('hex');
    try {
      await prisma.appSetting.upsert(settingUpdate(actor.orgId, 'public_api_key', key));
    } catch {
      return reply.code(500).send({ code: 'API_KEY_ROTATION_FAILED' });
    }
    await auditOrganizationAction(actor, 'api_key.rotate', 'webhook', null);
    reply.header('Cache-Control', 'no-store');
    return { key };
  });

  app.get(prefix + '/api-key', { preHandler: requireGrant('webhook', 'access') }, async (request, reply) => {
    const setting = await findSetting(request.user!.orgId, 'public_api_key');
    const configured = Boolean(setting?.valuePlain);
    reply.header('Cache-Control', 'no-store');
    const metadata = { configured, updatedAt: setting?.updatedAt ?? null };
    return isOrganizationMcp(request) ? metadata : { ...metadata, key: configured ? 'zcrm_••••••••' : null };
  });
}

function findSetting(orgId: string, settingKey: string) {
  return prisma.appSetting.findFirst({ where: { orgId, settingKey } });
}

function settingUpdate(orgId: string, settingKey: string, valuePlain: string) {
  return {
    where: { orgId_settingKey: { orgId, settingKey } },
    create: { orgId, settingKey, valuePlain },
    update: { valuePlain },
  };
}
