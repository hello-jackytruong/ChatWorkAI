/**
 * contact-sub-resource-routes.ts — Sub-resource endpoints for contacts.
 * Provides appointments scoped to a specific contact.
 * All routes require JWT auth and are scoped to the user's org.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { patCrmNickWhere, patCrmContactPrivacyWhere, patCrmAppointmentSourceWhere } from './pat-crm-scope.js';
import { assertContactVisible, getContactScope } from './contact-scope.js';
import { DISPLAYABLE_NICK_WHERE } from '../zalo/zalo-scope.js';
import { buildOffendingContactIds, buildPrivacyContext, redactContact } from '../privacy/redact.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { visibleZaloContentWhere } from '../zalo/zalo-access-middleware.js';
import { checkAccess } from '../zalo/zalo-route-helpers.js';
import { zaloPool } from '../zalo/zalo-pool.js';
import { logger } from '../../shared/utils/logger.js';

async function readableNick(request: FastifyRequest) {
  const { id, orgId } = request.user;
  const privacy = await buildPrivacyContext(request);
  return { privacy, where: patCrmNickWhere(request) ?? { orgId, AND: [DISPLAYABLE_NICK_WHERE, visibleZaloContentWhere(id, privacy.privacyUnlocked)] } };
}

export async function contactSubResourceRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  // ── GET /api/v1/contacts/:id/appointments — appointments for contact ───────
  app.get('/api/v1/contacts/:id/appointments', { preHandler: [requireGrant('appointment', 'access'), requireGrant('contact', 'access')] }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!;
      const { id } = request.params as { id: string };

      if (!(await assertContactVisible({ userId: user.id, orgId: user.orgId, legacyRole: user.role, contactId: id }))) {
        return reply.status(404).send({ error: 'Contact not found' });
      }
      const privacy = await buildPrivacyContext(request);
      if ((await buildOffendingContactIds([id], privacy)).has(id)) {
        return reply.status(403).send({ error: 'Private contact' });
      }

      const appointments = await prisma.appointment.findMany({
        where: { contactId: id, orgId: user.orgId, contact: patCrmContactPrivacyWhere(request), ...patCrmAppointmentSourceWhere(request) },
        include: {
          assignedUser: { select: { id: true, fullName: true, email: true } },
          statusChangedBy: { select: { id: true, fullName: true, email: true } },
        },
        orderBy: { appointmentDate: 'desc' },
        take: 20,
      });

      return { appointments: request.mcpPatNickScope ? appointments.map(row => ({ ...row, zaloMessageId: null })) : appointments };
    } catch (err) {
      logger.error('[contacts] Appointments by contact error:', err);
      return reply.status(500).send({ error: 'Failed to fetch appointments' });
    }
  });

  // ── GET /api/v1/contacts/by-zalo-uid/:uid — lookup CRM contact by Zalo UID
  // Trả contact info + assigned user + count conversations để dùng cho user dialog
  app.get('/api/v1/contacts/by-zalo-uid/:uid', { preHandler: requireGrant('contact', 'access') }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!;
      const { uid } = request.params as { uid: string };
      const { accountId } = request.query as { accountId?: string };
      const { privacy, where: nickWhere } = await readableNick(request);
      if (request.mcpPatNickScope && !accountId) return { contact: null };
      if (accountId && !await prisma.zaloAccount.findFirst({ where: { AND: [{ id: accountId }, nickWhere] }, select: { id: true } })) {
        return { contact: null };
      }

      const scope = await getContactScope(user.id, user.orgId, user.role);
      const contact = await prisma.contact.findFirst({
        where: {
          orgId: user.orgId, mergedInto: null, AND: patCrmContactPrivacyWhere(request),
          ...(accountId ? {
            friends: { some: { orgId: user.orgId, zaloAccountId: accountId, zaloUidInNick: uid, relationshipKind: { not: 'ghost' },
              ...(request.mcpPatNickScope && { removedAt: null, zaloAccount: nickWhere }) } },
          } : { zaloUid: uid }),
          ...(scope.accessibleContactIds !== null ? { id: { in: scope.accessibleContactIds } } : {}),
        },
        orderBy: [{ lastActivity: 'desc' }, { id: 'asc' }],
        include: {
          assignedUser: { select: { id: true, fullName: true, email: true } },
          _count: { select: { conversations: {
            where: { orgId: user.orgId, deletedAt: null, zaloAccount: nickWhere },
          }, appointments: true } },
        },
      });

      if (!contact || !await assertContactVisible({ userId: user.id, orgId: user.orgId, legacyRole: user.role, contactId: contact.id })) {
        return reply.send({ contact: null });
      }

      if ((await buildOffendingContactIds([contact.id], privacy)).has(contact.id)) {
        return { contact: redactContact({ id: contact.id, fullName: contact.fullName }, privacy) };
      }
      // Last conversation for "Nhắn tin" deep-link
      const lastConv = await prisma.conversation.findFirst({
        where: {
          contactId: contact.id, orgId: user.orgId, deletedAt: null,
          ...(accountId ? { zaloAccountId: accountId } : {}),
          zaloAccount: nickWhere,
        },
        orderBy: { lastMessageAt: 'desc' },
        select: { id: true, zaloAccountId: true },
      });

      return {
        contact: {
          id: contact.id,
          fullName: contact.fullName,
          crmName: contact.crmName,
          phone: contact.phone,
          email: contact.email,
          source: contact.source,
          status: contact.status,
          notes: contact.notes,
          tags: contact.tags,
          leadScore: contact.leadScore,
          firstContactDate: contact.firstContactDate,
          lastActivity: contact.lastActivity,
          assignedUser: contact.assignedUser,
          conversationsCount: contact._count.conversations,
          appointmentsCount: contact._count.appointments,
          lastConversationId: lastConv?.id ?? null,
        },
      };
    } catch (err) {
      logger.error('[contacts] By zalo uid error:', err);
      return reply.status(500).send({ error: 'Failed to fetch contact' });
    }
  });

  app.get<{ Params: { id: string }; Querystring: { zaloAccountId?: string; page?: string; limit?: string } }>(
    '/api/v1/contacts/:id/conversations',
    { preHandler: requireGrant('conversation', 'access') },
    async (request, reply) => {
      const { id: contactId } = request.params;
      const { id: userId, orgId, role } = request.user!;
      if (!(await assertContactVisible({ userId, orgId, legacyRole: role, contactId }))) {
        return reply.status(404).send({ error: 'Contact not found' });
      }
      const { where: nickWhere } = await readableNick(request);
      const { zaloAccountId } = request.query;
      if (zaloAccountId && !await prisma.zaloAccount.findFirst({
        where: { AND: [{ id: zaloAccountId }, nickWhere] }, select: { id: true },
      })) {
        return reply.status(404).send({ error: 'Zalo account not found' });
      }
      const page = Number(request.query.page ?? 1);
      const limit = Number(request.query.limit ?? 20);
      if (!Number.isInteger(page) || page < 1 || page > 1000 ||
          !Number.isInteger(limit) || limit < 1 || limit > 100) {
        return reply.status(400).send({ error: 'Invalid pagination' });
      }
      const rows = await prisma.conversation.findMany({
        where: {
          orgId, contactId, deletedAt: null, contact: patCrmContactPrivacyWhere(request) ?? { orgId, mergedInto: null }, zaloAccount: nickWhere,
          ...(zaloAccountId ? { zaloAccountId } : {}),
        },
        orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit + 1,
        select: { id: true, zaloAccountId: true, threadType: true, tab: true, isVirtual: true, lastMessageAt: true, unreadCount: true },
      });
      return { conversations: rows.slice(0, limit), page, limit, hasMore: rows.length > limit };
    },
  );

  app.get<{ Params: { id: string; stickerId: string } }>(
    '/api/v1/zalo-accounts/:id/stickers/:stickerId',
    { preHandler: requireGrant('conversation', 'access') },
    async (request, reply) => {
      const { orgId } = request.user!;
      const { id: accountId, stickerId: rawId } = request.params;
      const stickerId = Number(rawId);
      if (!/^\d{1,10}$/.test(rawId) || stickerId < 1) return reply.status(400).send({ error: 'Invalid sticker ID' });

      const account = await prisma.zaloAccount.findFirst({
        where: { id: accountId, orgId, archivedAt: null }, select: { id: true },
      });
      if (!account) return reply.status(404).send({ error: 'Zalo account not found' });
      if (!await checkAccess(request, reply, account.id, 'read')) return;

      const api = zaloPool.getApi(account.id);
      if (!api?.getStickersDetail) return reply.status(503).send({ error: 'Zalo sticker API unavailable' });
      try {
        const [sticker] = await api.getStickersDetail([stickerId]);
        if (!sticker?.stickerUrl) return reply.status(404).send({ error: 'Sticker not found on this nick' });
        return { sticker: {
          stickerId, cateId: sticker.cateId, type: sticker.type,
          staticUrl: sticker.stickerUrl, spriteUrl: sticker.stickerSpriteUrl || null,
          totalFrames: sticker.totalFrames, duration: sticker.duration, size: 130,
        } };
      } catch (error) {
        logger.warn({ err: error }, '[stickers] Nick sticker lookup failed');
        return reply.status(502).send({ error: 'Zalo sticker lookup failed' });
      }
    },
  );
}
