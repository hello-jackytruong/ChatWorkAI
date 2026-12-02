import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { isEnabledByDefault } from '../../../config/features.js';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';
import { runSystemQuery, withTenant } from '../../../shared/tenant/tenant-context.js';
import { logger } from '../../../shared/utils/logger.js';
import { IDLE_TIMEOUT_MS } from '../../privacy/session-service.js';
import { authorizeMcpDispatch, type McpProvenance } from '../../mcp-auth/workspace-policy.js';
import { recordMcpJobOutcome } from '../../mcp-auth/workspace-job-audit.js';
import { actorViewer, type Viewer } from '../catalog/scope.js';
import { CatalogError, check, field, found, rows, sql, type Tx } from '../catalog/db.js';
import { runtimeOn } from '../store.js';
import { authorizedRun } from './history.js';
import { authorizeDraftTrial, captureDraftTrial, executeDraftTrial } from './draft-trial.js';
import type { DraftTrialSnapshot } from './draft-trial-snapshot.js';
import { recordCaseResult, regressionCase, replay, replayWritable } from './replay.js';

type Operation = {
  id: string; orgId: string; principalId: string; originId: string; caseId: string | null;
  privacySessionId: string | null; requestHash: string;
  kind: 'replay' | 'case' | 'draft'; revision: 'current' | 'original' | 'draft';
  draftSnapshot: DraftTrialSnapshot | null; mcpProvenance: McpProvenance | null;
  status: 'accepted' | 'running' | 'completed' | 'failed'; claim: string | null;
  runId: string | null; result: unknown; errorCode: string | null;
  createdAt: Date; finishedAt: Date | null;
};

const columns = sql`job.id,job.org_id "orgId",job.principal_id "principalId",job.origin_id "originId",job.case_id "caseId",
  job.privacy_session_id "privacySessionId",job.request_hash "requestHash",job.kind,job.revision,job.status,job.claim,
  to_jsonb(job)->'draft_snapshot' "draftSnapshot",to_jsonb(job)->'mcp_provenance' "mcpProvenance",
  job.run_id "runId",job.result,job.error_code "errorCode",job.created_at "createdAt",job.finished_at "finishedAt"`;
const enabled = () => runtimeOn() && isEnabledByDefault(process.env.MCP_CHATBOT_REPLAY_ENABLED);
const draftEnabled = () => runtimeOn() && isEnabledByDefault(process.env.MCP_CHATBOT_DRAFT_ENABLED) &&
  isEnabledByDefault(process.env.MCP_CHATBOT_ADMIN_ENABLED);
const queueLock = (orgId: string) => 'chatbot-replay-queue/' + orgId;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function envelope(operation: Operation) {
  const { id: operationId, originId, caseId, revision, status, runId, result, errorCode, createdAt, finishedAt } = operation;
  return { operationId, originId, caseId, revision, status, runId, result, errorCode, createdAt, finishedAt };
}

let schemaReady = false;
async function hasReplaySchema() {
  if (!schemaReady) {
    const [table] = await rows<{ ready: boolean }>(
      sql`SELECT to_regclass('chatbot_replay_operations') IS NOT NULL ready`,
    );
    schemaReady = table.ready;
  }
  return schemaReady;
}

async function sessionIdForRequest(request: FastifyRequest, v: Viewer) {
  if (!v.unlocked) return null;
  const token = request.headers.cookie?.split(';').map(cookie => cookie.trim())
    .find(cookie => cookie.startsWith('priv_session='))?.slice('priv_session='.length);
  if (!token) return null;
  const [session] = await rows<{ id: string }>(sql`
    SELECT id FROM user_privacy_sessions WHERE user_id=${v.userId} AND session_token=${token}
      AND revoked_at IS NULL AND expires_at>now()
      AND last_activity_at>=now()-make_interval(secs=>${IDLE_TIMEOUT_MS / 1000}::int)`);
  return session?.id ?? null;
}

export async function enqueueReplayOperation(request: FastifyRequest, v: Viewer,
  originId: string, caseId: string | null, input: Record<string, unknown>) {
  const revision = input.revision ?? (caseId ? 'current' : 'original');
  check(revision === 'current' || revision === 'original', 'Phiên bản không hợp lệ.');
  check(!caseId || revision === 'current', 'Ca hồi quy dùng bản đang xuất bản.');
  const origin = await authorizedRun(v, originId);
  await replayWritable(v, origin);
  check(origin.decision !== 'running', 'Lượt này đang chạy.', 409);
  if (caseId) await regressionCase(v, origin.id, caseId);
  return enqueue(request, v, origin.id, caseId, revision, input, {});
}

