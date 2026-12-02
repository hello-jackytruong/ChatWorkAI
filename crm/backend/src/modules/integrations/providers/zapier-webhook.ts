/**
 * zapier-webhook.ts — Trigger Zapier webhooks with CRM data.
 * Config shape: { webhookUrl: string, events?: string[] }
 * Sends latest contacts as payload to Zapier catch hook.
 */
import { prisma } from '../../../shared/database/prisma-client.js';
import { validatePublicHttpsUrl, postPublicHttps } from '../../../shared/utils/public-https-post.js';

interface ZapierConfig {
  webhookUrl?: string;
}

export async function triggerZapierWebhook(
  orgId: string,
  config: ZapierConfig,
): Promise<{ direction: 'export'; recordCount: number; status: 'success' | 'failed'; errorMessage?: string }> {
  const { webhookUrl } = config;

  if (!webhookUrl) {
    return { direction: 'export', recordCount: 0, status: 'failed', errorMessage: 'Missing webhookUrl' };
  }

  try {
    validatePublicHttpsUrl(webhookUrl);
  } catch {
    return { direction: 'export', recordCount: 0, status: 'failed', errorMessage: 'Invalid webhookUrl' };
  }

  try {
    // Send recent contacts created in last 24h
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const contacts = await prisma.contact.findMany({
      where: { orgId, createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const payload = {
      event: 'contacts.sync',
      orgId,
      timestamp: new Date().toISOString(),
      count: contacts.length,
      contacts: contacts.map((c: any) => ({
        id: c.id,
        fullName: c.fullName,
        phone: c.phone,
        email: c.email,
        source: c.source,
        status: c.status,
        createdAt: c.createdAt.toISOString(),
      })),
    };

    const result = await postPublicHttps(webhookUrl, { 'Content-Type': 'application/json' }, JSON.stringify(payload));
    const delivered = result.status === 'delivered' || result.status === 'accepted';
    return { direction: 'export', recordCount: delivered ? contacts.length : 0, status: delivered ? 'success' : 'failed' };
  } catch {
    return { direction: 'export', recordCount: 0, status: 'failed' };
  }
}
