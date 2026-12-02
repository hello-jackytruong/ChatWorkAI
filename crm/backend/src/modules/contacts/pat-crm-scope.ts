import type { Prisma } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { zaloContentWhere } from '../zalo/zalo-access-middleware.js';

export function patCrmNickWhere(request: FastifyRequest): Prisma.ZaloAccountWhereInput | undefined {
  if (!request.mcpPatNickScope) return;
  const { id, orgId } = request.user!;
  return { orgId, archivedAt: null, privacyMode: 'sub', id: { in: [...request.mcpPatNickScope] }, ...zaloContentWhere(id) };
}

export function patCrmContactPrivacyWhere(request: FastifyRequest): Prisma.ContactWhereInput | undefined {
  if (!request.mcpPatNickScope && request.mcpProvenance?.source !== 'pat') return;
  const { orgId } = request.user!;
  return {
    orgId, mergedInto: null,
    friends: { none: { orgId, zaloAccount: { orgId, privacyMode: 'main' } } },
  };
}

export function patCrmAppointmentSourceWhere(request: FastifyRequest) {
  if (!request.mcpPatNickScope) return;
  // Imported appointments store their source message ID without a foreign key.
  // Keep them in CRM until the source message and nick can be joined at query time.
  return { source: 'manual', zaloMessageId: null };
}
