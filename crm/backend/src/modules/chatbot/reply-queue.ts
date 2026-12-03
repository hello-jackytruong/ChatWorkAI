import type { McpProvenance } from '../mcp-auth/workspace-policy.js';
import { Prisma } from '@prisma/client';
import { stale, type Db } from './store.js';
import { mediaBlocked, mediaCanDispatch, readMediaBlocks } from './media-dedup.js';
import type { ReplyMedia, ReplyPlan } from './reply-behavior.js';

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
  mediaAutoPurposes?: string[];
};

type OrderedPlan = Extract<ReplyPlan, { version: 3 }>;
type QueueAction = {
  position: number;
  action_type: 'text' | 'reaction' | 'image_album' | 'file';
  text: string;
  reaction_kind: string | null;
  target_message_id: string | null;
  media_payload: ReplyMedia[] | null;
};

function textAction(position: number, text: string): QueueAction {
  return { position, action_type: 'text', text, reaction_kind: null, target_message_id: null, media_payload: null };
}

function mediaAction(position: number, items: ReplyMedia[]): QueueAction {
  return { position, action_type: items[0].kind === 'image' ? 'image_album' : 'file', text: '',
    reaction_kind: null, target_message_id: null, media_payload: items };
}

function reactionAction(position: number, reaction: NonNullable<ReplyPlan['reaction']>): QueueAction {
  return { position, action_type: 'reaction', text: '', reaction_kind: reaction.kind,
    target_message_id: reaction.targetMessageId, media_payload: null };
}

function legacyActions(plan: Exclude<ReplyPlan, OrderedPlan>) {
  const actions = plan.messages.map((text, position) => textAction(position, text));
  const images = plan.media?.filter(item => item.kind === 'image') ?? [];
  if (images.length) actions.push(mediaAction(actions.length, images));
  for (const item of plan.media ?? []) {
    if (item.kind === 'file') actions.push(mediaAction(actions.length, [item]));
  }
  if (plan.reaction) actions.push(reactionAction(actions.length, plan.reaction));
  return actions;
}

async function reserveOrderedActions(db: Db, c: QueueContext, plan: OrderedPlan) {
  const approval = c.approvedBy ? 'approved' : 'automatic';
  const kind = c.kind ?? 'reply';
  const input = JSON.stringify(plan);
  const fingerprint = Prisma.sql`encode(sha256(convert_to(${input}::jsonb::text,'UTF8')),'hex')`;
  // A later retry cannot add omitted actions if the reservation that blocked them has since cleared.
  const [reservation] = await db.$queryRaw<{ positions: number[]; matches: boolean }[]>`SELECT
    detail->'positions' AS positions, detail->>'fingerprint'=${fingerprint} AS matches FROM chatbot_steps
    WHERE org_id=${c.org} AND run_id=${c.runId} AND kind='delivery' AND name='reply_reservation'
      AND detail->>'approval'=${approval} AND detail->>'kind'=${kind}
    ORDER BY id LIMIT 1`;
  if (reservation) {
    if (!reservation.matches) stale();
    return reservation.positions;
  }

  const blocks = plan.media.length ? await readMediaBlocks(db, c.org, c.conversationId, c.runId) : [];
  const blocked = new Map<string, 'media_not_allowed' | 'media_duplicate' | 'media_copy_unavailable' | 'media_group_incomplete'>();
  const mediaActions = plan.actions.filter(action => 'items' in action);
  for (const action of mediaActions) {
    if (kind === 'staff_reply' || !mediaCanDispatch(!!c.approvedBy, c.mediaAutoPurposes ?? [], action.items))
      blocked.set(action.ref, 'media_not_allowed');
    else if (action.items.some(item => mediaBlocked(item, blocks, c.triggerIds)))
      blocked.set(action.ref, 'media_duplicate');
  }
  if (blocked.size) {
    // Removing copy can invalidate a required set, which can also remove copy attached to its other actions.
    let count: number;
    do {
      count = blocked.size;
      const unavailableGroups = new Set(mediaActions.flatMap(action => blocked.has(action.ref)
        ? action.items.flatMap(item => item.requiredTogether && item.group ? [item.group] : [])
        : []));
      const described = plan.attachmentOnly ? null : new Set(plan.actions.flatMap(action =>
        action.type === 'text' && !action.relatedMedia?.some(ref => blocked.has(ref)) ? action.relatedMedia ?? [] : []));
      for (const action of mediaActions) {
        if (blocked.has(action.ref)) continue;
        if (action.items.some(item => item.requiredTogether && item.group && unavailableGroups.has(item.group)))
          blocked.set(action.ref, 'media_group_incomplete');
        else if (described && !described.has(action.ref))
          blocked.set(action.ref, 'media_copy_unavailable');
      }
    } while (count !== blocked.size);
  }
  const positions: number[] = [], removedText: string[] = [];
  for (const [position, action] of plan.actions.entries()) {
    if (blocked.has(action.ref)) continue;
    if (action.type === 'text' && action.relatedMedia?.some(ref => blocked.has(ref))) removedText.push(action.ref);
    else positions.push(position);
  }
  if (blocked.size && positions.every(position => plan.actions[position].type === 'reaction')) positions.length = 0;
  if (!positions.length && c.approvedBy) stale();
  const detail = JSON.stringify({ approval, kind, positions, removedText,
    blocked: Array.from(blocked, ([ref, reason]) => ({ ref, reason })),
    ...(blocked.size && { reason: [...new Set(blocked.values())].join(', ') }) });
  await db.$executeRaw`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
    SELECT org_id,id,'delivery','reply_reservation',${blocked.size ? 'filtered' : 'ok'},
      ${detail}::jsonb || jsonb_build_object('fingerprint',${fingerprint})
    FROM chatbot_runs WHERE org_id=${c.org} AND id=${c.runId}`;
  return positions;
}

