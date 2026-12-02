/**
 * timeline-routes.ts — Compact timeline + full activity log endpoints.
 *
 * 3 endpoints:
 *  1. GET /customers/:id/timeline — compact view (Notes + Activity unified) cho
 *     panel Ghi chú ở cột 4. Cursor pagination, filter categories.
 *  2. GET /customers/:id/activity-log — full filter cho activity log page.
 *     Categories, actors, date range, search trong details JSON.
 *  3. GET /timeline/export — CSV export với range custom.
 *
 * Cursor pagination dùng `createdAt` ISO string (immutable, monotonic).
 * UNION giữa Notes + ActivityLog ở JS layer (over-fetch limit*2 từ mỗi table
 * → merge sort → slice limit). Acceptable performance với composite indexes
 * đã có ở PR1 (entityType+entityId+createdAt DESC).
 */
import type { Prisma } from '@prisma/client';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import ExcelJS from 'exceljs';
import { buildOffendingContactIds, buildPrivacyContext } from '../privacy/redact.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import { patCrmContactPrivacyWhere } from '../contacts/pat-crm-scope.js';
import { assertContactVisible } from '../contacts/contact-scope.js';
import { readableReportAccountIds } from '../analytics/report-access.js';
import { reportPeriod } from '../analytics/report-period.js';

const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const maxInlineBytes = 512 * 1024;

async function canReadActivity(request: FastifyRequest, contactId: string) {
  const { id, orgId, role } = request.user!;
  if (!(await assertContactVisible({ userId: id, orgId, legacyRole: role, contactId }))) return 404;
  const privacyCtx = await buildPrivacyContext(request);
  return (await buildOffendingContactIds([contactId], privacyCtx)).has(contactId) ? 403 : 200;
}

function detailsObject(details: Prisma.JsonValue): Prisma.JsonObject {
  return details && typeof details === 'object' && !Array.isArray(details) ? details : {};
}

async function protectActivityDetails<T extends { action: string; details: Prisma.JsonValue }>(
  request: FastifyRequest, contactId: string, rows: T[],
): Promise<T[]> {
  const refs = rows.map(row => {
    const details = detailsObject(row.details);
    const message = typeof details.messageId === 'string' ? details.messageId : null;
    const friend = typeof details.friendId === 'string' ? details.friendId : null;
    const nicks = [details.accountId, details.zaloAccountId, details.nickId].filter((id): id is string => typeof id === 'string');
    const linked = !!message || !!friend || nicks.length > 0 || 'preview' in details || 'contentPreview' in details
      || row.action === 'first_inbound' || row.action === 'first_outbound'
      || row.action.startsWith('friend_') || row.action.endsWith('_zalo');
    return { message, friend, nicks, linked };
  });
  if (!refs.some(ref => ref.linked)) return rows;

  const { orgId } = request.user!;
  const accountIds = request.mcpPatNickScope ? [...request.mcpPatNickScope] : await readableReportAccountIds(request);
  const messages = refs.flatMap(ref => ref.message ?? []);
  const friends = refs.flatMap(ref => ref.friend ?? []);
  const [visibleMessages, visibleFriends] = await Promise.all([
    messages.length ? prisma.message.findMany({
      where: { id: { in: messages }, conversation: { orgId, contactId, zaloAccountId: { in: accountIds }, ...(request.mcpPatNickScope && { deletedAt: null, zaloAccount: { orgId, archivedAt: null, privacyMode: 'sub' } }) } },
      select: { id: true },
    }) : [],
    friends.length ? prisma.friend.findMany({
      where: { id: { in: friends }, orgId, contactId, zaloAccountId: { in: accountIds }, ...(request.mcpPatNickScope && { removedAt: null, zaloAccount: { orgId, archivedAt: null, privacyMode: 'sub' } }) },
      select: { id: true },
    }) : [],
  ]);
  const readableMessages = new Set(visibleMessages.map(row => row.id));
  const readableFriends = new Set(visibleFriends.map(row => row.id));
  const readableNicks = new Set(accountIds);
  return rows.map((row, index) => {
    const { message, friend, nicks, linked } = refs[index];
    const verified = (!!message || !!friend || nicks.length > 0)
      && (!message || readableMessages.has(message))
      && (!friend || readableFriends.has(friend))
      && nicks.every(nick => readableNicks.has(nick));
    return linked && !verified ? { ...row, details: {} } : row;
  });
}

