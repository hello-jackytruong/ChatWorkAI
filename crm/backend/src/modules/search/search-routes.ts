import type { FastifyInstance } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { patCrmAppointmentSourceWhere, patCrmContactPrivacyWhere, patCrmNickWhere } from '../contacts/pat-crm-scope.js';
import { getContactScope } from '../contacts/contact-scope.js';
import { buildPrivacyContext } from '../privacy/redact.js';
import { userHasGrant } from '../rbac/permission-group-service.js';
import { visibleZaloContentWhere } from '../zalo/zalo-access-middleware.js';
import { DISPLAYABLE_NICK_WHERE } from '../zalo/zalo-scope.js';

export async function searchRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);

  app.get('/api/v1/search', async request => {
    const user = request.user!;
    const query = (request.query as { q?: unknown }).q;
    const term = typeof query === 'string' ? query.trim() : '';
    if (term.length < 2 || term.length > 160) return { contacts: [], messages: [], appointments: [] };

    const [contactsAllowed, messagesAllowed, appointmentsAllowed] = await Promise.all([
      userHasGrant(user.id, 'contact', 'access'),
      userHasGrant(user.id, 'conversation', 'access'),
      userHasGrant(user.id, 'appointment', 'access'),
    ]);
    const [scope, privacy] = await Promise.all([
      contactsAllowed || appointmentsAllowed ? getContactScope(user.id, user.orgId, user.role) : null,
      buildPrivacyContext(request),
    ]);
    const { orgId } = user;
    const visibleContacts = scope?.accessibleContactIds;
    const patNick = patCrmNickWhere(request);
    const contactScope = {
      orgId,
      mergedInto: null,
      ...(visibleContacts && { id: { in: visibleContacts } }),
      friends: patCrmContactPrivacyWhere(request)?.friends ?? {
        none: {
          orgId,
          zaloAccount: {
            orgId,
            privacyMode: 'main',
            ...(privacy.privacyUnlocked && { ownerUserId: { not: user.id } }),
          },
        },
      },
    } as const;

    const [contacts, messages, appointments] = await Promise.all([
      contactsAllowed ? prisma.contact.findMany({
        where: {
          ...contactScope,
          OR: [
            { fullName: { contains: term, mode: 'insensitive' } },
            { phone: { contains: term } },
            { notes: { contains: term, mode: 'insensitive' } },
          ],
        },
        select: { id: true, fullName: true, phone: true },
        take: 10,
      }) : [],
      messagesAllowed ? prisma.message.findMany({
        where: {
          isDeleted: false,
          content: { contains: term, mode: 'insensitive' },
          ...(patNick && { contentType: 'text' }),
          conversation: {
            orgId, deletedAt: null,
            ...(patNick && { isVirtual: false }),
            zaloAccount: patNick ?? {
              orgId,
              AND: [DISPLAYABLE_NICK_WHERE, visibleZaloContentWhere(user.id, privacy.privacyUnlocked)],
            },
          },
        },
        select: {
          id: true,
          content: true,
          senderName: true,
          sentAt: true,
          conversation: {
            select: { id: true, zaloAccountId: true, contactId: true },
          },
        },
        orderBy: { sentAt: 'desc' },
        take: 10,
      }) : [],
      appointmentsAllowed ? prisma.appointment.findMany({
        where: {
          orgId,
          ...patCrmAppointmentSourceWhere(request),
          contact: contactScope,
          OR: [
            { notes: { contains: term, mode: 'insensitive' } },
            { contact: { fullName: { contains: term, mode: 'insensitive' } } },
          ],
        },
        select: {
          id: true,
          contactId: true,
          appointmentDate: true,
          appointmentTime: true,
          notes: true,
          contact: { select: { fullName: true } },
        },
        take: 10,
      }) : [],
    ]);

    const messageContactIds = messages.flatMap(message => message.conversation.contactId ?? []);
    const messageContacts = contactsAllowed && messageContactIds.length
      ? await prisma.contact.findMany({
          where: { AND: [contactScope, { id: { in: messageContactIds } }] },
          select: { id: true, fullName: true },
        })
      : [];
    const names = new Map(messageContacts.map(({ id, fullName }) => [id, fullName]));
    return {
      contacts,
      messages: messages.map(({ conversation, ...message }) => {
        const { contactId, ...thread } = conversation;
        return {
          ...message,
          conversationId: thread.id,
          conversation: { ...thread, contact: contactId && names.has(contactId) ? { fullName: names.get(contactId) } : null },
        };
      }),
      appointments,
    };
  });
}
