import type { ReplyPlan } from '../reply-behavior.js';
import { BotError } from '../policy.js';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';
import type { PolicyContext } from '../policy.js';
import type { ProfileConfirmation } from '../profile-identifiers.js';
import type { Pin } from './inputs.js';
import type { Permission } from './tools.js';

export const runIdleMinutes = 4;
export type Kind = 'owner' | 'customer' | 'simulation' | 'replay' | 'draft_trial';
export type Decision = 'reply' | 'silent' | 'error' | 'needs_staff';
export interface RunInput {
  orgId: string;
  principalId: string;
  assistantId: string;
  revisionId?: string;
  botId?: string;
  botRevision?: number;
  botConfig?: import('../policy.js').BotConfig;
  documentIds?: string[] | null;
  accountId?: string;
  threadId?: string;
  triggerIds?: string[];
  kind: Kind;
  text?: string;
  permission?: Permission;
  judge?: { threshold?: number; provider?: string; model?: string };
  blockedReason?: string;
  batchId?: string;
  mode?: 'human' | 'draft' | 'auto';
  recheck?: () => Promise<boolean>;
  onCompose?: () => void;
  profileChannel?: { senderId: string; group: boolean; selectedGroup: boolean; confirmation?: ProfileConfirmation | null };
  sessionId?: string;
  workspaceMcp?: {
    tv: number;
    sid: string;
    open(runId: string, toolIds: string[], allowWrites: boolean): ReturnType<typeof import('../../mcp-auth/workspace-internal.js').openWorkspaceMcp>;
  };
  originId?: string;
  originalThreadId?: string;
  policyContext?: PolicyContext;
  pins?: Pin[];
  historical?: boolean;
  draftTrial?: import('./draft-trial-snapshot.js').DraftTrialSnapshot;
  assumeAllowed?: boolean;
  assumptions?: string[];
  channel?: { kind: 'zalo_oa' | 'zalo_personal'; accountId: string; threadId: string; remoteId: string };
}
export interface RunRow {
  id: string;
  orgId: string;
  principalId: string;
  assistantId: string;
  kind: Kind;
  revisionId: string | null;
  botId: string | null;
  accountId: string | null;
  threadId: string | null;
  sessionId: string | null;
  botRevision: number | null;
  mode: 'human' | 'draft' | 'auto';
  permission: Permission;
  originalThreadId: string | null;
  originId: string | null;
  triggerIds: string[];
  pins: Pin[];
  input: string | null;
  text: string | null;
  replyPlan?: ReplyPlan | null;
  decision: Decision | 'running';
  reason: string | null;
  createdAt: Date;
  finishedAt?: Date | null;
}
export interface SourceRef {
  documentId: string;
  versionId: string;
  chunkId: string;
}
export interface Step {
  kind: string;
  name: string;
  status: string;
  detail: Record<string, unknown>;
  createdAt: Date;
}
export const columns = Prisma.sql`r.id,r.org_id "orgId",r.kind,r.principal_id "principalId",r.assistant_id "assistantId",
 r.revision_id "revisionId",r.bot_id "botId",r.account_id "accountId",r.thread_id "threadId",r.session_id "sessionId",
 r.bot_revision "botRevision",r.mode,r.permission,r.origin_id "originId",r.original_thread_id "originalThreadId",r.trigger_ids "triggerIds",r.pins,
 r.input,r.text,r.reply_plan "replyPlan",r.decision,r.reason,r.created_at "createdAt",r.finished_at "finishedAt"`;

