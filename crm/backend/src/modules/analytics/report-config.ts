import type { ReportConfig } from './analytics-service.js';
import { reportPeriod } from './report-period.js';

const metrics = new Set([
  'messages_sent', 'messages_received', 'contacts_new', 'contacts_converted',
  'appointments', 'avg_response_time',
]);
const groups = new Set(['day', 'week', 'month', 'user', 'source']);
const filterNames = new Set(['userId', 'source', 'status']);
export const savedReportTypes = ['conversion_funnel', 'team_performance', 'response_time', 'custom'] as const;
export type SavedReportType = typeof savedReportTypes[number];

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function validReportConfig(value: unknown): value is ReportConfig {
  const config = record(value);
  const dates = record(config?.dateRange);
  if (!config || !Array.isArray(config.metrics) || config.metrics.length === 0 || config.metrics.length > metrics.size
      || new Set(config.metrics).size !== config.metrics.length || !config.metrics.every(metric => metrics.has(metric))
      || typeof config.groupBy !== 'string' || !groups.has(config.groupBy) || !dates || !reportPeriod(dates, false)) {
    return false;
  }
  const filters = record(config.filters);
  if (config.metrics.includes('avg_response_time') && (config.groupBy === 'source' || filters?.source || filters?.status)) return false;
  if (config.filters === undefined) return true;
  return !!filters && Object.entries(filters).every(([key, value]) =>
    filterNames.has(key) && typeof value === 'string' && value.length > 0 && value.length <= 160,
  );
}

export function validSavedReportType(value: unknown): value is SavedReportType {
  return typeof value === 'string' && (savedReportTypes as readonly string[]).includes(value);
}