/** The caller holds the thread lock. A retry can only recover the same immutable plan. */
export async function enqueueReplyPlan(db: Db, c: QueueContext, plan: ReplyPlan) {
  const kind = c.kind ?? 'reply';
  const provenance = c.mcpProvenance ? JSON.stringify(c.mcpProvenance) : null;
  const [existing] = await db.$queryRaw<
    { count: number }[]
  >`SELECT count(*)::int AS count FROM chatbot_deliveries
    WHERE org_id=${c.org} AND run_id=${c.runId} AND kind=${kind} AND recovery_of IS NULL`;
  let actions: QueueAction[];
  if (plan.version === 3) {
    const positions = await reserveOrderedActions(db, c, plan);
    actions = positions.map(position => {
      const action = plan.actions[position];
      if (action.type === 'text') return textAction(position, action.text);
      if (action.type === 'reaction') return reactionAction(position, action);
      return mediaAction(position, action.items);
    });
  } else {
    if (!existing.count && plan.media?.length) {
      const eligible = kind !== 'staff_reply' && mediaCanDispatch(!!c.approvedBy, c.mediaAutoPurposes ?? [], plan.media);
      const blocks = eligible ? await readMediaBlocks(db, c.org, c.conversationId, c.runId) : [];
      if (!eligible || plan.media.some(item => mediaBlocked(item, blocks, c.triggerIds))) {
        if (c.approvedBy) stale();
        return [];
      }
    }
    actions = legacyActions(plan);
  }
  if (actions.some(action => action.target_message_id && !c.triggerIds.includes(action.target_message_id))) stale();
  if (!actions.length && !existing.count) return [];
  const payload = JSON.stringify(actions);
  if (!existing.count) {
    await db.$executeRaw`INSERT INTO chatbot_deliveries(org_id,thread_id,chat_thread_id,bot_id,run_id,account_id,epoch,bot_revision,
        trigger_ids,kind,approved_by,approval_session_id,approval_token_version,mcp_provenance,position,action_type,text,reaction_kind,target_message_id,media_payload)
      SELECT ${c.org},${c.conversationId},${c.threadId},${c.botId},${c.runId},${c.accountId},${c.epoch},${c.botRevision},
        ${c.triggerIds}::text[],${kind},${c.approvedBy ?? null},${c.sessionId ?? null},${c.tokenVersion ?? null},${provenance}::jsonb,
        p.position,p.action_type,p.text,p.reaction_kind,p.target_message_id,p.media_payload
      FROM jsonb_to_recordset(${payload}::jsonb) p(position int,action_type text,text text,reaction_kind text,target_message_id text,media_payload jsonb)
      ON CONFLICT(org_id,run_id,kind,position) DO NOTHING`;
  } else if (existing.count !== actions.length) stale();
  const jobs = await db.$queryRaw<{ id: string }[]>`SELECT d.id FROM chatbot_deliveries d JOIN
    jsonb_to_recordset(${payload}::jsonb) p(position int,action_type text,text text,reaction_kind text,target_message_id text,media_payload jsonb)
    ON (d.position,d.action_type,d.text,d.reaction_kind,d.target_message_id,d.media_payload) IS NOT DISTINCT FROM
       (p.position,p.action_type,p.text,p.reaction_kind,p.target_message_id,p.media_payload)
    WHERE d.org_id=${c.org} AND d.run_id=${c.runId} AND d.kind=${kind} AND d.thread_id=${c.conversationId}
      AND d.chat_thread_id=${c.threadId} AND d.account_id=${c.accountId} AND d.bot_id=${c.botId}
      AND d.recovery_of IS NULL
      AND d.epoch=${c.epoch} AND d.bot_revision=${c.botRevision} AND d.trigger_ids=${c.triggerIds}::text[]
      AND d.approved_by IS NOT DISTINCT FROM ${c.approvedBy ?? null} AND d.approval_session_id IS NOT DISTINCT FROM ${c.sessionId ?? null}
      AND d.approval_token_version IS NOT DISTINCT FROM ${c.tokenVersion ?? null}::int AND d.mcp_provenance IS NOT DISTINCT FROM ${provenance}::jsonb
    ORDER BY d.position`;
  if (jobs.length !== actions.length) stale();
  return jobs;
}

export async function cancelTail(db: Db, org: string, runId: string, kind: string, position: number) {
  await db.$executeRaw`UPDATE chatbot_deliveries SET status='cancelled',reason='predecessor_failed',updated_at=now()
    WHERE org_id=${org} AND run_id=${runId} AND kind=${kind} AND position>${position} AND status='queued' AND recovery_of IS NULL`;
}