export function startRun(i: RunInput) {
  const id = randomUUID();
  return tenantTransaction(async (tx) => {
    if (i.sessionId) {
      const [session] = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM chatbot_sessions WHERE org_id=${i.orgId}
        AND id=${i.sessionId} AND principal_id=${i.principalId} AND assistant_id=${i.assistantId} FOR UPDATE`;
      if (!session) throw new BotError('Phiên không tồn tại.', 404);
      await tx.$executeRaw`UPDATE chatbot_runs SET decision='error',reason='interrupted',finished_at=now() WHERE org_id=${i.orgId}
        AND session_id=${i.sessionId} AND decision='running' AND created_at<now()-interval '5 minutes'`;
      const other = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM chatbot_runs WHERE org_id=${i.orgId} AND session_id=${i.sessionId} AND decision='running' LIMIT 1`;
      if (other.length) throw new BotError('Phiên đang xử lý một tin khác.', 409);
    }
    const n =
      await tx.$executeRaw`INSERT INTO chatbot_runs(id,org_id,kind,principal_id,assistant_id,revision_id,bot_id,bot_revision,
        account_id,thread_id,original_thread_id,session_id,origin_id,batch_id,mode,permission,trigger_ids,input)
      VALUES(${id},${i.orgId},${i.kind},${i.principalId},${i.assistantId},${i.revisionId ?? null},${i.botId ?? null},
        ${i.botRevision ?? null},${i.accountId ?? null},${i.threadId ?? null},${i.originalThreadId ?? null},${i.sessionId ?? null},${i.originId ?? null},
        ${i.batchId ?? null},${i.mode ?? 'draft'},${i.permission ?? 'read_docs'},${JSON.stringify(i.triggerIds ?? [])}::jsonb,${i.kind === 'customer' ? null : (i.text ?? null)})
      ON CONFLICT(org_id,batch_id) DO NOTHING`;
    if (n === 1) return { id };
    await tx.$queryRaw`SELECT id FROM chatbot_runs WHERE org_id=${i.orgId} AND batch_id=${i.batchId} FOR UPDATE`;
    await tx.$executeRaw`UPDATE chatbot_runs r SET decision='needs_staff',reason='recovery_interrupted',finished_at=now()
      WHERE r.org_id=${i.orgId} AND r.batch_id=${i.batchId} AND r.decision='running' AND GREATEST(r.created_at,
        coalesce((SELECT max(s.created_at) FROM chatbot_steps s WHERE s.org_id=r.org_id AND s.run_id=r.id),r.created_at))<now()-make_interval(mins=>${runIdleMinutes}::int)`;
    const [existing] = await tx.$queryRaw<
      RunRow[]
    >`SELECT ${columns} FROM chatbot_runs r WHERE org_id=${i.orgId} AND batch_id=${i.batchId}`;
    return { id: existing.id, existing };
  });
}
export function getRun(org: string, id: string) {
  return tenantTransaction(
    async (tx) =>
      (
        await tx.$queryRaw<RunRow[]>`SELECT ${columns} FROM chatbot_runs r WHERE org_id=${org} AND id=${id}`
      )[0],
  );
}
export function step(
  org: string,
  id: string,
  kind: string,
  name: string,
  status: string,
  detail: Record<string, unknown> = {},
) {
  return tenantTransaction(
    (tx) => tx.$executeRaw`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
    SELECT org_id,id,${kind},${name},${status},${JSON.stringify(detail)}::jsonb FROM chatbot_runs
    WHERE org_id=${org} AND id=${id} AND decision='running' FOR UPDATE`,
  );
}
export function steps(org: string, id: string) {
  return tenantTransaction(
    (tx) => tx.$queryRaw<Step[]>`SELECT kind,name,status,detail,created_at "createdAt" FROM chatbot_steps
    WHERE org_id=${org} AND run_id=${id} ORDER BY id ASC`,
  );
}
export function references(events: Step[]): SourceRef[] {
  const refs = new Map<string, SourceRef>();
  for (const s of events)
    for (const ref of (s.detail.sources ?? []) as SourceRef[])
      refs.set(ref.versionId + '/' + ref.chunkId, ref);
  return [...refs.values()];
}
export function pinRun(org: string, id: string, revisionId: string | null, pins: Pin[]) {
  return tenantTransaction(
    (
      tx,
    ) => tx.$executeRaw`UPDATE chatbot_runs SET revision_id=${revisionId},pins=${JSON.stringify(pins)}::jsonb
    WHERE org_id=${org} AND id=${id} AND decision='running'`,
  );
}
export function finishRun(org: string, id: string, decision: Decision, reason: string, text: string, replyPlan?: ReplyPlan) {
  return tenantTransaction(
    (
      tx,
    ) => tx.$executeRaw`UPDATE chatbot_runs SET decision=${decision},reason=${reason},text=${text},reply_plan=${replyPlan ? JSON.stringify(replyPlan) : null}::jsonb,finished_at=now()
    WHERE org_id=${org} AND id=${id} AND decision='running'`,
  );
}
