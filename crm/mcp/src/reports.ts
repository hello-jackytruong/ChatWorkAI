import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, page, segment, tool, type CrmClient } from './client.ts';

const dates = { from: z.iso.date().optional(), to: z.iso.date().optional() };
const dateRange = z.strictObject({ from: z.iso.date(), to: z.iso.date() }).refine(validPeriod, {
  message: 'Use an inclusive date range of at most 366 days.',
});
const filters = z.strictObject({
  userId: id.optional(), source: z.string().min(1).max(160).optional(), status: z.string().min(1).max(160).optional(),
});
const customConfig = {
  metrics: z.array(z.enum(['messages_sent', 'messages_received', 'contacts_new', 'contacts_converted', 'appointments', 'avg_response_time']))
    .min(1).max(6).refine(values => new Set(values).size === values.length, 'Select each metric once.'),
  groupBy: z.enum(['day', 'week', 'month', 'user', 'source']),
  dateRange,
  filters: filters.optional(),
};
const customSchema = z.strictObject(customConfig);
const savedTypes = ['conversion_funnel', 'team_performance', 'response_time', 'custom'] as const;
const savedConfig = z.union([customSchema, z.strictObject({ dateRange: dateRange.optional() })]);
const exportType = z.enum(['messages', 'contacts', 'appointments']);
const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const maxFileBytes = 512 * 1024;
const maxPage = 10_000;

type Paging = { page: number; limit: number };
type ReportRecord = Record<string, unknown>;
type Tables = Record<string, readonly string[]>;

const messageColumns = ['date', 'sent', 'received'];
const statusColumns = ['status', 'count'];
const analyticsTables = {
  'conversion-funnel': { stages: ['status', 'count', 'rate'] },
  'team-performance': { users: ['userId', 'fullName', 'messagesSent', 'contactsConverted', 'appointmentsCompleted', 'avgResponseTime'] },
  'response-time': { daily: ['date', 'avgSeconds'], byUser: ['userId', 'fullName', 'avgSeconds'] },
} satisfies Record<string, Tables>;

const dashboardTables = {
  kpi: {},
  'message-volume': { data: messageColumns },
  pipeline: { data: statusColumns },
  sources: { data: ['source', 'count'] },
  appointments: { data: statusColumns },
} satisfies Record<string, Tables>;

const reportTables = {
  messages: { data: [...messageColumns, 'total'] },
  contacts: { newPerDay: ['date', 'count'], byStatus: statusColumns },
  appointments: { byStatus: statusColumns, byType: ['type', 'count'] },
  overview: {
    funnel: statusColumns,
    topSales: ['userId', 'name', 'deptName', 'newContacts', 'closed'],
    riskNicks: ['id', 'name', 'ownerName', 'status', 'risk'],
  },
  'nick-fleet': { alerts: ['level', 'text'], nicks: ['id', 'name', 'ownerName', 'status'] },
  'sales-performance': {
    sales: ['userId', 'name', 'deptName', 'contacts', 'apptDone', 'apptNoShow', 'closed', 'score'],
    byDept: ['deptName', 'contacts', 'closed', 'closeRate'],
  },
  pipeline: {
    funnel: [...statusColumns, 'dropPct'],
    bySource: ['source', 'leads', 'closed', 'closeRate'],
  },
  engagement: {
    heatmap: ['contactId', 'name', 'cells'], patternDist: ['pattern', 'count'],
    cooling: ['contactId', 'name', 'saleName', 'silentDays', 'score'],
    hot: ['contactId', 'name', 'saleName', 'signal', 'score'],
  },
  'crm-usage': {
    bySale: ['userId', 'name', 'deptName', 'actions', 'activeDays', 'activeHours', 'avgActiveMinPerDay', 'results', 'effScore'],
    moduleUsage: ['module', 'label', 'actions', 'pct'], dailySeries: ['userId', 'name', 'points'],
    funnel: ['userId', 'name', 'sent', 'replied', 'appts', 'closed'],
    compare: ['userId', 'name', 'actions', 'prevActions', 'dActions', 'avgMin', 'prevAvgMin', 'dAvgMin'],
  },
} satisfies Record<string, Tables>;

