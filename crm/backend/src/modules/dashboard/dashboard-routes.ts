/**
 * dashboard-routes.ts — KPI, message volume, pipeline, sources, and appointment stats.
 * All routes require JWT auth, scoped to user's orgId.
 *
 * Phase Marketing+Analytics Scope 2026-05-27 — mọi endpoint scope theo:
 *   - getZaloScope.accessibleIds  → restrict Conversation + Message
 *   - getContactScope.accessibleContactIds → restrict Contact + Appointment
 * Admin/owner skip filter (xem toàn org). Sale/manager scope theo dept cascade.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import { idFilter, resolveReportScope } from '../analytics/report-access.js';
import { invalidReportPeriod, periodMetadata, reportPeriod, utcDay } from '../analytics/report-period.js';
import { messageReportRows } from './report-routes.js';

type QueryParams = Record<string, string>;

// ── Helpers ──────────────────────────────────────────────────────────────────

// Compute today's boundaries in UTC based on VN timezone (UTC+7)
function todayRange() {
  const now = new Date();
  const vnOffset = 7 * 60 * 60 * 1000;
  const vnNow = new Date(now.getTime() + vnOffset);
  const today = new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate()) - vnOffset);
  const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
  return { today, tomorrow };
}

function appointmentDateBoundary(value: string | undefined, end = false): Date | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string') return new Date(NaN);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const day = utcDay(value);
    if (!day) return new Date(NaN);
    return new Date(day.getTime() + (end ? 86_400_000 : 0));
  }
  return new Date(value);
}

function weekAgoDate(from: Date) {
  const d = new Date(from);
  d.setUTCDate(d.getUTCDate() - 7);
  return d;
}

/**
 * Build cross-cutting scope filters cho mọi dashboard query.
 * Trả về 3 object spread vào where clause:
 *   - convFilter:    { ...orgId, zaloAccountId IN scope } cho Conversation/Message
 *   - contactFilter: { ...orgId, id IN scope } cho Contact
 *   - apptFilter:    { ...orgId, contactId IN scope } cho Appointment
 */
async function buildDashboardScope(request: FastifyRequest) {
  const scope = await resolveReportScope(request.user!);
  return {
    convFilter: { zaloAccountId: idFilter(scope.accountIds) },
    contactFilter: { id: idFilter(scope.contactIds) },
    apptFilter: { contactId: idFilter(scope.contactIds) },
  };
}

// ── Routes ────────────────────────────────────────────────────────────────────

export async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  // GET /api/v1/dashboard/kpi
  app.get('/api/v1/dashboard/kpi', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { orgId } = request.user!;
      const { today, tomorrow } = todayRange();
      const weekAgo = weekAgoDate(today);
      const { convFilter, contactFilter, apptFilter } = await buildDashboardScope(request);

      const [messagesToday, unreplied, unread, aptsToday, newContacts, totalContacts] =
        await Promise.all([
          prisma.message.count({
            where: { conversation: { orgId, ...convFilter }, sentAt: { gte: today, lt: tomorrow } },
          }),
          prisma.conversation.count({ where: { orgId, ...convFilter, deletedAt: null, isReplied: false, unreadCount: { gt: 0 } } }),
          prisma.conversation.count({ where: { orgId, ...convFilter, deletedAt: null, unreadCount: { gt: 0 } } }),
          prisma.appointment.count({
            where: { orgId, ...apptFilter, appointmentDate: { gte: today, lt: tomorrow }, status: 'scheduled' },
          }),
          prisma.contact.count({ where: { orgId, ...contactFilter, createdAt: { gte: weekAgo } } }),
          prisma.contact.count({ where: { orgId, ...contactFilter } }),
        ]);

      return {
        messagesToday,
        messagesUnreplied: unreplied,
        messagesUnread: unread,
        appointmentsToday: aptsToday,
        newContactsThisWeek: newContacts,
        totalContacts,
        timezone: 'Asia/Ho_Chi_Minh',
        today: { start: today.toISOString(), end: tomorrow.toISOString() },
      };
    } catch (err) {
      logger.error('[dashboard] KPI error:', err);
      return reply.status(500).send({ error: 'Failed to fetch KPI data' });
    }
  });

  // GET /api/v1/dashboard/message-volume?from=&to=
  app.get('/api/v1/dashboard/message-volume', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { orgId } = request.user!;
      const query = request.query as QueryParams;
      const period = reportPeriod(query);
      if (!period) return reply.code(400).send(invalidReportPeriod);
      const scope = await resolveReportScope(request.user!);
      const rows = await messageReportRows(orgId, scope, period);
      return { data: rows.map(({ date, sent, received }) => ({ date, sent, received })), ...periodMetadata(period) };
    } catch (err) {
      logger.error('[dashboard] Message volume error:', err);
      return reply.status(500).send({ error: 'Failed to fetch message volume' });
    }
  });

  // GET /api/v1/dashboard/pipeline — grouped by generic contact status
  app.get('/api/v1/dashboard/pipeline', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { orgId } = request.user!;
      const { contactFilter } = await buildDashboardScope(request);
      const pipeline = await prisma.contact.groupBy({
        by: ['status'],
        where: { orgId, ...contactFilter, status: { not: null } },
        _count: true,
      });
      return { data: pipeline.map((p) => ({ status: p.status, count: p._count })) };
    } catch (err) {
      logger.error('[dashboard] Pipeline error:', err);
      return reply.status(500).send({ error: 'Failed to fetch pipeline data' });
    }
  });

  // GET /api/v1/dashboard/sources
  app.get('/api/v1/dashboard/sources', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { orgId } = request.user!;
      const { contactFilter } = await buildDashboardScope(request);
      const sources = await prisma.contact.groupBy({
        by: ['source'],
        where: { orgId, ...contactFilter, source: { not: null } },
        _count: true,
      });
      return { data: sources.map((s) => ({ source: s.source, count: s._count })) };
    } catch (err) {
      logger.error('[dashboard] Sources error:', err);
      return reply.status(500).send({ error: 'Failed to fetch source data' });
    }
  });

  // GET /api/v1/dashboard/appointments?from=&to=
  app.get('/api/v1/dashboard/appointments', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { orgId } = request.user!;
      const query = request.query as QueryParams;
      const { apptFilter } = await buildDashboardScope(request);
      const where = { orgId, ...apptFilter, appointmentDate: undefined as { gte?: Date; lte?: Date; lt?: Date } | undefined };
      if (query.from !== undefined || query.to !== undefined) {
        const dateOnly = typeof query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query.to);
        const gte = appointmentDateBoundary(query.from);
        const end = appointmentDateBoundary(query.to, dateOnly);
        if ((gte && !Number.isFinite(gte.getTime())) || (end && !Number.isFinite(end.getTime()))
            || (gte && end && (gte > end || (dateOnly && +gte === +end) || end.getTime() - gte.getTime() > 366 * 86_400_000))) {
          return reply.code(400).send(invalidReportPeriod);
        }
        where.appointmentDate = dateOnly ? { gte, lt: end } : { gte, lte: end };
      }

      const stats = await prisma.appointment.groupBy({
        by: ['status'],
        where,
        _count: true,
      });

      return { data: stats.map((s) => ({ status: s.status, count: s._count })), from: query.from ?? null, to: query.to ?? null, timezone: 'UTC' };
    } catch (err) {
      logger.error('[dashboard] Appointments error:', err);
      return reply.status(500).send({ error: 'Failed to fetch appointment stats' });
    }
  });
}