export async function enqueueDraftTrial(request: FastifyRequest, v: Viewer, botId: string, input: Record<string, unknown>) {
  const [schema] = await rows<{ ready: boolean }>(sql`SELECT EXISTS(
    SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('chatbot_replay_operations')
      AND attname='draft_snapshot' AND NOT attisdropped) ready`);
  check(schema.ready, 'Lược đồ thử bản nháp chưa sẵn sàng.', 503);
  const origin = await authorizedRun(v, field(input.originRunId, 160, true));
  await authorizeDraftTrial(v, origin, botId);
  return enqueue(request, v, origin.id, null, 'draft', input, {
    capture: tx => captureDraftTrial(v, origin, botId, input.expectedRevision, tx),
    coordinates: [botId, input.expectedRevision],
  });
}

async function enqueue(request: FastifyRequest, v: Viewer, originId: string, caseId: string | null,
  revision: Operation['revision'], input: Record<string, unknown>, draft: {
    capture?: (tx: Tx) => Promise<DraftTrialSnapshot>; coordinates?: unknown[];
  }) {
  check(await hasReplaySchema(), 'Lược đồ chạy lại chưa sẵn sàng.', 503);
  const key = field(input.idempotencyKey, 128, true);
  check(/^[\w.:-]+$/.test(key), 'Mã chống trùng không hợp lệ.');
  const kind = draft.capture ? 'draft' : caseId ? 'case' : 'replay';
  const requestHash = digest(JSON.stringify([originId, caseId, revision, ...(draft.coordinates ?? [])]));
  const idempotencyKey = digest(key);
  const privacySessionId = await sessionIdForRequest(request, v);
  const provenance = request.mcpProvenance ? JSON.stringify(request.mcpProvenance) : null;
  const operation = await tenantTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${queueLock(v.orgId)},0))`;
    const [previous] = await rows<Operation>(sql`
      SELECT ${columns} FROM chatbot_replay_operations job WHERE job.org_id=${v.orgId}
        AND job.principal_id=${v.userId} AND job.kind=${kind} AND job.idempotency_key=${idempotencyKey}`, tx);
    if (previous) {
      check(previous.requestHash === requestHash, 'Mã chống trùng đã gắn với yêu cầu khác.', 409);
      if (request.mcpProvenance?.source === 'pat')
        check(previous.mcpProvenance?.connectionId === request.mcpProvenance.connectionId &&
          previous.mcpProvenance?.generation === request.mcpProvenance.generation,
          'Mã chống trùng đã gắn với yêu cầu khác.', 409);
      return previous;
    }
    check(kind === 'draft' ? draftEnabled() : enabled(), 'Chạy lại đang tắt.', 503);
    const [backlog] = await rows<{ actor: number; organization: number }>(sql`
      SELECT count(*) FILTER (WHERE principal_id=${v.userId})::int actor, count(*)::int organization
        FROM chatbot_replay_operations WHERE org_id=${v.orgId} AND status IN ('accepted','running')`, tx);
    check(backlog.actor < 10 && backlog.organization < 40, 'Đã có quá nhiều lượt đang chờ.', 429);
    const snapshot = await draft.capture?.(tx);
    const [created] = await rows<Operation>(snapshot ? sql`
      INSERT INTO chatbot_replay_operations AS job(id,org_id,principal_id,origin_id,privacy_session_id,kind,
        idempotency_key,request_hash,revision,draft_snapshot,mcp_provenance)
      VALUES(${randomUUID()},${v.orgId},${v.userId},${originId},${privacySessionId},'draft',
        ${idempotencyKey},${requestHash},'draft',${JSON.stringify(snapshot)}::jsonb,${provenance}::jsonb) RETURNING ${columns}` : sql`
      INSERT INTO chatbot_replay_operations AS job(id,org_id,principal_id,origin_id,case_id,privacy_session_id,kind,
        idempotency_key,request_hash,revision,mcp_provenance)
      VALUES(${randomUUID()},${v.orgId},${v.userId},${originId},${caseId},${privacySessionId},${kind},
        ${idempotencyKey},${requestHash},${revision},${provenance}::jsonb) RETURNING ${columns}`, tx);
    return created;
  });
  if (operation.runId) await authorizedRun(v, operation.runId, operation.kind === 'draft');
  return envelope(operation);
}

export async function readReplayOperation(v: Viewer, operationId: string, draft = false) {
  check(await hasReplaySchema(), 'Lược đồ chạy lại chưa sẵn sàng.', 503);
  const [operation] = await rows<Operation>(sql`SELECT ${columns} FROM chatbot_replay_operations job
    WHERE job.org_id=${v.orgId} AND job.principal_id=${v.userId} AND job.id=${operationId}`);
  found(operation);
  check((operation.kind === 'draft') === draft, 'Không tìm thấy lượt chạy.', 404);
  const origin = await authorizedRun(v, operation.originId);
  if (operation.draftSnapshot) await authorizeDraftTrial(v, origin, operation.draftSnapshot.botId);
  if (operation.runId) await authorizedRun(v, operation.runId, operation.kind === 'draft');
  return envelope(operation);
}

function claim(orgId: string) {
  return tenantTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${queueLock(orgId)},0))`;
    const [job] = await rows<Operation>(sql`
      WITH eligible AS (
        SELECT id FROM chatbot_replay_operations WHERE org_id=${orgId}
          AND (status='accepted' OR (status='running' AND lease_until<=now()))
          AND NOT EXISTS(SELECT 1 FROM chatbot_replay_operations running
            WHERE running.org_id=${orgId} AND running.status='running' AND running.lease_until>now())
        ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE chatbot_replay_operations job SET status='running',claim=${randomUUID()},lease_until=now()+interval '8 minutes'
        FROM eligible WHERE job.id=eligible.id RETURNING ${columns}`, tx);
    if (job?.mcpProvenance) {
      const denied = await authorizeMcpDispatch(job.mcpProvenance);
      if (denied) {
        await tx.$executeRaw`UPDATE chatbot_replay_operations SET status='failed',error_code=${denied},
          finished_at=now(),claim=NULL,lease_until=NULL WHERE org_id=${orgId} AND id=${job.id} AND claim=${job.claim}`;
        return { job, denial: denied };
      }
    }
    return job ? { job, denial: null } : null;
  });
}

