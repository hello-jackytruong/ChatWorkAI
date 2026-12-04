import type { IncomingMessage } from '../chat/message-handler.js';

export interface ChannelEvent {
  kind: 'zalo_personal' | 'zalo_oa';
  accountId: string;
  threadId: string;
  remoteId: string;
  senderId: string;
  name: string;
  content: string;
  contentType?: string;
  albumKey?: string | null;
  albumIndex?: number | null;
  albumTotal?: number | null;
  sentAt: number;
  group: boolean;
  self: boolean;
  mentionIds: string[];
  quoteOwner: string | null;
  quoteRemoteId?: string;
}

export const capabilities = {
  zalo_personal: { typing: true, friendRequests: true },
  zalo_oa: { typing: false, friendRequests: false },
} as const;
export const channelKey = (org: string, event: ChannelEvent) =>
  JSON.stringify([org, event.kind, event.accountId, event.threadId]);

/** Trust comes from the listener or verified webhook transport, never the message body. */
export function normalizeInbound(event: ChannelEvent, source: { authenticated: boolean; backfill: boolean }) {
  if (
    !source.authenticated ||
    source.backfill ||
    !event.accountId ||
    !event.threadId ||
    !event.remoteId ||
    !event.senderId ||
    !Number.isFinite(event.sentAt)
  )
    return null;
  return event;
}

export function personalZaloEvent(message: IncomingMessage) {
  const quote = message.quote as { ownerId?: unknown; owner?: unknown; globalMsgId?: unknown; msgId?: unknown; msg_id?: unknown } | undefined;
  const quoteRemoteId = [quote?.globalMsgId, quote?.msgId, quote?.msg_id]
    .filter(id => typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id)))
    .map(String).find(id => /^\d{1,32}$/.test(id) && id !== '0');
  return normalizeInbound(
    {
      kind: 'zalo_personal',
      accountId: message.accountId,
      threadId: message.threadId,
      remoteId: message.msgId,
      senderId: message.senderUid,
      sentAt: message.timestamp,
      group: message.threadType === 'group',
      self: message.isSelf,
      name: message.groupName ?? message.senderName,
      content: message.content,
      contentType: message.contentType,
      albumKey: message.albumKey,
      albumIndex: message.albumIndex,
      albumTotal: message.albumTotal,
      mentionIds: message.mentions?.map((m) => String(m.uid)) ?? [],
      quoteOwner: String(quote?.ownerId ?? quote?.owner ?? '') || null,
      ...(quoteRemoteId && { quoteRemoteId }),
    },
    { authenticated: true, backfill: !!message.isBackfill },
  );
}
