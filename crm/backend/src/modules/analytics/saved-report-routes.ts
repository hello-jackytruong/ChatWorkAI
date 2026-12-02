/**
 * Saved-report metadata follows owner scope. Execution also needs report access.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Prisma } from '@prisma/client';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import { approvalEffectFailure, WorkspaceApprovalError } from '../mcp-auth/workspace-approvals.js';
import { getConversionFunnel, getTeamPerformance, getResponseTimeAnalysis, executeCustomReport } from './analytics-service.js';
import { canFilterReportUser, invalidReportConfig, reportUserForbidden } from './analytics-routes.js';
import { authorizedReportScope, savedReportOwnerWhere } from './report-access.js';
import { record, validReportConfig, validSavedReportType } from './report-config.js';
import { invalidReportPeriod, periodMetadata, reportPeriod } from './report-period.js';

const periodReports = {
  conversion_funnel: getConversionFunnel,
  team_performance: getTeamPerformance,
  response_time: getResponseTimeAnalysis,
};

const notFound = { error: 'Report not found' };

async function ownedReports(request: FastifyRequest, purpose: 'read' | 'write' = 'read') {
  const { orgId, id: userId, role } = request.user!;
  return savedReportOwnerWhere(orgId, userId, role, purpose);
}

function nameIsValid(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && name.length <= 160;
}

function configIsValid(type: string, config: unknown): config is Prisma.InputJsonObject {
  if (type === 'custom') return validReportConfig(config);
  const settings = record(config);
  return !!settings && (settings.dateRange === undefined || !!reportPeriod(record(settings.dateRange), false));
}

function saveError(reply: FastifyReply, err: unknown, operation: string) {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
    return reply.code(404).send(notFound);
  }
  logger.error('[saved-reports] ' + operation + ' error:', err);
  return reply.code(500).send({ error: 'Saved report request failed' });
}

export async function savedReportRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler', requireGrant('engagement_score', 'access'));

  app.get('/api/v1/saved-reports', async (request, reply) => {
    try {
      const where = await ownedReports(request);
      const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
      const query = request.query as { page?: string; limit?: string };
      if (query.page === undefined && query.limit === undefined) {
        return { data: await prisma.savedReport.findMany({ where, orderBy }) };
      }
      const page = Number(query.page ?? 1);
      const limit = Number(query.limit ?? 20);
      if (!Number.isSafeInteger(page) || page < 1 || page > 10_000 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        return reply.code(400).send({ error: 'Provide page 1–10000 and limit 1–100', code: 'invalid_report_page' });
      }
      const skip = (page - 1) * limit;
      const [data, total] = await tenantTransaction(tx => Promise.all([
        tx.savedReport.findMany({ where, orderBy, skip, take: limit }),
        tx.savedReport.count({ where }),
      ]), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      return { data, page, limit, total, hasMore: skip + data.length < total };
    } catch (err) {
      return saveError(reply, err, 'list');
    }
  });

  app.post('/api/v1/saved-reports', async (request, reply) => {
    try {
      const { orgId, id: userId } = request.user!;
      const body = record(request.body);
      if (!body || !nameIsValid(body.name) || !validSavedReportType(body.type)) {
        return reply.code(400).send({ error: 'A name and known report type are required' });
      }
      const config = body.config ?? {};
      if (!configIsValid(body.type, config)) return reply.code(400).send(invalidReportConfig);
      const report = await prisma.savedReport.create({
        data: { orgId, name: body.name, type: body.type, config, createdBy: userId },
      });
      return reply.code(201).send(report);
    } catch (err) {
      return saveError(reply, err, 'create');
    }
  });

  app.get('/api/v1/saved-reports/:id', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const where = { id, ...await ownedReports(request) };
      const report = await prisma.savedReport.findFirst({ where });
      return report ?? reply.code(404).send(notFound);
    } catch (err) {
      return saveError(reply, err, 'get');
    }
  });

  app.put('/api/v1/saved-reports/:id', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const where = { id, ...await ownedReports(request, 'write') };
      const report = await prisma.savedReport.findFirst({ where });
      if (!report) return reply.code(404).send(notFound);
      const body = record(request.body);
      if (!body || (body.name !== undefined && !nameIsValid(body.name))) {
        return reply.code(400).send({ error: 'Provide a valid report name' });
      }
      const { name, config } = body;
      if (config !== undefined && !configIsValid(report.type, config)) {
        return reply.code(400).send(invalidReportConfig);
      }
      return await prisma.savedReport.update({
        where,
        data: { ...(typeof name === 'string' && { name }), ...(config !== undefined && { config: config as Prisma.InputJsonObject }) },
      });
    } catch (err) {
      return saveError(reply, err, 'edit');
    }
  });

  app.delete('/api/v1/saved-reports/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (request.mcpProvenance) {
      if (!request.mcpApprovalBeforeEffect) return reply.code(403).send({ code: 'MCP_APPROVAL_OPERATION_BLOCKED' });
      try {
        await request.mcpApprovalBeforeEffect(undefined, async (tx, ids) => {
          if (ids.length !== 1 || ids[0] !== id) throw new WorkspaceApprovalError(403, 'MCP_APPROVAL_SCOPE_DENIED');
          await tx.savedReport.delete({ where: { id, orgId: request.user.orgId } });
        });
        return { success: true };
      } catch (err) {
        return approvalEffectFailure(reply, err);
      }
    }
    try {
      await prisma.savedReport.delete({ where: { id, ...await ownedReports(request, 'write') } });
      return { success: true };
    } catch (err) {
      return saveError(reply, err, 'delete');
    }
  });

  app.post('/api/v1/saved-reports/:id/run', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const report = await prisma.savedReport.findFirst({ where: { id, ...await ownedReports(request) } });
      if (!report) return reply.code(404).send(notFound);
      const scope = await authorizedReportScope(request, reply, 'analytics');
      if (!scope) return;
      const { orgId } = request.user!;
      if (!validSavedReportType(report.type)) return reply.code(400).send({ error: 'Unknown report type' });

      const config = record(report.config);
      const period = reportPeriod(record(config?.dateRange));
      if (!period) return reply.code(400).send(invalidReportPeriod);
      if (report.type === 'custom') {
        if (!validReportConfig(config)) return reply.code(400).send(invalidReportConfig);
        if (!await canFilterReportUser(orgId, scope, config.filters?.userId)) {
          return reply.code(403).send(reportUserForbidden);
        }
        return { ...await executeCustomReport(orgId, config, scope), ...periodMetadata(period) };
      }
      const data = await periodReports[report.type](orgId, period.from, period.to, scope);
      return { ...data, ...periodMetadata(period) };
    } catch (err) {
      return saveError(reply, err, 'run');
    }
  });
}
