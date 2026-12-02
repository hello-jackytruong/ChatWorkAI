import type { Server } from 'socket.io';
import { emitNickEvent } from './emit-scoped.js';

export interface EmitChatArgs {
  io: Server | undefined | null;
  orgId: string;
  accountId: string;
  conversationId: string;
  /** Message with transport-safe field values. */
  message: unknown;
  /** Producer snapshots retained for existing callers. Eligibility uses current account state. */
  privacyMode: string;
  ownerUserId: string | null;
  extra?: Record<string, unknown>;
}

export function emitChatMessage(args: EmitChatArgs): Promise<void> {
  const { io, orgId, accountId, conversationId, message, extra } = args;
  return emitNickEvent(io, { orgId, accountId }, 'chat:message', ({ privacyMode, ownerUserId }) => ({
    ...extra, accountId, conversationId, message, _privacyMeta: { privacyMode, ownerUserId },
  }));
}
