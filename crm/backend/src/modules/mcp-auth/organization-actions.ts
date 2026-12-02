import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { getRedis } from '../../shared/redis-client.js';
import { logger } from '../../shared/utils/logger.js';

export function isOrganizationMcp(request: FastifyRequest): boolean {
  return request.headers['x-zalocrm-mcp-client'] === 'stdio' ||
    request.headers['x-zalocrm-mcp-credential'] !== undefined;
}

export async function auditOrganizationAction(
  actor: { orgId: string; id: string },
  action: string,
  entityType: string,
  entityId: string | null,
  details: Record<string, string | number | boolean | null> = {},
) {
  try {
    await prisma.activityLog.create({
      data: {
        orgId: actor.orgId, userId: actor.id, actorType: 'user',
        category: 'admin', action, entityType, entityId, details,
      },
    });
  } catch {
    logger.warn({ action }, 'Could not write organization audit entry');
  }
}

const resultTtl = 86_400;
type OperationResult = { digest: string; value?: unknown; status?: number };

function sortInput(key: string, value: unknown) {
  if (!key || value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

/** Reserve before the first effect. A lost result stays reserved to avoid a repeat send. */
export async function runOrganizationAction<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  execute: () => Promise<T>,
): Promise<T | FastifyReply> {
  if (!isOrganizationMcp(request)) return execute();
  const { operationId, ...input } = (request.body ?? {}) as { operationId?: string };
  if (typeof operationId !== 'string' || !/^[\w:-]{1,160}$/.test(operationId)) {
    return reply.code(400).send({ code: 'OPERATION_ID_REQUIRED' });
  }
  const { id, orgId } = request.user!;
  const redis = await getRedis();
  if (!redis) return reply.code(503).send({ code: 'OPERATION_STORE_UNAVAILABLE' });
  const digest = createHash('sha256').update(JSON.stringify({ url: request.url, method: request.method, input }, sortInput)).digest('hex');
  const key = 'mcp-org:' + createHash('sha256').update(JSON.stringify([orgId, id, operationId])).digest('hex');
  const entry: OperationResult = { digest };
  if (await redis.set(key, JSON.stringify(entry), 'EX', resultTtl, 'NX') !== 'OK') {
    const prior = await redis.get(key);
    const stored: OperationResult | null = prior ? JSON.parse(prior) : null;
    if (!stored) return reply.code(409).send({ code: 'OPERATION_OUTCOME_UNKNOWN' });
    if (stored.digest !== digest) return reply.code(409).send({ code: 'OPERATION_ID_CONFLICT' });
    if (stored.status === undefined) return reply.code(409).send({ code: 'OPERATION_OUTCOME_PENDING' });
    return reply.code(stored.status).send(stored.value);
  }
  const value = await execute();
  if (!reply.sent) {
    await redis.set(key, JSON.stringify({ digest, value, status: reply.statusCode }), 'EX', resultTtl);
  }
  return value;
}