async function recoverExisting(job: Operation, batchId: string) {
  return tenantTransaction(async tx => {
    const [existing] = await rows<{ id: string; decision: string }>(sql`
      SELECT id,decision FROM chatbot_runs WHERE org_id=${job.orgId} AND batch_id=${batchId} FOR UPDATE`, tx);
    if (!existing) return null;
    // A provider request may already have left the worker. Fence the interrupted run and never call it again.
    if (existing.decision === 'running') await tx.$executeRaw`
      UPDATE chatbot_runs SET decision='error',reason='recovery_interrupted',finished_at=now()
        WHERE org_id=${job.orgId} AND id=${existing.id} AND decision='running'`;
    return existing.id;
  });
}

function errorCode(error: unknown) {
  if (error instanceof CatalogError) {
    if (error.statusCode === 404 || error.statusCode === 403) return 'scope_revoked';
    if (error.statusCode === 409 || error.statusCode === 422) return 'replay_snapshot_unavailable';
  }
  return 'replay_failed';
}

export function processReplayOperation(orgId: string) {
  return withTenant(orgId, async () => {
    if (!await hasReplaySchema()) return false;
    const claimed = await claim(orgId);
    if (!claimed) return false;
    const { job, denial } = claimed;
    if (denial) {
      await recordMcpJobOutcome(job.mcpProvenance, job.id, 'chatbot_replay_job', 'denied', denial);
      return true;
    }
    const resolveViewer = async () => {
      let patNickScope: readonly string[] | undefined;
      if (job.mcpProvenance?.source === 'pat') {
        const denied = await authorizeMcpDispatch(job.mcpProvenance, true, ids => { patNickScope = ids; });
        check(!denied && patNickScope?.length, 'Không có quyền truy cập.', 403);
      }
      const [session] = job.privacySessionId ? await rows<{ id: string }>(sql`
        SELECT id FROM user_privacy_sessions WHERE id=${job.privacySessionId} AND user_id=${job.principalId}
          AND revoked_at IS NULL AND expires_at>now()
          AND last_activity_at>=now()-make_interval(secs=>${IDLE_TIMEOUT_MS / 1000}::int)`) : [];
      const actor = job.revision === 'draft'
        ? await actorViewer(orgId, job.principalId, !!session, ['chatbot_history', 'access'], ['ai', 'access'], ['chatbot', 'edit'])
        : await actorViewer(orgId, job.principalId, !!session, ['chatbot_history', 'access'], ['ai', 'access']);
      return { ...actor, patNickScope };
    };
    let runId: string | null = null;
    let result: unknown = null;
    let failure: string | null = null;
    try {
      const batchId = 'async-replay/' + job.id;
      runId = await recoverExisting(job, batchId);
      const v = await resolveViewer();
      const original = await authorizedRun(v, job.originId);
      const draft = job.draftSnapshot;
      if (draft) await authorizeDraftTrial(v, original, draft.botId);
      else await replayWritable(v, original);
      const saved = job.caseId ? await regressionCase(v, original.id, job.caseId) : null;
      if (!runId) {
        if (!(draft ? (job.mcpProvenance?.source === 'pat' ? draftEnabled() : runtimeOn()) : enabled())) failure = 'replay_disabled';
        else {
          const run = draft ? await executeDraftTrial(resolveViewer, original, draft, batchId)
            : await replay(resolveViewer, original, { revision: job.revision }, batchId);
          runId = run.id;
          if (run.pending) failure = 'recovery_interrupted';
        }
      }
      if (runId && !failure) {
        const fresh = await resolveViewer();
        await authorizedRun(fresh, original.id);
        if (draft) await authorizeDraftTrial(fresh, original, draft.botId);
        const recorded = await authorizedRun(fresh, runId, !!draft);
        if (recorded.reason === 'recovery_interrupted' || recorded.reason === 'scope_revoked') failure = recorded.reason;
        else result = saved ? await recordCaseResult(fresh, original, saved, runId) : {
          decision: recorded.decision, reason: recorded.reason, revisionId: recorded.revisionId,
          ...(draft ? { draftRevision: draft.draftRevision } : {}),
        };
      }
    } catch (error) {
      failure = errorCode(error);
    }
    if (failure && job.caseId) result = { status: 'unverified', reason: failure };
    const finalized = await rows(sql`UPDATE chatbot_replay_operations SET status=${failure ? 'failed' : 'completed'},
      run_id=${runId},result=${result === null ? null : JSON.stringify(result)}::jsonb,error_code=${failure},
      finished_at=now(),claim=NULL,lease_until=NULL
      WHERE org_id=${orgId} AND id=${job.id} AND claim=${job.claim} RETURNING id`);
    if (finalized.length) await recordMcpJobOutcome(job.mcpProvenance, job.id, 'chatbot_replay_job',
      failure ? 'failed' : 'success');
    return true;
  });
}

