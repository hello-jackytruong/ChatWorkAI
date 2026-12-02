import { logger } from '../../shared/utils/logger.js';
import { zaloPool } from './zalo-pool.js';

type SavedAccount = {
  id: string;
  archivedAt?: Date | null;
  disconnectReason: string | null;
  sessionData: unknown;
  proxyUrl: string | null;
};
const reconnecting = new Set<string>();

export function startSavedReconnect(account: SavedAccount) {
  if (account.archivedAt) return 'archived';
  if (account.disconnectReason === 'manual') return 'needs_qr';
  const session = account.sessionData as { cookie: unknown; imei?: string; userAgent?: string } | null;
  if (!session?.imei) return 'no_saved_session';
  const status = zaloPool.getStatus(account.id);
  if (status === 'connected') return 'connected';
  if (status === 'qr_pending') return 'needs_qr';
  if (status === 'connecting' || reconnecting.has(account.id)) return 'in_progress';
  reconnecting.add(account.id);
  void zaloPool.reconnect(account.id, { ...session, imei: session.imei, userAgent: session.userAgent ?? '' }, account.proxyUrl)
    .catch(() => logger.warn('[zalo] saved reconnect failed', { accountId: account.id }))
    .finally(() => { reconnecting.delete(account.id); });
  return 'accepted';
}
