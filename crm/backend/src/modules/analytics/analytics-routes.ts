/**
 * Conversion funnel, team performance, response time and custom reports.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import {
  getConversionFunnel,
  getTeamPerformance,
  getResponseTimeAnalysis,
  executeCustomReport,
} from './analytics-service.js';
import { authorizedReportScope, type ReportScope } from './report-access.js';
import { invalidReportPeriod, periodMetadata, reportPeriod } from './report-period.js';
import { validReportConfig } from './report-config.js';

const periodReports = {
  'conversion-funnel': getConversionFunnel,
  'team-performance': getTeamPerformance,
  'response-time': getResponseTimeAnalysis,
};

export async function canFilterReportUser(orgId: string, scope: ReportScope, userId?: string) {
  if (!userId) return true;
  if (scope.userIds !== null) return scope.userIds.includes(userId);
  return !!await prisma.user.findFirst({ where: { id: userId, orgId }, select: { id: true } });
}

export const invalidReportConfig = {
  error: 'Provide supported metrics, grouping, date range and filters. Response-time metrics support date and user grouping and the user filter.',
  code: 'invalid_report_config',
};
export const reportUserForbidden = { error: 'User is outside the report scope', code: 'report_user_forbidden' };

export async function analyticsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  for (const [key, buildReport] of Object.entries(periodReports)) {
    app.get('/api/v1/analytics/' + key, async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const scope = await authorizedReportScope(request, reply, 'analytics');
        if (!scope) return;
        const period = reportPeriod(request.query as { from?: string; to?: string });
        if (!period) return reply.code(400).send(invalidReportPeriod);
        const data = await buildReport(request.user!.orgId, period.from, period.to, scope);
        return { ...data, ...periodMetadata(period) };
      } catch (err) {
        logger.error('[analytics] Report error:', err);
        return reply.code(500).send({ error: 'Failed to fetch analytics report' });
      }
    });
  }

  app.post('/api/v1/analytics/custom', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const scope = await authorizedReportScope(request, reply, 'analytics');
      if (!scope) return;
      const config = request.body;
      if (!validReportConfig(config)) return reply.code(400).send(invalidReportConfig);
      const { orgId } = request.user!;
      if (!await canFilterReportUser(orgId, scope, config.filters?.userId)) {
        return reply.code(403).send(reportUserForbidden);
      }
      const data = await executeCustomReport(orgId, config, scope);
      return { ...data, ...periodMetadata(reportPeriod(config.dateRange)!) };
    } catch (err) {
      logger.error('[analytics] Custom report error:', err);
      return reply.code(500).send({ error: 'Failed to execute custom report' });
    }
  });
}
