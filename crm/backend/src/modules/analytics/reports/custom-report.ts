/**
 * custom-report.ts — Execute user-defined report from predefined metrics.
 * Supports 6 metrics, 5 groupBy options, optional filters.
 *
 * SECURITY: All user-supplied values (filters.userId, filters.source, etc.)
 * MUST be passed as bound params via Prisma.sql/$queryRaw. Static SQL fragments
 * (dateExpr, dateCol, statusFilter) are derived from server-side enums and
 * validated against an allow-list before being wrapped in Prisma.raw.
 * Never feed user input through Prisma.raw.
 */
import { Prisma } from '@prisma/client';
import { idsSql, organizationReportScope, type ReportScope } from '../report-access.js';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';

export interface ReportConfig {
  metrics: string[]; // messages_sent | messages_received | contacts_new | contacts_converted | appointments | avg_response_time
  groupBy: 'day' | 'week' | 'month' | 'user' | 'source';
  dateRange: { from: string; to: string };
  filters?: { userId?: string; source?: string; status?: string };
}

export interface CustomReportResult {
  labels: string[];
  datasets: { metric: string; data: (number | null)[] }[];
}

// Allow-list for groupBy values that map to a TO_CHAR/DATE_TRUNC fragment.
const GROUP_BY_DATE = new Set(['day', 'week', 'month']);
// Allow-list for date columns used in dynamic fragments.
const DATE_COLUMN = new Set(['created_at', 'updated_at', 'sent_at', 'appointment_date', 'stat_date']);

export async function executeCustomReport(
  orgId: string,
  config: ReportConfig,
  scope: ReportScope = organizationReportScope,
): Promise<CustomReportResult> {
  const { from, to } = config.dateRange;
  const gte = new Date(from);
  const lt = new Date(to);
  lt.setUTCDate(lt.getUTCDate() + 1);

  const metricRows = await Promise.all(config.metrics.map(async (metric) => {
    const { labels, data } = await queryMetric(orgId, metric, config.groupBy, gte, lt, scope, config.filters);
    return { metric, values: new Map(labels.map((label, i) => [label, data[i]])) };
  }));
  const labels = Array.from(new Set(metricRows.flatMap(row => Array.from(row.values.keys()))));
  if (GROUP_BY_DATE.has(config.groupBy)) labels.sort();
  return {
    labels,
    datasets: metricRows.map(({ metric, values }) => ({ metric, data: labels.map(label => values.get(label) ?? (metric === 'avg_response_time' ? null : 0)) })),
  };
}

async function queryMetric(
  orgId: string,
  metric: string,
  groupBy: string,
  gte: Date,
  lt: Date,
  scope: ReportScope,
  filters?: ReportConfig['filters'],
): Promise<{ labels: string[]; data: number[] }> {
  switch (metric) {
    case 'messages_sent':
    case 'messages_received':
      return queryMessageMetric(orgId, metric, groupBy, gte, lt, scope, filters);
    case 'contacts_new':
      return queryContactMetric(orgId, 'new', groupBy, gte, lt, scope, filters);
    case 'contacts_converted':
      return queryContactMetric(orgId, 'converted', groupBy, gte, lt, scope, filters);
    case 'appointments':
      return queryAppointmentMetric(orgId, groupBy, gte, lt, scope, filters);
    case 'avg_response_time':
      return queryResponseTimeMetric(orgId, groupBy, gte, lt, scope, filters);
    default:
      return { labels: [], data: [] };
  }
}

function contactFilters(filters: ReportConfig['filters']): Prisma.Sql {
  const source = filters?.source ? Prisma.sql`AND ct.source = ${filters.source}` : Prisma.empty;
  const status = filters?.status ? Prisma.sql`AND ct.status = ${filters.status}` : Prisma.empty;
  return Prisma.sql`${source} ${status}`;
}

function userFilter(column: Prisma.Sql, filters: ReportConfig['filters']): Prisma.Sql {
  return filters?.userId ? Prisma.sql`AND ${column} = ${filters.userId}` : Prisma.empty;
}

async function queryMessageMetric(
  orgId: string, metric: string, groupBy: string, gte: Date, lt: Date,
  scope: ReportScope, filters?: ReportConfig['filters'],
): Promise<{ labels: string[]; data: number[] }> {
  const senderType = metric === 'messages_sent' ? 'self' : 'contact';
  const actor = senderType === 'self' ? Prisma.sql`m.replied_by_user_id` : Prisma.sql`za.owner_user_id`;
  const label = groupBy === 'user' ? Prisma.sql`COALESCE(u.full_name, 'N/A')`
    : groupBy === 'source' ? Prisma.sql`COALESCE(ct.source, 'N/A')` : groupByDateExpr(groupBy, 'm.sent_at');
  const rows = await tenantTransaction(tx => tx.$queryRaw<Array<{ label: string; cnt: bigint }>>`
    SELECT ${label} AS label, COUNT(*)::bigint AS cnt
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    LEFT JOIN zalo_accounts za ON za.id = c.zalo_account_id AND za.org_id = c.org_id
    LEFT JOIN users u ON u.id = ${actor} AND u.org_id = c.org_id
      ${idsSql(Prisma.sql`u.id`, scope.userIds)}
    LEFT JOIN contacts ct ON ct.id = c.contact_id AND ct.org_id = c.org_id
    WHERE c.org_id = ${orgId} AND m.sender_type = ${senderType}
      AND m.sent_at >= ${gte} AND m.sent_at < ${lt}
      ${idsSql(Prisma.sql`c.zalo_account_id`, scope.accountIds)}
      ${idsSql(Prisma.sql`c.contact_id`, scope.contactIds)}
      ${idsSql(actor, scope.userIds)}
      ${userFilter(actor, filters)} ${contactFilters(filters)}
    GROUP BY label ORDER BY label ASC`);
  return { labels: rows.map(row => row.label), data: rows.map(row => Number(row.cnt)) };
}