type ReportType = keyof typeof reportTables;
const reportKpis: Partial<Record<ReportType, readonly string[]>> = {
  overview: ['totalContacts', 'newContacts', 'nicksOnline', 'nicksTotal', 'nicksNeedRelogin', 'apptToday', 'apptDone', 'closeRate'],
  'nick-fleet': ['total', 'online', 'needRelogin'],
  'sales-performance': ['activeSales', 'totalSales', 'avgCloseRate'],
  pipeline: ['closeRate'],
};
const reportLimits: Partial<Record<ReportType, string>> = {
  contacts: 'Status counts are a current snapshot. New contacts are counted over the requested dates.',
  overview: 'Contact and nick totals are snapshots. Rankings contain at most five rows.',
  'nick-fleet': 'Connection status is a current snapshot.',
  'sales-performance': 'Contact and closed counts are snapshots. Appointment counts use the selected dates.',
  pipeline: 'The funnel and source counts are snapshots. The close rate uses contacts created during the selected dates.',
  engagement: 'Metrics use visible contact-level rollups across that contact’s interactions. The heatmap covers the most recent 28 days.',
  'crm-usage': 'Time is estimated from CRM activity events. The API limits current and previous event samples to 100,000 each.',
};

function validPeriod({ from, to }: { from: string; to: string }) {
  const start = Date.parse(from);
  const end = Date.parse(to);
  return Number.isFinite(start) && Number.isFinite(end) && start <= end && end - start < 366 * 86_400_000;
}

function dateQuery({ from, to }: { from?: string; to?: string }) {
  const now = new Date();
  const last = to ?? now.toISOString().slice(0, 10);
  const first = from ?? new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  if ((from || to) && !validPeriod({ from: first, to: last })) {
    throw new Error('Use an inclusive date range of at most 366 days.');
  }
  return { ...(from && { from }), ...(to && { to }) };
}

function record(value: unknown): ReportRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CRM returned an invalid report.');
  return value as ReportRecord;
}

