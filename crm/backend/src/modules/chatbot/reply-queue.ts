import type { McpProvenance } from '../mcp-auth/workspace-policy.js';
import { stale, type Db } from './store.js';
import type { ReplyPlan } from './reply-behavior.js';

type QueueContext = {
  org: string;
  conversationId: string;
  threadId: string;
  botId: string;
  runId: string;
  accountId: string;
  epoch: number;
  botRevision: number;
  triggerIds: string[];
  approvedBy?: string | null;
  sessionId?: string | null;
  tokenVersion?: number | null;
  mcpProvenance?: McpProvenance | null;
  kind?: 'reply' | 'staff_reply';
};

/** The caller holds the thread lock. A retry can only recover the same immutable plan. */
export async function enqueueReplyPlan(db: Db, c: QueueContext, plan: ReplyPlan) {
  const actions = plan.messages.map((text, position) => ({
    position,
    action_type: 'text',
    text,
    reaction_kind: null as string | null,
    target_message_id: null as string | null,
  }));
  if (plan.reaction) {
    if (!c.triggerIds.includes(plan.reaction.targetMessageId)) stale();
    actions.push({
      position: actions.length,
      action_type: 'reaction',
      text: '',
      reaction_kind: plan.reaction.kind,
      target_message_id: plan.reaction.targetMessageId,
    });
  }
  const payload = JSON.stringify(actions);
  const kind = c.kind ?? 'reply';
  const provenance = c.mcpProvenance ? JSON.stringify(c.mcpProvenance) : null;
  const [existing] = await db.$queryRaw<
    { count: number }[]
  >`SELECT count(*)::int AS count FROM chatbot_deliveries
    WHERE org_id=${c.org} AND run_id=${c.runId} AND kind=${kind}`;
  if (!existing.count) {
    await db.$executeRaw`INSERT INTO chatbot_deliveries(org_id,thread_id,chat_thread_id,bot_id,run_id,account_id,epoch,bot_revision,
        trigger_ids,kind,approved_by,approval_session_id,approval_token_version,mcp_provenance,position,action_type,text,reaction_kind,target_message_id)
      SELECT ${c.org},${c.conversationId},${c.threadId},${c.botId},${c.runId},${c.accountId},${c.epoch},${c.botRevision},
        ${c.triggerIds}::text[],${kind},${c.approvedBy ?? null},${c.sessionId ?? null},${c.tokenVersion ?? null},${provenance}::jsonb,
        p.position,p.action_type,p.text,p.reaction_kind,p.target_message_id
      FROM jsonb_to_recordset(${payload}::jsonb) p(position int,action_type text,text text,reaction_kind text,target_message_id text)
      ON CONFLICT(org_id,run_id,kind,position) DO NOTHING`;
  } else if (existing.count !== actions.length) stale();
  const jobs = await db.$queryRaw<{ id: string }[]>`SELECT d.id FROM chatbot_deliveries d JOIN
    jsonb_to_recordset(${payload}::jsonb) p(position int,action_type text,text text,reaction_kind text,target_message_id text)
    ON (d.position,d.action_type,d.text,d.reaction_kind,d.target_message_id) IS NOT DISTINCT FROM
       (p.position,p.action_type,p.text,p.reaction_kind,p.target_message_id)
    WHERE d.org_id=${c.org} AND d.run_id=${c.runId} AND d.kind=${kind} AND d.thread_id=${c.conversationId}
      AND d.chat_thread_id=${c.threadId} AND d.account_id=${c.accountId} AND d.bot_id=${c.botId}
      AND d.epoch=${c.epoch} AND d.bot_revision=${c.botRevision} AND d.trigger_ids=${c.triggerIds}::text[]
      AND d.approved_by IS NOT DISTINCT FROM ${c.approvedBy ?? null} AND d.approval_session_id IS NOT DISTINCT FROM ${c.sessionId ?? null}
      AND d.approval_token_version IS NOT DISTINCT FROM ${c.tokenVersion ?? null}::int AND d.mcp_provenance IS NOT DISTINCT FROM ${provenance}::jsonb
    ORDER BY d.position`;
  if (jobs.length !== actions.length) stale();
  return jobs;
}

export async function cancelTail(db: Db, org: string, runId: string, kind: string, position: number) {
  await db.$executeRaw`UPDATE chatbot_deliveries SET status='cancelled',reason='predecessor_failed',updated_at=now()
    WHERE org_id=${org} AND run_id=${runId} AND kind=${kind} AND position>${position} AND status='queued'`;
}