let timer: ReturnType<typeof setInterval> | undefined;
let scanning: Promise<void> | undefined;
const processing = new Map<string, Promise<void>>();
const logFailure = (error: unknown) => logger.error('[chatbot] replay worker failed', {
  reason: error instanceof Error ? error.name : 'unknown',
});

export function startReplayWorker() {
  if (timer) return;
  const scan = async () => {
    const slots = 4 - processing.size;
    if (slots <= 0) return;
    const organizations = await runSystemQuery(async () => {
      if (!await hasReplaySchema()) return [];
      return rows<{ orgId: string }>(sql`SELECT job.org_id "orgId" FROM chatbot_replay_operations job
        WHERE (status='accepted' OR (status='running' AND lease_until<=now()))
          AND NOT(job.org_id=ANY(${[...processing.keys()]}::text[]))
          AND NOT EXISTS(SELECT 1 FROM chatbot_replay_operations busy
            WHERE busy.org_id=job.org_id AND busy.status='running' AND busy.lease_until>now())
        GROUP BY job.org_id ORDER BY min(job.created_at),job.org_id LIMIT ${slots}`);
    });
    if (!timer) return;
    for (const { orgId } of organizations) {
      processing.set(orgId, processReplayOperation(orgId).then(() => {}).catch(logFailure)
        .finally(() => { processing.delete(orgId); }));
    }
  };
  timer = setInterval(() => {
    scanning ??= scan().catch(logFailure).finally(() => { scanning = undefined; });
  }, 1000);
  timer.unref();
}

export async function stopReplayWorker() {
  clearInterval(timer);
  timer = undefined;
  await scanning;
  await Promise.all(processing.values());
}
