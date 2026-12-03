import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('workspace MCP audit on isolated PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof createChatbotDb>>;
  let audit: typeof import('../src/modules/mcp-auth/workspace-audit.js');
  let prisma: typeof import('../src/shared/database/prisma-client.js').prisma;
  const orgId = randomUUID();
  const otherOrg = randomUUID();
  const actorId = randomUUID();
  const teammate = randomUUID();

  beforeAll(async () => {
    database = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', database.url);
    prisma = (await import('../src/shared/database/prisma-client.js')).prisma;
    audit = await import('../src/modules/mcp-auth/workspace-audit.js');
    await database.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES ($1,$1,now()),($2,$2,now())', [orgId, otherOrg]);
  }, 150000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await database?.close();
    vi.unstubAllEnvs();
  });

  it('links accepted group scans and draft approvals to the confirmed job identity', () => {
    const operationId = randomUUID();
    expect(audit.classifyWorkspaceMcpOutcome(201, { scan: { id: operationId, state: 'queued' } }, true))
      .toMatchObject({ outcome: 'accepted', details: { operationId } });
    expect(audit.classifyWorkspaceMcpOutcome(200, { alreadyRunning: true, scan: { id: operationId, state: 'running' } }, true))
      .toMatchObject({ outcome: 'accepted', details: { operationId } });
    expect(audit.classifyWorkspaceMcpOutcome(200, { status: 'approved', operationId }, true))
      .toMatchObject({ outcome: 'accepted', details: { operationId } });
  });

  it('links native send success and uncertain writes to the write receipt', () => {
    const operationId = randomUUID();
    expect(audit.classifyWorkspaceMcpOutcome(200, { zaloMsgId: '123', metadata: { mcpOperationId: operationId } }, true))
      .toMatchObject({ outcome: 'success', details: { operationId } });
    expect(audit.classifyWorkspaceMcpOutcome(409, { code: 'MCP_WRITE_OUTCOME_UNKNOWN', operationId }, true))
      .toMatchObject({ outcome: 'unknown', details: { operationId } });
  });

  it('stores only typed metadata, isolates actors and tenants, and updates only a matching start', async () => {
    const traceId = randomUUID();
    const operationId = randomUUID();
    const event = { orgId, actorId, traceId, source: 'oauth' as const, tool: 'send_message' };
    const privateInput = 'Bearer a.private.token 0901234567 prompt message stack';
    await audit.writeWorkspaceMcpAudit({ ...event, outcome: 'running', details: {
      assistantRunId: randomUUID(),
      ...{ authorization: privateInput, message: privateInput, phone: privateInput, stack: privateInput },
    } });
    await audit.writeWorkspaceMcpAudit({ ...event, orgId: otherOrg, outcome: 'success' });
    await audit.writeWorkspaceMcpAudit({ ...event, actorId: teammate, phase: 'finish', outcome: 'success' });
    expect(await audit.detailWorkspaceMcpAudit(orgId, actorId, traceId)).toMatchObject({ outcome: 'running' });
    await audit.writeWorkspaceMcpAudit({ ...event, phase: 'finish', outcome: 'accepted', durationMs: 21, details: {
      operationId, parentTraceId: traceId, httpStatus: 202, resourceId: '0901234567', changedFields: ['enabled', privateInput],
    } });
    await audit.writeWorkspaceMcpAudit({ ...event, phase: 'finish', outcome: 'success' });
    const item = await audit.detailWorkspaceMcpAudit(orgId, actorId, traceId);
    expect(item).toMatchObject({ outcome: 'accepted', durationMs: 21, details: {
      operationId, parentTraceId: traceId, assistantRunId: expect.any(String), httpStatus: 202,
    } });
    expect(JSON.stringify(item)).not.toContain(privateInput);
    expect(JSON.stringify(item)).not.toContain('0901234567');
    const persisted = await database.pool.query('SELECT details FROM mcp_audit_events WHERE org_id=$1 AND trace_id=$2', [orgId, traceId]);
    expect(persisted.rows[0].details).toEqual(item?.details);
    expect(await audit.detailWorkspaceMcpAudit(orgId, teammate, traceId)).toBeNull();
    expect(await audit.detailWorkspaceMcpAudit(otherOrg, undefined, traceId)).toMatchObject({ outcome: 'success' });
    expect(await audit.listWorkspaceMcpAudit(orgId, actorId, { actorId: teammate })).toEqual({ items: [], nextCursor: null });
  });

  it('paginates tied timestamps, filters unknown starts, and prunes only expired rows in the tenant', async () => {
    const seeded = await Promise.all(Array.from({ length: 3 }, () => audit.writeWorkspaceMcpAudit({
      orgId, actorId: teammate, traceId: randomUUID(), source: 'stdio', outcome: 'running',
    })));
    const traceIds = seeded.map(item => item!.traceId);
    await database.pool.query('UPDATE mcp_audit_events SET created_at=$1 WHERE org_id=$2 AND trace_id::text=ANY($3::text[])',
      [new Date(Date.now() - 24 * 60 * 60 * 1000), orgId, traceIds]);
    const page = await audit.listWorkspaceMcpAudit(orgId, teammate, { limit: 2, outcome: 'unknown' });
    expect(page.items).toHaveLength(2);
    expect(page.items.every(item => item.outcome === 'unknown')).toBe(true);
    expect(page.nextCursor).toBeTruthy();
    const remaining = await audit.listWorkspaceMcpAudit(orgId, teammate, { limit: 2, outcome: 'unknown', cursor: page.nextCursor! });
    expect(remaining.items).toHaveLength(1);
    expect(remaining.nextCursor).toBeNull();
    expect(new Set([...page.items, ...remaining.items].map(item => item.traceId))).toEqual(new Set(traceIds));

    const expired = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
    await database.pool.query('UPDATE mcp_audit_events SET created_at=$1 WHERE trace_id::text=$2 OR org_id=$3',
      [expired, traceIds[0], otherOrg]);
    expect(await audit.pruneWorkspaceMcpAudit(orgId)).toBe(1);
    expect(await audit.detailWorkspaceMcpAudit(orgId, teammate, traceIds[0])).toBeNull();
    expect((await database.pool.query('SELECT id FROM mcp_audit_events WHERE org_id=$1', [otherOrg])).rowCount).toBe(1);
    await expect(audit.listWorkspaceMcpAudit(orgId, undefined, { cursor: 'invalid' })).rejects.toMatchObject({ statusCode: 400 });
    expect(await audit.pruneExpiredWorkspaceMcpAudits()).toBe(1);
    expect((await database.pool.query('SELECT id FROM mcp_audit_events WHERE org_id=$1', [otherOrg])).rowCount).toBe(0);
  });

  it('groups stdio REST operations from the same actor without exposing other timelines', async () => {
    const toolAttemptId = randomUUID();
    const traceIds = Array.from({ length: 4 }, () => randomUUID());
    await Promise.all([
      { orgId, actorId }, { orgId, actorId }, { orgId, actorId: teammate }, { orgId: otherOrg, actorId },
    ].map((identity, index) => audit.writeWorkspaceMcpAudit({
      ...identity, source: 'stdio', operation: 'GET /api/v1/contacts', outcome: 'success',
      traceId: traceIds[index], details: { toolAttemptId },
    })));
    const rows = await audit.readWorkspaceMcpTrace(orgId, undefined, traceIds[0]);
    expect(rows.map(row => row.traceId).sort()).toEqual(traceIds.slice(0, 2).sort());
    expect(await audit.readWorkspaceMcpTrace(orgId, teammate, traceIds[0])).toEqual([]);
  });

  it('uses scoped audit indexes for a personal timeline and trace lookup', async () => {
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO mcp_audit_events(id,org_id,actor_id,source,outcome,trace_id,created_at,updated_at)
        SELECT gen_random_uuid(), CASE WHEN n % 4 = 0 THEN $1 ELSE $2 END,
          CASE WHEN n % 37 = 0 THEN $3 ELSE $4 END, 'stdio', 'success', gen_random_uuid(),
          now() - (n * interval '5 minutes'), now() FROM generate_series(1,12000) n`, [orgId, otherOrg, actorId, teammate]);
      await client.query('ANALYZE mcp_audit_events');
      const timeline = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) SELECT * FROM mcp_audit_events
        WHERE org_id=$1 AND actor_id=$2 AND created_at >= now() - interval '90 days'
        ORDER BY created_at DESC, id DESC LIMIT 31`, [orgId, actorId]);
      const trace = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) SELECT * FROM mcp_audit_events
        WHERE org_id=$1 AND trace_id=$2 LIMIT 1`, [orgId, randomUUID()]);
      const explain = (result: typeof timeline) => result.rows[0]['QUERY PLAN'][0];
      expect(JSON.stringify(explain(timeline).Plan)).toContain('mcp_audit_events_org_id_actor_id_created_at_id_idx');
      expect(JSON.stringify(explain(trace).Plan)).toContain('mcp_audit_events_org_id_trace_id_key');
      console.info('mcp_audit_fixture', { events: 12_000, timelineMs: explain(timeline)['Execution Time'], traceMs: explain(trace)['Execution Time'] });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('distinguishes REST dispatch, interruption, and item-level failure', async () => {
    const id = randomUUID();
    expect(audit.classifyWorkspaceMcpOutcome(200, { requestStatus: 'existing', operation: { operationId: id, status: 'completed' } }, true))
      .toMatchObject({ outcome: 'success', details: { operationId: id } });
    expect(audit.classifyWorkspaceMcpOutcome(202, {}, true)).toMatchObject({ outcome: 'accepted' });
    expect(audit.classifyWorkspaceMcpOutcome(503, {}, true)).toMatchObject({ outcome: 'unknown' });
    expect(audit.classifyWorkspaceMcpOutcome(200, { message: { metadata: { sendStatus: 'failed' } } }, true))
      .toMatchObject({ outcome: 'failed' });
    expect(audit.classifyWorkspaceMcpOutcome(200, { results: [
      { status: 'in_progress' }, { status: 'denied', id: '0901234567' },
    ] }, true)).toEqual({ outcome: 'partial', details: {
      httpStatus: 200, items: [{ outcome: 'accepted' }, { outcome: 'denied' }],
    } });
    const app = Fastify();
    audit.mountWorkspaceMcpAuditRetention(app);
    await app.ready();
    await app.close();
  });
});