function select(value: unknown, columns: readonly string[]) {
  const row = record(value);
  return Object.fromEntries(columns.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
}

function tablePage<T>(rows: T[], { page, limit }: Paging) {
  const start = (page - 1) * limit;
  return { rows: rows.slice(start, start + limit), pagination: { page, limit, total: rows.length, hasMore: start + limit < rows.length } };
}

function summary(value: unknown, tables: Tables, paging: Paging, fields?: readonly string[], limits?: string) {
  const result = record(value);
  const keys = Object.keys(tables);
  const scalars = fields ? select(result, ['from', 'to', 'timezone', ...fields]) : Object.fromEntries(
    Object.entries(result).filter(([key, item]) => !keys.includes(key) && !Array.isArray(item)),
  );
  if (limits) scalars.limits = limits;
  const pagination: ReportRecord = {};
  for (const [key, columns] of Object.entries(tables)) {
    if (!Array.isArray(result[key])) continue;
    const table = tablePage(result[key], paging);
    scalars[key] = table.rows.map(row => select(row, columns));
    pagination[key] = table.pagination;
  }
  return { ...scalars, ...(keys.length && { columns: tables, pagination }) };
}

function customResult(value: unknown, paging: Paging) {
  const result = record(value);
  if (!Array.isArray(result.labels) || !Array.isArray(result.datasets)) return result;
  const table = tablePage(result.labels, paging);
  const start = (paging.page - 1) * paging.limit;
  return {
    ...result,
    labels: table.rows,
    datasets: result.datasets.map(item => {
      const dataset = record(item);
      return { ...dataset, data: Array.isArray(dataset.data) ? dataset.data.slice(start, start + paging.limit) : [] };
    }),
    columns: ['label', ...result.datasets.map(item => record(item).metric)],
    pagination: { labels: table.pagination },
  };
}

function ensureSupportedConfig(config: z.output<typeof customSchema>) {
  if (config.metrics.includes('avg_response_time') && (config.groupBy === 'source' || config.filters?.source || config.filters?.status)) {
    throw new Error('Average response time supports date or user grouping and the user filter.');
  }
}

function reportName() {
  return z.string().trim().min(1).max(160);
}

const reportPaging = { ...page, page: z.number().int().min(1).max(maxPage).default(1) };

export function registerReportTools(server: McpServer, crm: CrmClient) {
  tool(server, 'get_crm_dashboard', 'Read authorized dashboard KPIs, message volume, pipeline, sources, or appointments. Dates are inclusive and only apply to volume and appointments.', {
    section: z.enum(['kpi', 'message-volume', 'pipeline', 'sources', 'appointments']), ...dates, ...reportPaging,
  }, async ({ section, from, to, ...paging }) => {
    const query = dateQuery({ from, to });
    if ((from || to) && section !== 'message-volume' && section !== 'appointments') {
      throw new Error('Date filters apply to message-volume and appointments.');
    }
    return summary(await crm('/dashboard/' + section, { query }), dashboardTables[section], paging);
  });

  tool(server, 'get_dashboard_action_hub_me', 'Read personal Action Hub metrics and queues for yourself or an authorized user. CRM privacy masking applies.', {
    asUserId: id.optional(), ...reportPaging,
  }, async ({ asUserId, ...paging }) => summary(await crm('/dashboard/action-hub/me', { query: { asUserId } }), {
    urgent: ['conversationId', 'contactId', 'contactName', 'unreadCount', 'lastMessageAt', 'nickName', 'status', 'messagePreview', 'redacted', 'isPrivateNick'],
    appointments: ['id', 'title', 'appointmentDate', 'appointmentTime', 'location', 'contactId', 'contactName'],
    quotaNicks: ['id', 'displayName', 'isPrivate', 'messagesToday', 'friendsToday'],
    statusBreakdown: statusColumns,
    topTags: ['tag', 'count'],
  }, paging));

  tool(server, 'get_dashboard_action_hub_team', 'Read Action Hub team workload within your department scope. Use the department picker to select up to 50 departments.', {
    departmentIds: z.array(id).min(1).max(50).optional(), ...reportPaging,
  }, async ({ departmentIds, ...paging }) => summary(await crm('/dashboard/action-hub/team', {
    query: { deptIds: departmentIds?.join(',') },
  }), {
    perUser: ['userId', 'fullName', 'departmentName', 'deptRole', 'hasPrivateNick', 'unreplied', 'todayAppointments', 'totalContacts', 'closedThisWeek'],
  }, paging, ['today', 'scope', 'teamKpi', 'topUser', 'followSessions', 'responsePerf']));

  tool(server, 'get_dashboard_action_hub_system', 'Read organization-wide Action Hub system health, department ranking, and recent audit metadata. Requires an organization owner or administrator.', {
    ...reportPaging,
  }, async paging => summary(await crm('/dashboard/action-hub/system'), {
    deptRanking: ['departmentId', 'departmentName', 'memberCount', 'newLeadsThisMonth', 'closedThisMonth'],
    funnel: statusColumns, recentAudit: ['id', 'actorName', 'actorId', 'action', 'createdAt'],
  }, paging), true, false, 'crm:admin');

  tool(server, 'list_dashboard_picker_users', 'List users that can be selected in your Action Hub.', { ...reportPaging }, async paging =>
    summary(await crm('/dashboard/action-hub/picker/users'), {
      users: ['id', 'fullName', 'email', 'departmentId', 'departmentName', 'isSelf'],
    }, paging));

  tool(server, 'list_dashboard_picker_departments', 'List departments that can be selected in your Action Hub.', { ...reportPaging }, async paging =>
    summary(await crm('/dashboard/action-hub/picker/depts'), { depts: ['id', 'name', 'path', 'memberCount'] }, paging));

  tool(server, 'get_crm_report', 'Read Community CRM messages, contacts, appointments, overview, nick fleet, sales performance, pipeline, engagement or CRM usage. Dates are inclusive and some metrics are current snapshots.', {
    report: z.enum(['messages', 'contacts', 'appointments', 'overview', 'nick-fleet', 'sales-performance', 'pipeline', 'engagement', 'crm-usage']),
    ...dates, ...reportPaging,
  }, async ({ report, from, to, ...paging }) => {
    const result = record(await crm('/reports/' + report, { query: dateQuery({ from, to }) }));
    const keys = reportKpis[report];
    if (keys && result.kpis !== undefined) result.kpis = select(result.kpis, keys);
    return summary(result, reportTables[report], paging, undefined, reportLimits[report]);
  });

  tool(server, 'get_audit_report', 'Read the organization audit activity in the selected range and recent Zalo disconnections. Requires organization-wide audit access.', {
    ...dates, ...reportPaging,
  }, async ({ from, to, ...paging }) => {
    const result = record(await crm('/reports/audit', { query: dateQuery({ from, to }) }));
    return summary({
      ...result,
      kpis: select(result.kpis, ['changesToday', 'nickDisconnect24h']),
    }, {
      activity: ['id', 'ts', 'actorName', 'actorType', 'category', 'action', 'entityType', 'entityId'],
      disconnects: ['ts', 'nickName', 'reason', 'downMinutes'],
    }, paging, ['kpis'], 'Up to 20 audit activities in the requested range and 50 Zalo disconnections in the last 24 hours.');
  }, true, false, 'crm:admin');

  tool(server, 'get_crm_analytics', 'Read the conversion funnel, team performance, or response times for the requested inclusive UTC period.', {
    report: z.enum(['conversion-funnel', 'team-performance', 'response-time']), ...dates, ...reportPaging,
  }, async ({ report, from, to, ...paging }) =>
    summary(await crm('/analytics/' + report, { query: dateQuery({ from, to }) }), analyticsTables[report], paging));

  tool(server, 'run_custom_report', 'Run a read-only aggregate over CRM messages, contacts, appointments, or response time. Dates are inclusive UTC days.', {
    ...customConfig, ...reportPaging,
  }, async ({ page, limit, ...body }) => {
    ensureSupportedConfig(body);
    return customResult(await crm('/analytics/custom', { method: 'POST', body }), { page, limit });
  });

  tool(server, 'list_saved_reports', 'List saved reports visible to you. Running a report requires analytics access separately.', { ...reportPaging },
    query => crm('/saved-reports', { query }));

  tool(server, 'get_saved_report', 'Read a saved report and its configuration within your ownership scope.', { reportId: id },
    ({ reportId }) => crm('/saved-reports/' + segment(reportId)));

  tool(server, 'create_saved_report', 'Save a report configuration under your account. For custom reports, provide metrics, grouping and a date range.', {
    name: reportName(), type: z.enum(savedTypes), config: savedConfig.optional(),
  }, ({ name, type, config }) => {
    if (type === 'custom') ensureSupportedConfig(customSchema.parse(config));
    else if (config && 'metrics' in config) throw new Error('This report type requires only a date range.');
    return crm('/saved-reports', { method: 'POST', body: { name, type, ...(config !== undefined && { config }) } });
  }, false);

  tool(server, 'update_saved_report', 'Rename a saved report or replace its configuration within your ownership scope.', {
    reportId: id, name: reportName().optional(), config: savedConfig.optional(),
  }, ({ reportId, name, config }) => {
    if (name === undefined && config === undefined) throw new Error('Provide a name or configuration.');
    if (config && 'metrics' in config) ensureSupportedConfig(config);
    return crm('/saved-reports/' + segment(reportId), { method: 'PUT', body: { name, config } });
  }, false);

  tool(server, 'delete_saved_report', 'Request CRM approval to delete a saved report within your ownership scope.', {
    reportId: id,
    idempotencyKey: id.optional().describe('Use a unique key for a new approval request and reuse it to check a retry.'),
  }, ({ reportId, idempotencyKey }) => crm('/saved-reports/' + segment(reportId), { method: 'DELETE', idempotencyKey }), false, true);

  tool(server, 'run_saved_report', 'Run a saved report using your current dataset and analytics permissions.', {
    reportId: id, ...reportPaging,
  }, async ({ reportId, ...paging }) => {
    const result = record(await crm('/saved-reports/' + segment(reportId) + '/run', { method: 'POST' }));
    if (Array.isArray(result.labels)) return customResult(result, paging);
    const report = Array.isArray(result.stages) ? 'conversion-funnel' : Array.isArray(result.users) ? 'team-performance' : 'response-time';
    return summary(result, analyticsTables[report], paging);
  });

  tool(server, 'export_crm_report', 'Download the same authenticated XLSX used by the CRM web app. Returns base64 file bytes up to 512 KiB. Use the filename and MIME type to save the file.', {
    type: exportType, ...dates,
  }, async ({ type, from, to }) => {
    const result = record(await crm('/reports/export', { query: { type, format: 'base64', ...dateQuery({ from, to }) } }));
    const { mimeType, filename, size, data } = result;
    if (mimeType !== xlsxMime || filename !== type + '-report.xlsx' || typeof size !== 'number'
        || !Number.isSafeInteger(size) || size < 4 || size > maxFileBytes || typeof data !== 'string'
        || data.length !== 4 * Math.ceil(size / 3)) {
      throw new Error('CRM returned an invalid or oversized XLSX file.');
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length !== size || bytes.toString('base64') !== data || bytes.readUInt32BE() !== 0x504b0304) {
      throw new Error('CRM returned invalid XLSX bytes.');
    }
    return select(result, ['filename', 'mimeType', 'size', 'data', 'from', 'to', 'timezone', 'columns']);
  });
}
