import { Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { beforeExternalSend } from '../chatbot/store.js';
import { nickSendBlockReason } from '../zalo/zalo-scope.js';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import {
  canUsePublicScope, findPublicAppointments, publicApiAuth, publicContactWhere,
  publicConversationWhere, requirePublicScope,
} from './public-api-access.js';

const contactFields = ['fullName', 'phone', 'email', 'source', 'status', 'notes'] as const;
const contactSelect = {
  id: true, fullName: true, phone: true, email: true, source: true, status: true,
  notes: true, tags: true, createdAt: true, updatedAt: true,
} as const satisfies Prisma.ContactSelect;
type Query = Record<string, string>;
type Id = { id: string };

function parseContactFields(body: Record<string, unknown> | undefined) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const data: Partial<Record<(typeof contactFields)[number], string | null>> & { tags?: string[] } = {};
  for (const key of contactFields) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' && value !== null) return null;
    data[key] = value;
  }
  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags) || !body.tags.every((tag) => typeof tag === 'string')) return null;
    data.tags = body.tags;
  }
  return data;
}

function limit(value: string | undefined, fallback: number, max: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
}

function parseDate(value: unknown) {
  if (typeof value !== 'string' || !value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export async function publicApiRoutes(app: FastifyInstance): Promise<void> {
  app.decorateRequest('publicApiAccess', null);
  app.addHook('preHandler', publicApiAuth);
  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ error: 'Invalid request' });
    }
    logger.error('[public-api] Request failed');
    return reply.status(500).send({ error: 'Public API request failed' });
  });

  app.get<{ Querystring: Query }>('/api/public/contacts', { preHandler: requirePublicScope('contacts:read') }, async (request) => {
    const { credential, delegate } = request.publicApiAccess!;
    const where = await publicContactWhere(credential, delegate);
    const { search, status } = request.query;
    if (typeof status === 'string' && status) where.status = status;
    if (typeof search === 'string' && search) {
      where.OR = [
        { fullName: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search } },
        { email: { contains: search, mode: 'insensitive' } },
      ];
    }
    const contacts = await prisma.contact.findMany({
      where, select: contactSelect, orderBy: { updatedAt: 'desc' }, take: limit(request.query.limit, 20, 100),
    });
    return { contacts };
  });

  app.get<{ Params: Id }>('/api/public/contacts/:id', { preHandler: requirePublicScope('contacts:read') }, async (request, reply) => {
    const access = request.publicApiAccess!;
    const { credential, delegate } = access;
    const { id } = request.params;
    const contact = await prisma.contact.findFirst({
      where: { AND: [{ id }, await publicContactWhere(credential, delegate)] }, select: contactSelect,
    });
    if (!contact) return reply.status(404).send({ error: 'Contact not found' });

    const [appointments, conversations] = await Promise.all([
      canUsePublicScope(access, 'appointments:read').then(async (allowed) =>
        allowed ? findPublicAppointments(credential, delegate, { contactId: id }, 5, 'desc') : []),
      canUsePublicScope(access, 'conversations:read').then(async (allowed) =>
        allowed ? prisma.conversation.count({
          where: { ...await publicConversationWhere(credential, delegate), contactId: id },
        }) : 0),
    ]);
    return { ...contact, appointments, _count: { conversations } };
  });

  app.post<{ Body: Record<string, unknown> }>('/api/public/contacts', { preHandler: requirePublicScope('contacts:create') }, async (request, reply) => {
    const { credential, delegate } = request.publicApiAccess!;
    const data = parseContactFields(request.body);
    if (!data || (!data.fullName && !data.phone)) {
      return reply.status(400).send({ error: 'Valid contact data and fullName or phone are required' });
    }
    const contact = await tenantTransaction(async (tx) => {
      const created = await tx.contact.create({
        data: {
          ...data, orgId: credential.orgId, status: data.status ?? 'new', tags: data.tags ?? [],
          assignedUserId: delegate?.id,
        },
        select: contactSelect,
      });
      if (delegate) {
        await tx.contactAccess.create({
          data: { orgId: credential.orgId, contactId: created.id, userId: delegate.id, role: 'primary', source: 'manual' },
        });
      }
      return created;
    });
    return reply.status(201).send(contact);
  });

  app.put<{ Params: Id; Body: Record<string, unknown> }>('/api/public/contacts/:id', { preHandler: requirePublicScope('contacts:edit') }, async (request, reply) => {
    const { credential, delegate } = request.publicApiAccess!;
    const data = parseContactFields(request.body);
    if (!data) return reply.status(400).send({ error: 'Valid contact data is required' });
    try {
      return await prisma.contact.update({
        where: { id: request.params.id, AND: [await publicContactWhere(credential, delegate, true)] },
        data, select: contactSelect,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        return reply.status(404).send({ error: 'Contact not found' });
      }
      throw error;
    }
  });

  app.get<{ Querystring: Query }>('/api/public/conversations', { preHandler: requirePublicScope('conversations:read') }, async (request) => {
    const { credential, delegate } = request.publicApiAccess!;
    const conversations = await prisma.conversation.findMany({
      where: await publicConversationWhere(credential, delegate),
      select: {
        id: true, threadType: true, externalThreadId: true, lastMessageAt: true, unreadCount: true, isReplied: true,
        contact: { select: { id: true, fullName: true, phone: true, avatarUrl: true } },
      },
      orderBy: { lastMessageAt: 'desc' },
      take: limit(request.query.limit, 20, 100),
    });
    return { conversations };
  });

  app.get<{ Params: Id; Querystring: Query }>('/api/public/conversations/:id/messages', { preHandler: requirePublicScope('messages:read') }, async (request, reply) => {
    const { credential, delegate } = request.publicApiAccess!;
    const conversation = { AND: [{ id: request.params.id }, await publicConversationWhere(credential, delegate)] };
    if (!(await prisma.conversation.findFirst({ where: conversation, select: { id: true } }))) {
      return reply.status(404).send({ error: 'Conversation not found' });
    }
    const messages = await prisma.message.findMany({
      where: { conversation, isDeleted: false },
      orderBy: { sentAt: 'desc' },
      take: limit(request.query.limit, 50, 200),
      select: { id: true, senderType: true, senderName: true, content: true, contentType: true, sentAt: true, attachments: true },
    });
    return { messages };
  });

  app.get<{ Querystring: Query }>('/api/public/appointments', { preHandler: requirePublicScope('appointments:read') }, async (request, reply) => {
    const { credential, delegate } = request.publicApiAccess!;
    const { from, to } = request.query;
    const gte = parseDate(from);
    const lte = parseDate(to);
    if ((from !== undefined && !gte) || (to !== undefined && !lte)) {
      return reply.status(400).send({ error: 'Valid from and to dates are required when provided' });
    }
    const appointments = await findPublicAppointments(credential, delegate, {
      appointmentDate: { gte: gte ?? undefined, lte: lte ?? undefined },
    });
    return { appointments };
  });

  app.post<{ Body: Record<string, unknown> }>('/api/public/appointments', { preHandler: requirePublicScope('appointments:create') }, async (request, reply) => {
    const { credential, delegate } = request.publicApiAccess!;
    const { contactId, appointmentDate, appointmentTime, type, notes } = request.body ?? {};
    const date = parseDate(appointmentDate);
    if (typeof contactId !== 'string' || !contactId || !date ||
        ![appointmentTime, type, notes].every((field) => field === undefined || field === null || typeof field === 'string')) {
      return reply.status(400).send({ error: 'Valid contactId and appointmentDate are required' });
    }
    const where = { AND: [{ id: contactId }, await publicContactWhere(credential, delegate)] };
    const appointment = await tenantTransaction(async (tx) => {
      if (!(await tx.contact.findFirst({ where, select: { id: true } }))) return null;
      return tx.appointment.create({
        data: {
          orgId: credential.orgId, contactId, appointmentDate: date,
          assignedUserId: delegate?.id,
          appointmentTime: appointmentTime as string | null | undefined,
          type: type as string | null | undefined,
          notes: notes as string | null | undefined,
        },
      });
    });
    if (!appointment) return reply.status(404).send({ error: 'Contact not found' });
    return reply.status(201).send(appointment);
  });

  app.post<{ Body: Record<string, unknown> }>('/api/public/messages/send', { preHandler: requirePublicScope('messages:send') }, async (request, reply) => {
    const { credential, delegate } = request.publicApiAccess!;
    const { zaloAccountId, threadId, content, threadType = 'user' } = request.body ?? {};
    if (typeof zaloAccountId !== 'string' || !zaloAccountId || typeof threadId !== 'string' || !threadId ||
        typeof content !== 'string' || !content.trim() || (threadType !== 'user' && threadType !== 'group')) {
      return reply.status(400).send({ error: 'Valid zaloAccountId, threadId and content are required' });
    }

    const conversation = await prisma.conversation.findFirst({
      where: {
        ...await publicConversationWhere(credential, delegate, true),
        zaloAccountId, externalThreadId: threadId, threadType,
      },
      select: { zaloAccount: { select: { archivedAt: true, status: true } } },
    });
    if (!conversation) return reply.status(404).send({ error: 'Conversation not found' });

    const block = nickSendBlockReason(conversation.zaloAccount);
    if (block) {
      return reply.status(block.code === 'NICK_ARCHIVED' ? 409 : 422).send({ error: block.message, code: block.code });
    }
    const { zaloPool } = await import('../zalo/zalo-pool.js');
    const api = zaloPool.getApi(zaloAccountId);
    if (!api) return reply.status(422).send({ error: 'Zalo account not active in pool' });
    await beforeExternalSend(credential.orgId, zaloAccountId, threadId, delegate?.id ?? null);
    await api.sendMessage(content, threadId, threadType === 'group' ? 1 : 0);
    return { success: true };
  });
}