type TimelineSource = 'note' | 'activity';
type TimelineItem = { type: TimelineSource; createdAt: Date; data: { id: string } };
const newestFirst = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
const recordId = /^[\w:-]{1,160}$/;

function patActivityWhere(request: FastifyRequest): Prisma.ActivityLogWhereInput | undefined {
  if (!request.mcpPatNickScope) return;
  return { action: { in: ['customer_update', 'tag_add_crm', 'tag_remove_crm', 'status_change'] } };
}

function projectPatActivity<T extends { action: string; details: Prisma.JsonValue }>(row: T): T {
  const details = detailsObject(row.details);
  return {
    ...row,
    details: Object.fromEntries(Object.entries(details)
      .filter(([key, value]) => ['old', 'new', 'tag', 'level'].includes(key) && typeof value === 'string')),
  };
}


function olderThan(cursor: Date | null, id?: string, includeEqual = false) {
  if (!cursor) return {};
  if (!id) return { createdAt: { lt: cursor } };
  return { OR: [
    { createdAt: { lt: cursor } },
    { createdAt: cursor, id: includeEqual ? { lte: id } : { lt: id } },
  ] };
}

function compareTimeline(a: TimelineItem, b: TimelineItem) {
  const byTime = +b.createdAt - +a.createdAt;
  if (byTime) return byTime;
  if (a.data.id !== b.data.id) return a.data.id < b.data.id ? 1 : -1;
  return a.type === b.type ? 0 : a.type === 'activity' ? -1 : 1;
}

