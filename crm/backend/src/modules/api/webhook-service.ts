import { prisma } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import { postPublicHttps } from '../../shared/utils/public-https-post.js';
import crypto from 'node:crypto';

export async function deliverWebhook(orgId: string, event: string, data: unknown) {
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

export async function emitWebhook(orgId: string, event: string, data: unknown): Promise<void> {
  void deliverWebhook(orgId, event, data).then(({ status }) => {
    if (status === 'blocked' || status === 'failed') logger.warn({ orgId, event, status }, 'Webhook delivery failed');
  }).catch(() => logger.warn({ orgId, event }, 'Webhook delivery failed'));
}
