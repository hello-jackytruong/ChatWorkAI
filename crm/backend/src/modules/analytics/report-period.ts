const dayMillis = 86_400_000;
const maxReportDays = 366;

export interface ReportPeriod {
  from: string;
  to: string;
  start: Date;
  end: Date;
  timezone: 'UTC';
}

export function utcDay(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const date = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return;
  return date;
}

export function reportPeriod(query: { from?: unknown; to?: unknown } = {}, useDefaults = true): ReportPeriod | undefined {
  const now = new Date();
  const from = query.from ?? (useDefaults ? new Date(now.getTime() - 30 * dayMillis).toISOString().slice(0, 10) : undefined);
  const to = query.to ?? (useDefaults ? now.toISOString().slice(0, 10) : undefined);
  const start = utcDay(from);
  const last = utcDay(to);
  if (typeof from !== 'string' || typeof to !== 'string' || !start || !last || start > last) return;
  const end = new Date(last.getTime() + dayMillis);
  if (end.getTime() - start.getTime() > maxReportDays * dayMillis) return;
  return { from, to, start, end, timezone: 'UTC' };
}

export const invalidReportPeriod = {
  error: 'Provide a valid YYYY-MM-DD report range of up to 366 inclusive days',
  code: 'invalid_report_period',
};

export function periodMetadata({ from, to, timezone }: ReportPeriod) {
  return { from, to, timezone };
}
