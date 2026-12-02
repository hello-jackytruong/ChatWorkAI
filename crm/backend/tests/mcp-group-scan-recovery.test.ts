import { randomUUID } from 'node:crypto';
import fastifyJwt from '@fastify/jwt';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { GroupScanJobData } from '../src/modules/zalo/group-scan-queue.js';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { injectFixtureStdio, signFixtureAccess } from './auth-session-fixture.js';

const { addJob, getJob, roster, worker } = vi.hoisted(() => ({
  addJob: vi.fn<(name: string, data: GroupScanJobData, opts: { jobId: string }) => Promise<void>>(),
  getJob: vi.fn(async (_id: string) => undefined),
  roster: vi.fn(async () => { throw new Error('The revoked actor must never reach the roster reader.'); }),
  worker: { process: undefined as undefined | ((job: { data: GroupScanJobData }) => Promise<void>) },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = addJob;
    getJob = getJob;
    on() {}
    async close() {}
  },
  Worker: class {
    constructor(_name: string, process: typeof worker.process) { worker.process = process; }
    on() {}
    async close() {}
    async waitUntilReady() {}
  },
}));
vi.mock('ioredis', () => {
  class Redis {
    duplicate() { return new Redis(); }
    on() {}
    async quit() {}
    disconnect() {}
  }
  return { Redis, default: Redis };
});
const nonces = new Set<string>();
vi.mock('../src/shared/redis-client.js', () => ({
  getRedis: async () => ({ set: async (key: string) => nonces.has(key) ? null : (nonces.add(key), 'OK') }),
}));
vi.mock('../src/modules/zalo/group-roster.js', () => ({ scanGroupRoster: roster }));
vi.mock('../src/shared/zalo-operations.js', () => ({
  zaloOps: { getAllGroups: vi.fn(async () => { throw new Error('Selected scans need no online group lookup.'); }) },
  ZaloOpError: class extends Error {},
}));

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('durable MCP Group Scan recovery', () => {
  it('recovers a committed scan by deterministic job ID and rechecks its persisted requester', async () => {
    const fixture = await createChatbotDb();
    const app = Fastify({ logger: false });
    vi.stubEnv('DATABASE_URL', fixture.url);
    vi.stubEnv('MCP_ZALO_OPERATIONS_ENABLED', 'true');
    const { prisma } = await import('../src/shared/database/prisma-client.js');
    const { startGroupScanWorker, stopGroupScanWorker } = await import('../src/modules/zalo/group-scan-queue.js');
    try {
      const { groupScanRoutes } = await import('../src/modules/zalo/group-scan-routes.js');
      const { mountMcpStdioAuthorization } = await import('../src/modules/mcp-auth/routes.js');
      const { mountStdioMcpAudit } = await import('../src/modules/mcp-auth/workspace-stdio-audit.js');
      const { updateMcpWorkspacePolicy } = await import('../src/modules/mcp-auth/workspace-policy.js');
      await app.register(fastifyJwt, { secret: 'local-group-scan-recovery-test-secret' });
      mountMcpStdioAuthorization(app);
      mountStdioMcpAudit(app);
      await app.register(groupScanRoutes);

      const orgId = randomUUID();
      const ownerId = randomUUID();
      const requesterId = randomUUID();
      const accountId = randomUUID();
      const requesterEmail = 'scanner@example.test';
      await prisma.organization.create({ data: { id: orgId, name: 'Scan fixture' } });
      const group = await prisma.permissionGroup.create({ data: {
        orgId, name: 'Scanner', grants: { mcp: { access: true }, zalo_account: { access: true } },
      } });
      await prisma.user.createMany({ data: [
        { id: ownerId, orgId, fullName: 'Owner', passwordHash: 'fixture', role: 'owner' },
        { id: requesterId, orgId, fullName: 'Requester', passwordHash: 'fixture', role: 'member', email: requesterEmail, permissionGroupId: group.id },
      ] });
      await prisma.zaloAccount.create({ data: { id: accountId, orgId, ownerUserId: ownerId } });
      const grant = await prisma.zaloAccountAccess.create({ data: { zaloAccountId: accountId, userId: requesterId, permission: 'read' } });

      const token = await signFixtureAccess(app, fixture.pool, requesterId, orgId);
      const url = '/api/v1/zalo-accounts/' + accountId + '/group-scans';
      addJob.mockRejectedValueOnce(new Error('fixture queue unavailable')).mockResolvedValue(undefined);
      const response = await injectFixtureStdio(app, token, 'POST', url, { groupIds: ['fixture-group'], requestedById: ownerId });
      expect(response.statusCode).toBe(202);
      const { scan } = response.json();
      expect(response.json()).toMatchObject({ scan: { state: 'queued' }, queuePending: true });

      const committed = await fixture.pool.query(
        'SELECT state, requested_by_id FROM group_scans WHERE id = $1',
        [scan.id],
      );
      expect(committed.rows).toEqual([{ state: 'queued', requested_by_id: requesterId }]);
      expect(addJob).toHaveBeenCalledTimes(1);
      expect(addJob.mock.calls[0]?.[2]).toEqual({ jobId: 'gs-' + scan.id });

      await stopGroupScanWorker();
      startGroupScanWorker();
      await vi.waitFor(() => expect(addJob).toHaveBeenCalledTimes(2));
      const [name, recovered, options] = addJob.mock.calls[1]!;
      expect(getJob).toHaveBeenCalledWith('gs-' + scan.id);
      expect(name).toBe('scan-groups');
      expect(options).toEqual({ jobId: 'gs-' + scan.id });
      const queuedData = JSON.parse(JSON.stringify(recovered)) as GroupScanJobData;
      expect(queuedData).toEqual({ scanId: scan.id });

      await prisma.zaloAccountAccess.delete({ where: { id: grant.id } });
      expect(worker.process).toBeTypeOf('function');
      await worker.process!({ data: queuedData });
      const finished = await prisma.groupScan.findUniqueOrThrow({ where: { id: scan.id } });
      expect(finished).toMatchObject({ state: 'failed', error: 'access_revoked', requestedById: requesterId });
      expect(roster).not.toHaveBeenCalled();

      await prisma.zaloAccountAccess.create({ data: { zaloAccountId: accountId, userId: requesterId, permission: 'read' } });
      const beforePause = await injectFixtureStdio(app, token, 'POST', url, { groupIds: ['fixture-group'] });
      expect(beforePause.statusCode).toBe(201);
      const { scan: queued } = beforePause.json();
      await updateMcpWorkspacePolicy({ orgId, id: ownerId }, false, 0);
      await worker.process!({ data: { scanId: queued.id } });
      expect(await prisma.groupScan.findUniqueOrThrow({ where: { id: queued.id } }))
        .toMatchObject({ state: 'failed', error: 'MCP_WORKSPACE_PAUSED' });
      expect(roster).not.toHaveBeenCalled();
      const audit = await fixture.pool.query('SELECT outcome, details FROM mcp_audit_events WHERE org_id=$1 AND trace_id=$2', [orgId, queued.id]);
      expect(audit.rows).toMatchObject([{ outcome: 'denied', details: { parentTraceId: beforePause.headers['x-zalocrm-trace-id'] } }]);
    } finally {
      await stopGroupScanWorker();
      await app.close();
      await prisma.$disconnect();
      await fixture.close();
      vi.unstubAllEnvs();
    }
  }, 60_000);
});