export async function timelineRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  // ── GET /api/v1/customers/:id/timeline — compact unified stream ─────────
  //   Query: cursor (ISO date), limit, categories (csv: note|customer_info|...)
  app.get<{
    Params: { id: string };
    Querystring: { cursor?: string; cursorId?: string; limit?: string; categories?: string };
  }>('/api/v1/customers/:id/timeline', { preHandler: requireGrant('contact', 'access') }, async (request, reply: FastifyReply) => {
    try {
      const user = request.user!;
      const { id: contactId } = request.params;

      const access = await canReadActivity(request, contactId);
      if (access !== 200) return reply.status(access).send({ error: 'Contact activity unavailable' });
      const contact = await prisma.contact.findFirst({
        where: { id: contactId, orgId: user.orgId, AND: patCrmContactPrivacyWhere(request) },
        select: { id: true },
      });
      if (!contact) return reply.status(404).send({ error: 'Contact not found' });

      const limit = Number(request.query.limit ?? 50);
      const cursorDate = request.query.cursor ? new Date(request.query.cursor) : null;
      const after = request.query.cursorId?.match(/^(note|activity):([\w:-]{1,160})$/);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 ||
          (cursorDate && Number.isNaN(cursorDate.getTime())) ||
          (request.query.cursorId && (!cursorDate || !after))) {
        return reply.status(400).send({ error: 'Invalid pagination' });
      }

      const categoriesArr = request.query.categories
        ? request.query.categories.split(',').map(s => s.trim()).filter(Boolean)
        : null;
      const includeNotes = !categoriesArr || categoriesArr.includes('note');
      const activityCategoriesFilter = categoriesArr
        ? categoriesArr.filter(c => c !== 'note')
        : null;
      // Tab matrix (categoriesArr → behavior):
      //   null (no param)            → notes + all activities (default xem mọi thứ)
      //   ['note']                   → notes ONLY (tab "Ghi chú")
      //   ['customer_info', ...]     → activities ONLY (tab "Hoạt động", filter category)
      //   ['note', 'customer_info']  → notes + filtered activities (tab "Tất cả")
      //
      // Activity query SKIP nếu user chỉ muốn 'note' (categoriesArr === ['note']):
      //   fetchActivities = không có filter (null) HOẶC có activity category nào đó.
      const fetchActivities =
        !categoriesArr || (activityCategoriesFilter !== null && activityCategoriesFilter.length > 0);

      // Both streams are sorted the same way. One extra row detects the next page after merging.
      const patWhere = patActivityWhere(request);
      if (patWhere && cursorDate) {
        if (!after) return reply.code(400).send({ error: 'Provide the cursor id with its date' });
        const row = after[1] === 'note'
          ? await prisma.note.findFirst({ where: { id: after[2], orgId: user.orgId, contactId, parentNoteId: null, createdAt: cursorDate }, select: { id: true } })
          : await prisma.activityLog.findFirst({ where: { ...patWhere, id: after[2], orgId: user.orgId,
            entityType: 'contact', entityId: contactId, createdAt: cursorDate }, select: { id: true } });
        if (!row) return reply.code(404).send({ error: 'Activity cursor not found' });
      }
      const overfetch = limit + 1;
      const noteCursor = olderThan(cursorDate, after?.[2], after?.[1] === 'activity');
      const activityCursor = olderThan(cursorDate, after?.[2]);

      const [notes, activities] = await Promise.all([
        includeNotes
          ? prisma.note.findMany({
              where: {
                orgId: user.orgId,
                contactId,
                parentNoteId: null,
                ...noteCursor,
              },
              include: {
                author: { select: { id: true, fullName: true, email: true } },
                reactions: {
                  select: { emoji: true, userId: true, user: { select: { fullName: true } } },
                },
                replies: {
                  where: { orgId: user.orgId, contactId },
                  include: { author: { select: { id: true, fullName: true } } },
                  orderBy: { createdAt: 'asc' },
                },
                appointment: { select: { id: true, appointmentDate: true, status: true } },
              },
              orderBy: newestFirst,
              take: overfetch,
            })
          : Promise.resolve([]),
        fetchActivities
          ? prisma.activityLog.findMany({
              where: {
                orgId: user.orgId,
                entityType: 'contact',
                entityId: contactId,
                ...patWhere,
                ...(activityCategoriesFilter && activityCategoriesFilter.length
                  ? { category: { in: activityCategoriesFilter } }
                  : {}),
                ...activityCursor,
              },
              include: {
                user: { select: { id: true, fullName: true, email: true } },
              },
              orderBy: newestFirst,
              take: overfetch,
            })
          : Promise.resolve([]),
      ]);

      const safeActivities = patWhere ? activities.map(row => projectPatActivity(row)) : await protectActivityDetails(request, contactId, activities);
      const merged: TimelineItem[] = [
        ...notes.map(n => ({ type: 'note' as const, createdAt: n.createdAt, data: n })),
        ...safeActivities.map(a => ({ type: 'activity' as const, createdAt: a.createdAt, data: a })),
      ].sort(compareTimeline);
      const last = merged.length > limit ? merged[limit - 1] : undefined;
      return {
        items: merged.slice(0, limit),
        nextCursor: last?.createdAt.toISOString() ?? null,
        nextCursorId: last ? last.type + ':' + last.data.id : null,
      };
    } catch (err) {
      logger.error('[timeline] Compact error:', err);
      return reply.status(500).send({ error: 'Failed to load timeline' });
    }
  });

  // ── GET /api/v1/customers/:id/activity-log — full filter page ───────────
  //   Query: cursor, limit, categories, actors, from, to, search
  app.get<{
    Params: { id: string };
    Querystring: {
      cursor?: string; cursorId?: string; limit?: string;
      categories?: string; actors?: string;
      from?: string; to?: string; search?: string;
    };
  }>('/api/v1/customers/:id/activity-log', { preHandler: requireGrant('contact', 'access') }, async (request, reply: FastifyReply) => {
    try {
      const user = request.user!;
      const { id: contactId } = request.params;

      const access = await canReadActivity(request, contactId);
      if (access !== 200) return reply.status(access).send({ error: 'Contact activity unavailable' });
      const contact = await prisma.contact.findFirst({
        where: { id: contactId, orgId: user.orgId, AND: patCrmContactPrivacyWhere(request) },
        select: { id: true },
      });
      if (!contact) return reply.status(404).send({ error: 'Contact not found' });

      const limit = Number(request.query.limit ?? 100);
      const cursorDate = request.query.cursor ? new Date(request.query.cursor) : null;
      const { cursorId } = request.query;
      if (!Number.isInteger(limit) || limit < 1 || limit > 500 ||
          (cursorDate && Number.isNaN(cursorDate.getTime())) ||
          (cursorId && (!cursorDate || !recordId.test(cursorId)))) {
        return reply.status(400).send({ error: 'Invalid pagination' });
      }

      // Parse filters
      const categoriesArr = request.query.categories
        ? request.query.categories.split(',').map(s => s.trim()).filter(Boolean)
        : null;
      const actorsArr = request.query.actors
        ? request.query.actors.split(',').map(s => s.trim()).filter(Boolean)
        : null;
      // actors có thể chứa: 'user:<userId>', 'bot', 'system', hoặc raw userId
      const actorTypes = new Set<string>();
      const actorUserIds: string[] = [];
      if (actorsArr) {
        for (const a of actorsArr) {
          if (a === 'bot' || a === 'system' || a === 'user') actorTypes.add(a);
          else if (a.startsWith('user:')) actorUserIds.push(a.slice(5));
          else actorUserIds.push(a);
        }
      }

      const fromDate = request.query.from ? new Date(request.query.from) : null;
      const toDate = request.query.to ? new Date(request.query.to) : null;
      const search = (request.query.search || '').trim();

      const patWhere = patActivityWhere(request);
      if (patWhere && cursorDate) {
        if (!cursorId) return reply.code(400).send({ error: 'Provide the cursor id with its date' });
        const row = await prisma.activityLog.findFirst({ where: { ...patWhere, id: cursorId, orgId: user.orgId,
          entityType: 'contact', entityId: contactId, createdAt: cursorDate }, select: { id: true } });
        if (!row) return reply.code(404).send({ error: 'Activity cursor not found' });
      }
      const conditions: Prisma.ActivityLogWhereInput[] = [olderThan(cursorDate, cursorId)];
      if (patWhere) {
        conditions.push(patWhere);
        if (search) conditions.push({ action: { contains: search, mode: 'insensitive' } });
      }
      const actorConditions: Prisma.ActivityLogWhereInput[] = [];
      if (actorUserIds.length) actorConditions.push({ userId: { in: actorUserIds } });
      if (actorTypes.size) actorConditions.push({ actorType: { in: [...actorTypes] } });
      if (actorConditions.length) conditions.push({ OR: actorConditions });
      if (toDate && /^\d{4}-\d{2}-\d{2}$/.test(request.query.to ?? '')) toDate.setUTCHours(23, 59, 59, 999);
      const gte = fromDate && !Number.isNaN(+fromDate) ? fromDate : undefined;
      const lte = toDate && !Number.isNaN(+toDate) ? toDate : undefined;
      const where: Prisma.ActivityLogWhereInput = {
        orgId: user.orgId, entityType: 'contact', entityId: contactId, AND: conditions,
        ...(categoriesArr?.length ? { category: { in: categoriesArr } } : {}),
        ...(gte || lte ? { createdAt: { gte, lte } } : {}),
      };
      const activities = await prisma.activityLog.findMany({
        where,
        include: {
          user: { select: { id: true, fullName: true, email: true } },
        },
        orderBy: newestFirst,
        take: limit + 1,
      });

      const last = activities.length > limit ? activities[limit - 1] : undefined;
      const safeActivities = patWhere
        ? activities.slice(0, limit).map(row => projectPatActivity(row))
        : await protectActivityDetails(request, contactId, activities.slice(0, limit));
      const needle = search.toLowerCase();
      const items = needle && !patWhere ? safeActivities.filter(activity =>
        activity.action.toLowerCase().includes(needle) || JSON.stringify(activity.details).toLowerCase().includes(needle)
      ) : safeActivities;
      return {
        items,
        nextCursor: last?.createdAt.toISOString() ?? null,
        nextCursorId: last?.id ?? null,
      };
    } catch (err) {
      logger.error('[timeline] Activity log error:', err);
      return reply.status(500).send({ error: 'Failed to load activity log' });
    }
  });

  // ── GET /api/v1/timeline/export — CSV download ──────────────────────────
  //   Query: customerId, format (csv default), from, to, categories
  app.get<{
    Querystring: {
      customerId?: string;
      format?: string;
      from?: string;
      to?: string;
      categories?: string;
    };
  }>('/api/v1/timeline/export', { preHandler: requireGrant('contact', 'access') }, async (request, reply: FastifyReply) => {
    try {
      const user = request.user!;
      const { customerId, from, to, categories } = request.query;
      const patWhere = patActivityWhere(request);
      const format = (patWhere ? 'base64' : request.query.format || 'csv').toLowerCase();
      if (format !== 'csv' && format !== 'base64') return reply.status(400).send({ error: 'Invalid export format' });

      if (!customerId) return reply.status(400).send({ error: 'customerId required' });
      const access = await canReadActivity(request, customerId);
      if (access !== 200) return reply.status(access).send({ error: 'Contact activity unavailable' });
      const contact = await prisma.contact.findFirst({
        where: { id: customerId, orgId: user.orgId, AND: patCrmContactPrivacyWhere(request) },
        select: { id: true, fullName: true },
      });
      if (!contact) return reply.status(404).send({ error: 'Contact not found' });

      const fromDate = from ? new Date(from) : null;
      const toDate = to ? new Date(to) : null;
      const period = format === 'base64' ? reportPeriod({ from, to }, false) : undefined;
      if (format === 'base64' && !period) {
        return reply.status(400).send({ error: 'Use an inclusive UTC date range of at most 366 days' });
      }
      if (!period && toDate && /^\d{4}-\d{2}-\d{2}$/.test(to ?? '')) toDate.setUTCHours(23, 59, 59, 999);
      const categoriesArr = categories ? categories.split(',').map(s => s.trim()).filter(Boolean) : null;

      const where: Record<string, unknown> = {
        orgId: user.orgId,
        entityType: 'contact',
        entityId: customerId,
        ...patWhere,
      };
      if (categoriesArr && categoriesArr.length) where.category = { in: categoriesArr };
      const dateConditions: Record<string, Date> = {};
      if (fromDate && !Number.isNaN(fromDate.getTime())) dateConditions.gte = fromDate;
      if (toDate && !Number.isNaN(toDate.getTime())) dateConditions.lte = toDate;
      if (period) where.createdAt = { gte: period.start, lt: period.end };
      else if (Object.keys(dateConditions).length) where.createdAt = dateConditions;

      // Cap export 10K rows to prevent runaway
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const maxRows = format === 'base64' ? 2_000 : 10_000;
      const rows = await prisma.activityLog.findMany({
        where: where as any,
        include: { user: { select: { fullName: true, email: true } } },
        orderBy: { createdAt: 'desc' },
        take: maxRows + (format === 'base64' ? 1 : 0),
      });

      const header = ['Thời gian', 'Category', 'Action', 'Actor type', 'Actor name', 'Details'];
      const escape = (s: string) => `"${(s || '').replace(/"/g, '""')}"`;
      const handoff = {
        webPath: '/contacts', contactId: customerId,
        instruction: 'Open the contact in authenticated CRM and export its activity log.',
      };
      if (format === 'base64' && rows.length > maxRows) return handoff;
      const safeRows = patWhere ? rows.map(row => projectPatActivity(row)) : await protectActivityDetails(request, customerId, rows);
      const values = safeRows.map(r => {
        const actorName = r.actorType === 'user'
          ? (r.user?.fullName || r.user?.email || '—')
          : r.actorType === 'bot' ? (r.botName || 'Bot')
          : (r.systemSource || 'System');
        return [
          r.createdAt.toISOString(),
          r.category || '',
          r.action,
          r.actorType,
          actorName,
          JSON.stringify(r.details ?? null),
        ];
      });
      if (format === 'base64') {
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('Activity');
        sheet.addRow(header);
        sheet.addRows(values);
        const bytes = Buffer.from(await workbook.xlsx.writeBuffer() as ArrayBuffer);
        if (bytes.length > maxInlineBytes) return handoff;
        return {
          filename: 'contact-activity.xlsx', mimeType: xlsxMime,
          size: bytes.length, data: bytes.toString('base64'),
        };
      }
      const lines = [header, ...values].map(row => row.map(escape).join(','));
      const csv = '﻿' + lines.join('\n');  // BOM cho Excel hiểu UTF-8

      const filename = `timeline-${contact.fullName || customerId}-${new Date().toISOString().slice(0, 10)}.csv`;
      reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .send(csv);
    } catch (err) {
      logger.error('[timeline] Export error:', err);
      return reply.status(500).send({ error: 'Failed to export' });
    }
  });
}
