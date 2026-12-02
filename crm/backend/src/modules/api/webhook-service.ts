import { prisma } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import { postPublicHttps } from '../../shared/utils/public-https-post.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import crypto from 'node:crypto';

async function isWebhookEventVisible(orgId: string, event: string, data: Record<string, unknown>, sourceAccountId?: string) {
  const nick = { orgId, privacyMode: 'sub' };
  if (event.startsWith('message.')) {
    if (typeof data.conversationId !== 'string') return false;
    return !!await prisma.conversation.findFirst({
      where: { id: data.conversationId, orgId, zaloAccount: nick },
      select: { id: true },
    });
  }
  if (event.startsWith('friend.')) {
    if (typeof data.friendId !== 'string') return false;
    return !!await prisma.friend.findFirst({
      where: { id: data.friendId, orgId, zaloAccount: nick },
      select: { id: true },
    });
  }
  if (event.startsWith('zalo.') || event === 'contact.created') {
    const id = sourceAccountId ?? data.accountId;
    if (typeof id !== 'string') return false;
    return !!await prisma.zaloAccount.findFirst({ where: { ...nick, id }, select: { id: true } });
  }
  return true;
}

export async function deliverWebhook(orgId: string, event: string, data: Record<string, unknown>, sourceAccountId?: string) {
  if (!(await isWebhookEventVisible(orgId, event, data, sourceAccountId))) return { status: 'filtered' } as const;
  const [config, secret] = await Promise.all([
    prisma.appSetting.findFirst({ where: { orgId, settingKey: 'webhook_url' } }),
    prisma.appSetting.findFirst({ where: { orgId, settingKey: 'webhook_secret' } }),
  ]);
  if (!config?.valuePlain) return { status: 'unconfigured' } as const;
  const payload = JSON.stringify({ event, timestamp: new Date().toISOString(), data });
  const signature = secret?.valuePlain
    ? crypto.createHmac('sha256', secret.valuePlain).update(payload).digest('hex')
    : '';
  return postPublicHttps(config.valuePlain, {
    'Content-Type': 'application/json', 'X-Webhook-Signature': signature, 'X-Webhook-Event': event,
  }, payload);
}

export async function emitWebhook(orgId: string, event: string, data: Record<string, unknown>, sourceAccountId?: string): Promise<void> {
  try {
    const { status } = await withTenant(orgId, () => deliverWebhook(orgId, event, data, sourceAccountId));
    if (status === 'blocked' || status === 'failed') logger.warn({ orgId, event, status }, 'Webhook delivery failed');
  } catch {
    logger.warn({ orgId, event }, 'Webhook delivery failed');
  }
}
