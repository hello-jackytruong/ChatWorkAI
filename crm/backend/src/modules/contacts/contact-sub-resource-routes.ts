/**
 * contact-sub-resource-routes.ts — Sub-resource endpoints for contacts.
 * Provides appointments scoped to a specific contact.
 * All routes require JWT auth and are scoped to the user's org.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { assertContactVisible, getContactScope } from './contact-scope.js';
import { DISPLAYABLE_NICK_WHERE, getZaloScope } from '../zalo/zalo-scope.js';
import { buildOffendingContactIds, buildPrivacyContext, redactContact } from '../privacy/redact.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { checkZaloAccess } from '../zalo/zalo-access-middleware.js';
import { zaloPool } from '../zalo/zalo-pool.js';
import { logger } from '../../shared/utils/logger.js';

export async function contactSubResourceRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  // ── GET /api/v1/contacts/:id/appointments — appointments for contact ───────
  app.get('/api/v1/contacts/:id/appointments', { preHandler: requireGrant('contact', 'access') }, async (request: FastifyRequest, reply: FastifyReply) => {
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
        where: { contactId: id, orgId: user.orgId },
        include: {
          assignedUser: { select: { id: true, fullName: true, email: true } },
          statusChangedBy: { select: { id: true, fullName: true, email: true } },
        },
        orderBy: { appointmentDate: 'desc' },
        take: 20,
      });

      return { appointments };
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
      const nickScope = await getZaloScope(user.id, user.orgId, user.role);
      if (accountId && !nickScope.displayableIds.includes(accountId)) return { contact: null };

      const scope = await getContactScope(user.id, user.orgId, user.role);
      const contact = await prisma.contact.findFirst({
        where: {
          orgId: user.orgId, mergedInto: null,
          ...(accountId ? {
            friends: { some: { orgId: user.orgId, zaloAccountId: accountId, zaloUidInNick: uid, relationshipKind: { not: 'ghost' } } },
          } : { zaloUid: uid }),
          ...(scope.accessibleContactIds !== null ? { id: { in: scope.accessibleContactIds } } : {}),
        },
        orderBy: [{ lastActivity: 'desc' }, { id: 'asc' }],
        include: {
          assignedUser: { select: { id: true, fullName: true, email: true } },
          _count: { select: { conversations: true, appointments: true } },
        },
      });

      if (!contact || !(await assertContactVisible({
        userId: user.id, orgId: user.orgId, legacyRole: user.role, contactId: contact.id,
      }))) return reply.send({ contact: null });

      const privacy = await buildPrivacyContext(request);
      if ((await buildOffendingContactIds([contact.id], privacy)).has(contact.id)) {
        return { contact: redactContact({ id: contact.id, fullName: contact.fullName }, privacy) };
      }
      // Last conversation for "Nhắn tin" deep-link
      const lastConv = await prisma.conversation.findFirst({
        where: {
          contactId: contact.id, orgId: user.orgId, deletedAt: null,
          ...(accountId ? { zaloAccountId: accountId }
            : !nickScope.isOrgAdmin ? { zaloAccountId: { in: nickScope.displayableIds } } : {}),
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
      const nickScope = await getZaloScope(userId, orgId, role);
      const { zaloAccountId } = request.query;
      if (zaloAccountId && !nickScope.isOrgAdmin && !nickScope.displayableIds.includes(zaloAccountId)) {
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
          orgId, contactId, deletedAt: null, contact: { orgId, mergedInto: null }, zaloAccount: DISPLAYABLE_NICK_WHERE,
          ...(zaloAccountId ? { zaloAccountId } : !nickScope.isOrgAdmin ? { zaloAccountId: { in: nickScope.displayableIds } } : {}),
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
      const { id, orgId, role } = request.user!;
      const { id: accountId, stickerId: rawId } = request.params;
      const stickerId = Number(rawId);
      if (!/^\d{1,10}$/.test(rawId) || stickerId < 1) return reply.status(400).send({ error: 'Invalid sticker ID' });

      const account = await prisma.zaloAccount.findFirst({
        where: { id: accountId, orgId, archivedAt: null }, select: { id: true },
      });
      if (!account) return reply.status(404).send({ error: 'Zalo account not found' });
      if (await checkZaloAccess({ userId: id, orgId, role, zaloAccountId: account.id, minPermission: 'read' }) !== 'ok') {
        return reply.status(403).send({ error: 'ZALO_ACCESS_REQUIRED' });
      }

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
