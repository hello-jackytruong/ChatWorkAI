/**
 * response-time.ts — Average response time analysis from DailyMessageStat.
 * Daily trend, overall avg, and per-user breakdown.
 */
import { Prisma } from '@prisma/client';
import { idsSql, organizationReportScope, type ReportScope } from '../report-access.js';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';

export interface DailyResponseTime {
  date: string;
  avgSeconds: number;
}

export interface UserResponseTime {
  userId: string;
  fullName: string;
  avgSeconds: number;
}

export interface ResponseTimeResult {
  daily: DailyResponseTime[];
  overall: number | null;
  byUser: UserResponseTime[];
}

export async function getResponseTimeAnalysis(
  orgId: string,
  from: string,
  to: string,
  scope: ReportScope = organizationReportScope,
): Promise<ResponseTimeResult> {
  const [dailyRows, overallRows, userRows] = await Promise.all([
    // Daily avg
    tenantTransaction(tx => tx.$queryRaw<Array<{ stat_date: Date; avg_rt: number }>>`
      SELECT stat_date, AVG(avg_response_time_seconds)::float AS avg_rt
      FROM daily_message_stats
      WHERE org_id = ${orgId}
        ${idsSql(Prisma.sql`user_id`, scope.userIds)}
        ${idsSql(Prisma.sql`zalo_account_id`, scope.accountIds)}
        AND stat_date >= ${from}::date AND stat_date <= ${to}::date
        AND avg_response_time_seconds IS NOT NULL
      GROUP BY stat_date
      ORDER BY stat_date ASC
    `),
    // Overall avg
    tenantTransaction(tx => tx.$queryRaw<[{ avg_rt: number | null }]>`
      SELECT AVG(avg_response_time_seconds)::float AS avg_rt
      FROM daily_message_stats
      WHERE org_id = ${orgId}
        ${idsSql(Prisma.sql`user_id`, scope.userIds)}
        ${idsSql(Prisma.sql`zalo_account_id`, scope.accountIds)}
        AND stat_date >= ${from}::date AND stat_date <= ${to}::date
        AND avg_response_time_seconds IS NOT NULL
    `),
    // Per-user avg
    tenantTransaction(tx => tx.$queryRaw<Array<{ user_id: string; full_name: string; avg_rt: number }>>`
      SELECT d.user_id, u.full_name, AVG(d.avg_response_time_seconds)::float AS avg_rt
      FROM daily_message_stats d
      JOIN users u ON u.id = d.user_id AND u.org_id = d.org_id
      WHERE d.org_id = ${orgId}
        ${idsSql(Prisma.sql`d.user_id`, scope.userIds)}
        ${idsSql(Prisma.sql`d.zalo_account_id`, scope.accountIds)}
        AND d.stat_date >= ${from}::date AND d.stat_date <= ${to}::date
        AND d.avg_response_time_seconds IS NOT NULL
      GROUP BY d.user_id, u.full_name
      ORDER BY avg_rt ASC
    `),
  ]);

  return {
    daily: dailyRows.map((r) => ({
      date: r.stat_date instanceof Date
        ? r.stat_date.toISOString().split('T')[0]
        : String(r.stat_date),
      avgSeconds: Math.round(r.avg_rt),
    })),
    overall: overallRows[0]?.avg_rt == null ? null : Math.round(overallRows[0].avg_rt),
    byUser: userRows.map((r) => ({
      userId: r.user_id,
      fullName: r.full_name,
      avgSeconds: Math.round(r.avg_rt),
    })),
  };
}