async function queryContactMetric(
  orgId: string, type: 'new' | 'converted', groupBy: string, gte: Date, lt: Date,
  scope: ReportScope, filters?: ReportConfig['filters'],
): Promise<{ labels: string[]; data: number[] }> {
  const dateColumn = type === 'new' ? 'ct.created_at' : 'ct.updated_at';
  const date = type === 'new' ? Prisma.sql`ct.created_at` : Prisma.sql`ct.updated_at`;
  const label = groupBy === 'user' ? Prisma.sql`COALESCE(u.full_name, 'Chưa gán')`
    : groupBy === 'source' ? Prisma.sql`COALESCE(ct.source, 'N/A')` : groupByDateExpr(groupBy, dateColumn);
  const status = type === 'converted' ? Prisma.sql`AND ct.status = 'converted'` : Prisma.empty;
  const rows = await tenantTransaction(tx => tx.$queryRaw<Array<{ label: string; cnt: bigint }>>`
    SELECT ${label} AS label, COUNT(*)::bigint AS cnt
    FROM contacts ct
    LEFT JOIN users u ON u.id = ct.assigned_user_id AND u.org_id = ct.org_id
      ${idsSql(Prisma.sql`u.id`, scope.userIds)}
    WHERE ct.org_id = ${orgId} AND ${date} >= ${gte} AND ${date} < ${lt}
      ${idsSql(Prisma.sql`ct.id`, scope.contactIds)}
      ${status} ${contactFilters(filters)} ${userFilter(Prisma.sql`ct.assigned_user_id`, filters)}
    GROUP BY label ORDER BY label ASC`);
  return { labels: rows.map(row => row.label), data: rows.map(row => Number(row.cnt)) };
}

async function queryAppointmentMetric(
  orgId: string, groupBy: string, gte: Date, lt: Date,
  scope: ReportScope, filters?: ReportConfig['filters'],
): Promise<{ labels: string[]; data: number[] }> {
  const label = groupBy === 'user' ? Prisma.sql`COALESCE(u.full_name, 'Chưa gán')`
    : groupBy === 'source' ? Prisma.sql`COALESCE(ct.source, 'N/A')` : groupByDateExpr(groupBy, 'a.appointment_date');
  const rows = await tenantTransaction(tx => tx.$queryRaw<Array<{ label: string; cnt: bigint }>>`
    SELECT ${label} AS label, COUNT(*)::bigint AS cnt
    FROM appointments a
    LEFT JOIN users u ON u.id = a.assigned_user_id AND u.org_id = a.org_id
      ${idsSql(Prisma.sql`u.id`, scope.userIds)}
    LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.org_id = a.org_id
    WHERE a.org_id = ${orgId} AND a.appointment_date >= ${gte} AND a.appointment_date < ${lt}
      ${idsSql(Prisma.sql`a.contact_id`, scope.contactIds)}
      ${contactFilters(filters)} ${userFilter(Prisma.sql`a.assigned_user_id`, filters)}
    GROUP BY label ORDER BY label ASC`);
  return { labels: rows.map(row => row.label), data: rows.map(row => Number(row.cnt)) };
}

async function queryResponseTimeMetric(
  orgId: string, groupBy: string, gte: Date, lt: Date,
  scope: ReportScope, filters?: ReportConfig['filters'],
): Promise<{ labels: string[]; data: number[] }> {
  const label = groupBy === 'user' ? Prisma.sql`u.full_name` : groupByDateExpr(groupBy, 'd.stat_date');
  const rows = await tenantTransaction(tx => tx.$queryRaw<Array<{ label: string; avg_rt: number }>>`
    SELECT ${label} AS label, AVG(d.avg_response_time_seconds)::float AS avg_rt
    FROM daily_message_stats d JOIN users u ON u.id = d.user_id AND u.org_id = d.org_id
    WHERE d.org_id = ${orgId} AND d.stat_date >= ${gte}::date AND d.stat_date < ${lt}::date
      AND d.avg_response_time_seconds IS NOT NULL
      ${idsSql(Prisma.sql`d.user_id`, scope.userIds)}
      ${idsSql(Prisma.sql`d.zalo_account_id`, scope.accountIds)}
      ${userFilter(Prisma.sql`d.user_id`, filters)}
    GROUP BY label ORDER BY label ASC`);
  return { labels: rows.map(row => row.label), data: rows.map(row => Math.round(row.avg_rt)) };
}

/**
 * Build a TO_CHAR/DATE_TRUNC fragment for the given groupBy + column.
 * Both inputs MUST be validated against the allow-lists (Prisma.raw is otherwise unsafe).
 */
function groupByDateExpr(groupBy: string, col: string): Prisma.Sql {
  if (!GROUP_BY_DATE.has(groupBy)) {
    throw new Error(`Invalid groupBy for date expr: ${groupBy}`);
  }
  assertDateColumn(col.split('.').pop() || col); // accept "m.sent_at"
  const colRaw = Prisma.raw(col);
  switch (groupBy) {
    case 'week':
      return Prisma.sql`TO_CHAR(DATE_TRUNC('week', ${colRaw}), 'IYYY-"W"IW')`;
    case 'month':
      return Prisma.sql`TO_CHAR(${colRaw}, 'YYYY-MM')`;
    default: // day
      return Prisma.sql`TO_CHAR(${colRaw}, 'YYYY-MM-DD')`;
  }
}

function assertDateColumn(col: string): void {
  if (!DATE_COLUMN.has(col)) {
    throw new Error(`Invalid date column: ${col}`);
  }
}
