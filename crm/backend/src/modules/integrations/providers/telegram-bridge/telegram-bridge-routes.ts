import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authMiddleware } from '../../../auth/auth-middleware.js';
import { auditOrganizationAction, isOrganizationMcp, runOrganizationAction } from '../../../mcp-auth/organization-actions.js';
import { requireGrant } from '../../../rbac/rbac-middleware.js';
import { requireAccountManagement, requireAccountVisible } from '../../../zalo/zalo-scope.js';
import { provisionNickGroup, isProvisionerConfigured } from './provisioner.js';
import { generateLinkCode, LINK_CODE_TTL_MINUTES } from './link.js';
import { isTelegramBridgeConfigured, getNickBridgeConfig } from '../../../../shared/telegram-bridge-config.js';
import { prisma } from '../../../../shared/database/prisma-client.js';

type NickParams = { Params: { zaloAccountId: string } };
const prefix = '/api/v1/telegram-bridge';

async function isLinked(actor: { id: string; orgId: string }) {
  return Boolean(await prisma.telegramUserLink.findFirst({
    where: { orgId: actor.orgId, userId: actor.id }, select: { telegramUserId: true },
  }));
}

async function requireActiveNick(request: FastifyRequest, reply: FastifyReply, id: string) {
  const nick = await requireAccountManagement(request, reply, id);
  if (!nick) return false;
  const active = await prisma.zaloAccount.findFirst({
    where: { id, orgId: nick.orgId, archivedAt: null }, select: { id: true },
  });
  if (!active) {
    reply.code(404).send({ error: 'Nick không tồn tại.' });
    return false;
  }
  return true;
}

export async function telegramBridgeRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  app.get<NickParams>(prefix + '/:zaloAccountId/status', async (request, reply) => {
    const { zaloAccountId } = request.params;
    const nick = await requireAccountVisible(request, reply, zaloAccountId);
    if (!nick) return;
    const cfg = await getNickBridgeConfig(zaloAccountId);
    if (cfg && cfg.orgId !== nick.orgId) return reply.code(404).send({ error: 'Nick không tồn tại.' });
    const status = {
      botConfigured: isTelegramBridgeConfigured(),
      provisionerConfigured: isProvisionerConfigured(),
      enabled: Boolean(cfg?.enabled),
      linked: await isLinked(request.user!),
    };
    return isOrganizationMcp(request) ? status : { ...status, telegramChatId: cfg?.telegramChatId ?? null };
  });

  app.get<NickParams>(prefix + '/:zaloAccountId/link-handoff', { preHandler: requireGrant('zalo_account', 'access') }, async (request, reply) => {
    const { zaloAccountId } = request.params;
    if (!await requireAccountVisible(request, reply, zaloAccountId)) return;
    return {
      status: 'requires_web',
      settingsPath: '/settings/channels/zalo?account=' + encodeURIComponent(zaloAccountId),
      botConfigured: isTelegramBridgeConfigured(),
      linked: await isLinked(request.user!),
    };
  });

  app.post<{ Body: { zaloAccountId?: string } }>(prefix + '/link-code', { preHandler: requireGrant('zalo_account', 'access') }, async (request, reply) => {
    if (isOrganizationMcp(request)) return reply.code(403).send({ code: 'USE_WEB_FOR_TELEGRAM_LINK' });
    const { zaloAccountId } = request.body ?? {};
    if (typeof zaloAccountId !== 'string' || !zaloAccountId) return reply.code(400).send({ code: 'NICK_REQUIRED' });
    if (!await requireAccountVisible(request, reply, zaloAccountId)) return;
    const user = request.user!;
    const code = generateLinkCode(user.id, user.orgId);
    reply.header('Cache-Control', 'no-store');
    return { code, expiresInMinutes: LINK_CODE_TTL_MINUTES, hint: 'Gõ trong Telegram: /link ' + code };
  });

  app.post<NickParams>(prefix + '/provision/:zaloAccountId', { preHandler: requireGrant('settings', 'edit') }, async (request, reply) => {
    const { zaloAccountId } = request.params;
    if (!await requireActiveNick(request, reply, zaloAccountId)) return;
    if (!isProvisionerConfigured()) return reply.code(400).send({ code: 'TELEGRAM_PROVISIONER_UNAVAILABLE' });
    return runOrganizationAction(request, reply, async () => {
      try {
        const result = await provisionNickGroup(zaloAccountId);
        if (!result) return reply.code(404).send({ code: 'TELEGRAM_PROVISION_FAILED' });
        await auditOrganizationAction(request.user!, 'telegram_bridge.enable', 'zalo_account', zaloAccountId);
        return isOrganizationMcp(request) ? { ok: true, enabled: true } : { ok: true, chatId: result.chatId };
      } catch {
        return reply.code(502).send({ code: 'TELEGRAM_PROVISION_FAILED' });
      }
    });
  });

  app.post<NickParams>(prefix + '/disable/:zaloAccountId', { preHandler: requireGrant('settings', 'edit') }, async (request, reply) => {
    const { zaloAccountId } = request.params;
    if (!await requireActiveNick(request, reply, zaloAccountId)) return;
    await prisma.telegramBridgeConfig.updateMany({
      where: { zaloAccountId, orgId: request.user!.orgId, enabled: true }, data: { enabled: false },
    });
    await auditOrganizationAction(request.user!, 'telegram_bridge.disable', 'zalo_account', zaloAccountId);
    return { ok: true, enabled: false };
  });
}
