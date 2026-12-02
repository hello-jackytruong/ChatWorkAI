/**
 * Detailed message, contact and appointment reports and their XLSX export.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import { authorizedReportScope, idFilter, idsSql, type ReportScope } from '../analytics/report-access.js';
import { invalidReportPeriod, periodMetadata, reportPeriod, type ReportPeriod } from '../analytics/report-period.js';
import { buildReportSheet, reportSheetLayouts, type BasicReportType } from './excel-sheet-builders.js';

const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const maxReportFileBytes = 512 * 1024;
type ReportQuery = { from?: string; to?: string; type?: string; format?: string };

export async function messageReportRows(orgId: string, scope: Pick<ReportScope, 'accountIds'>, { start, end }: ReportPeriod) {
  const rows = await tenantTransaction(tx => tx.$queryRaw<Array<{ date: Date; sent: bigint; received: bigint; total: bigint }>>`
    SELECT DATE(m.sent_at) AS date,
      COUNT(*) FILTER (WHERE m.sender_type = 'self') AS sent,
      COUNT(*) FILTER (WHERE m.sender_type = 'contact') AS received,
      COUNT(*) AS total
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.org_id = ${orgId} AND m.sent_at >= ${start} AND m.sent_at < ${end}
      ${idsSql(Prisma.sql`c.zalo_account_id`, scope.accountIds)}
    GROUP BY DATE(m.sent_at)
    ORDER BY date ASC
  `);
  return rows.map(row => ({
    date: dateKey(row.date), sent: Number(row.sent), received: Number(row.received), total: Number(row.total),
  }));
}

function dateKey(value: Date) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
}

async function newContacts(orgId: string, scope: ReportScope, { start, end }: ReportPeriod) {
  const rows = await tenantTransaction(tx => tx.$queryRaw<Array<{ date: Date; count: bigint }>>`
    SELECT DATE(created_at) AS date, COUNT(*) AS count
    FROM contacts
    WHERE org_id = ${orgId} AND created_at >= ${start} AND created_at < ${end}
      ${idsSql(Prisma.sql`id`, scope.contactIds)}
    GROUP BY DATE(created_at)
    ORDER BY date ASC
  `);
  return rows.map(row => ({ date: dateKey(row.date), count: Number(row.count) }));
}

function appointmentsFilter(orgId: string, scope: ReportScope, { start, end }: ReportPeriod) {
  return { orgId, contactId: idFilter(scope.contactIds), appointmentDate: { gte: start, lt: end } };
}

async function appointmentStatuses(orgId: string, scope: ReportScope, period: ReportPeriod) {
  const rows = await prisma.appointment.groupBy({
    by: ['status'], where: appointmentsFilter(orgId, scope, period), _count: true,
  });
  return rows.map(row => ({ status: row.status, count: row._count }));
}

async function withBasicReport<T>(
  request: FastifyRequest, reply: FastifyReply,
  handler: (orgId: string, scope: ReportScope, period: ReportPeriod, query: ReportQuery) => Promise<T>,
) {
  try {
    const scope = await authorizedReportScope(request, reply);
    if (!scope) return;
    const query = request.query as ReportQuery;
    const period = reportPeriod(query);
    if (!period) return reply.code(400).send(invalidReportPeriod);
    return await handler(request.user!.orgId, scope, period, query);
  } catch (err) {
    logger.error('[reports] Report error:', err);
    return reply.code(500).send({ error: 'Failed to fetch report' });
  }
}

function isExportType(value: string): value is BasicReportType {
  return Object.hasOwn(reportSheetLayouts, value);
}

const basicReportData = {
  messages: messageReportRows,
  contacts: newContacts,
  appointments: appointmentStatuses,
};

export async function reportRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  app.get('/api/v1/reports/messages', (request, reply) =>
    withBasicReport(request, reply, async (orgId, scope, period) => ({
      ...periodMetadata(period), data: await messageReportRows(orgId, scope, period),
    })),
  );

  app.get('/api/v1/reports/contacts', (request, reply) =>
    withBasicReport(request, reply, async (orgId, scope, period) => {
      const [newPerDay, statuses] = await Promise.all([
        newContacts(orgId, scope, period),
        prisma.contact.groupBy({
          by: ['status'], where: { orgId, id: idFilter(scope.contactIds), status: { not: null } }, _count: true,
        }),
      ]);
      return { ...periodMetadata(period), newPerDay, byStatus: statuses.map(row => ({ status: row.status, count: row._count })) };
    }),
  );

  app.get('/api/v1/reports/appointments', (request, reply) =>
    withBasicReport(request, reply, async (orgId, scope, period) => {
      const [byStatus, types] = await Promise.all([
        appointmentStatuses(orgId, scope, period),
        prisma.appointment.groupBy({ by: ['type'], where: appointmentsFilter(orgId, scope, period), _count: true }),
      ]);
      return { ...periodMetadata(period), byStatus, byType: types.map(row => ({ type: row.type, count: row._count })) };
    }),
  );

  app.get('/api/v1/reports/export', (request, reply) =>
    withBasicReport(request, reply, async (orgId, scope, period, { type = 'messages', format }) => {
      if (!isExportType(type) || (format !== undefined && format !== 'base64')) {
        return reply.code(400).send({ error: 'Export type must be messages, contacts, or appointments' });
      }
      const workbook = new ExcelJS.Workbook();
      const rows = await basicReportData[type](orgId, scope, period);
      buildReportSheet(workbook, type, rows);
      const buffer = Buffer.from(await workbook.xlsx.writeBuffer() as ArrayBuffer);
      if (buffer.length > maxReportFileBytes) {
        return reply.code(413).send({ error: 'Report file exceeds 512 KiB', code: 'report_export_too_large' });
      }

      const filename = type + '-report.xlsx';
      reply.header('Cache-Control', 'private, no-store');
      if (format === 'base64') {
        return {
          filename, mimeType: xlsxMime, size: buffer.length, data: buffer.toString('base64'),
          columns: reportSheetLayouts[type].columns.map(column => ({ key: column.key, header: column.header })),
          ...periodMetadata(period),
        };
      }
      reply.type(xlsxMime).header('Content-Disposition', 'attachment; filename=' + filename);
      return reply.send(buffer);
    }),
  );
}
