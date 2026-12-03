import { cancelTail } from './reply-queue.js';
import { Prisma } from '@prisma/client';
import { emitNickEvent } from '../../shared/realtime/emit-scoped.js';
import {
  resolveReactionTarget,
  sendReaction,
  projectReaction,
  type ReactionTarget,
} from './delivery-reaction.js';
import { settleSelfEchoes } from './self-echo.js';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../shared/database/prisma-client.js';
import { emitChatMessage } from '../../shared/realtime/emit-chat.js';
import { getIo } from '../../shared/event-buffer.js';
import { zaloPool } from '../zalo/zalo-pool.js';
import { authorizeMcpDispatch, type McpProvenance } from '../mcp-auth/workspace-policy.js';
import { recordMcpJobOutcome } from '../mcp-auth/workspace-job-audit.js';
import { zaloRateLimiter } from '../zalo/zalo-rate-limiter.js';
import { staffReplyAvailable } from './assistance.js';
import { runEvidenceAvailable } from './engine/history.js';
import { evaluatePolicy } from './policy.js';
import { scopedSql, loadBot, readThread, sendsOn, transaction, type Db } from './store.js';
import { contextFor, labelNames, approverCanDispatch, workerCanAct } from './channel-context.js';

export type Delivery = {
  id: string;
  org_id: string;
  thread_id: string;
  chat_thread_id: string;
  bot_id: string;
  run_id: string;
  account_id: string;
  epoch: number;
  bot_revision: number;
  text: string;
  trigger_ids: string[];
  approved_by: string | null;
  approval_session_id: string | null;
  approval_token_version: number | null;
  mcp_provenance?: McpProvenance | null;
  status: string;
  attempt_id: string | null;
  kind: string;
  position: number;
  action_type: 'text' | 'reaction';
  reaction_kind: 'heart' | 'like' | null;
  target_message_id: string | null;
};
export type Transport = {
  receiptTimeoutMs?: number;
  session: (account: string) => object | null;
  allowed: (account: string, type: 'message' | 'reaction') => Promise<boolean>;
  sent: (account: string, type: 'message' | 'reaction') => void | Promise<void>;
  react?: (session: object, target: ReactionTarget, external: string, group: boolean) => Promise<boolean>;
  send: (session: object, text: string, external: string, group: boolean) => Promise<string | null>;
};
const transport: Transport = {
  session: (account) => zaloPool.getApi(account),
  allowed: async (account, type) => (await zaloRateLimiter.checkLimits(account, type)).allowed,
  react: sendReaction,
  sent: (account, type) => zaloRateLimiter.recordSend(account, type),
  send: async (session, text, external, group) => {
    const api = session as {
      sendMessage: (
        data: { msg: string },
        id: string,
        type: number,
      ) => Promise<{ message?: { msgId?: number | string } }>;
    };
    const result = await api.sendMessage({ msg: text }, external, group ? 1 : 0);
    return result?.message?.msgId ? String(result.message.msgId) : null;
  },
};
const readyPosition = Prisma.sql`(d.position=0 OR d.position=(
  SELECT count(*) FROM chatbot_deliveries predecessor WHERE predecessor.org_id=d.org_id AND predecessor.run_id=d.run_id
    AND predecessor.kind=d.kind AND predecessor.position<d.position AND predecessor.status='accepted'))
  AND NOT EXISTS(SELECT 1 FROM chatbot_deliveries busy WHERE busy.org_id=d.org_id AND busy.chat_thread_id=d.chat_thread_id
    AND busy.status IN ('dispatching','unknown'))`;

async function inspectDelivery(db: Db, d: Delivery, goodSources: boolean, lock: boolean) {
  const org = d.org_id,
    account = d.account_id;
  const thread = await readThread(db, org, d.thread_id, lock);
  const bot = await loadBot(db, org, d.bot_id, lock);
  const ctx = await contextFor(db, org, account, d.thread_id);
  const denied = { allowed: false as const, reason: 'resource_denied' as const };
  if (
    !goodSources ||
    !thread ||
    thread.id !== d.chat_thread_id ||
    thread.botId !== d.bot_id ||
    thread.epoch !== d.epoch ||
    !bot?.enabled ||
    !bot.assistantRevisionId ||
    bot.revision !== d.bot_revision ||
    !ctx ||
    ctx.archived ||
    ctx.deleted ||
    ctx.privacy !== 'sub'
  )
    return denied;

  const mode = thread.override ?? bot.mode;
  const inputs = await db.$queryRaw<
    { metadata: { mentionIds: string[]; quoteOwner: string | null } }[]
  >`SELECT i.metadata
    FROM chatbot_ingress i JOIN messages m ON m.id=i.message_id WHERE i.org_id=${org} AND i.thread_id=${thread.id}
      AND i.message_id=ANY(${d.trigger_ids}::text[]) AND NOT m.is_deleted AND m.conversation_id=${d.thread_id}`;
  if (!inputs.length || inputs.length !== d.trigger_ids.length || (mode !== 'auto' && !d.approved_by))
    return denied;
  const mentioned =
    !!ctx.uid &&
    inputs.some((i) => i.metadata.mentionIds?.includes(ctx.uid!) || i.metadata.quoteOwner === ctx.uid);
  const hold =
    !!thread.holdUntil &&
    thread.holdUntil > new Date() &&
    !(ctx.group && mentioned && bot.config.holdMinutes != null && thread.holdKind === 'manual');
  const labels = bot.config.skipLabels.length ? await labelNames(db, org, account, ctx.external) : [];
  const verdict = evaluatePolicy(bot.config, {
    accountId: account,
    chatId: ctx.external,
    group: ctx.group,
    mentioned,
    labels,
    now: new Date(),
    timezone: ctx.timezone,
    enabled: bot.enabled,
    mode,
    hold,
  });
  if (
    verdict.decision === 'silent' ||
    !(await workerCanAct(db, org, bot.principalId, account, mode)) ||
    (d.approved_by && !(await approverCanDispatch(db, org, d.approved_by, account, d)))
  )
    return denied;
  const denial = d.mcp_provenance && (await authorizeMcpDispatch(d.mcp_provenance));
  if (denial) return { allowed: false as const, reason: denial };
  const reaction =
    d.action_type === 'reaction' && bot.config.replyBehavior?.reactionsEnabled
      ? await resolveReactionTarget(db, d)
      : undefined;
  if (d.action_type === 'reaction' && !reaction)
    return { allowed: false as const, reason: 'reaction_target_unavailable' as const };
  return { allowed: true as const, ctx, bot, reaction };
}

export async function dispatchNext(
  org: string,
  account: string,
  adapter = transport,
  evidence = runEvidenceAvailable,
) {
  const session = adapter.session(account);
  if (!sendsOn() || !session) return false;
  // A crash after claim is ambiguous even if no callback returned.
  await scopedSql.$executeRaw`UPDATE chatbot_deliveries SET status='unknown',reason='lost_dispatcher',updated_at=now()
    WHERE org_id=${org} AND account_id=${account} AND status='dispatching' AND updated_at<now()-interval '3 minutes'`;
  const nextCandidate = async (only?: Delivery['action_type']) => {
    const [row] = await scopedSql.$queryRaw<
      Delivery[]
    >`SELECT d.* FROM chatbot_deliveries d WHERE d.org_id=${org}
      AND d.account_id=${account} AND d.status='queued' AND ${readyPosition}
      ${only ? Prisma.sql`AND d.action_type=${only}` : Prisma.empty}
      ORDER BY d.created_at,d.id LIMIT 1`;
    return row;
  };
  const categoryOf = (d: Delivery) => (d.action_type === 'reaction' ? 'reaction' : 'message');
  let next = await nextCandidate();
  if (!next) return false;
  if (!(await adapter.allowed(account, categoryOf(next)))) {
    next = await nextCandidate(next.action_type === 'reaction' ? 'text' : 'reaction');
    if (!next || !(await adapter.allowed(account, categoryOf(next)))) return false;
  }
  const candidate = next;
  const category = categoryOf(candidate);
  const sourcesAvailable = async () =>
    candidate.kind === 'staff_reply'
      ? await staffReplyAvailable(
          org,
          candidate.run_id,
          candidate.text,
          !!candidate.approved_by,
          candidate.id,
        )
      : (await evidence(org, candidate.run_id)) ||
        (!!candidate.approved_by &&
          (await staffReplyAvailable(org, candidate.run_id, candidate.text, true, candidate.id)));
  const goodSources = await sourcesAvailable();
  const job = await transaction(org, async (tx) => {
    await readThread(tx, org, candidate.thread_id, true);
    const [d] = await tx.$queryRaw<
      Delivery[]
    >`SELECT d.* FROM chatbot_deliveries d WHERE d.id=${candidate.id} AND d.org_id=${org} AND d.status='queued' AND ${readyPosition} FOR UPDATE OF d`;
    if (!d) return;
    const check = await inspectDelivery(tx, d, goodSources, true);
    if (!check.allowed) {
      const reason = check.reason === 'reaction_target_unavailable' ? check.reason : 'eligibility_changed';
      await tx.$executeRaw`UPDATE chatbot_deliveries SET status='cancelled',reason=${reason},updated_at=now() WHERE id=${d.id} AND org_id=${org}`;
      await cancelTail(tx, org, d.run_id, d.kind, d.position);
      return {
        cancelled: true as const,
        d,
        reason: check.reason === 'reaction_target_unavailable' ? ('resource_denied' as const) : check.reason,
      };
    }
    const { reaction, ctx, bot } = check;
    if (adapter.session(account) !== session || !sendsOn()) return;
    const attempt = randomUUID();
    await tx.$executeRaw`UPDATE chatbot_deliveries SET status='dispatching',attempt_id=${attempt},attempt_started_at=now(),reaction_actor_uid=${reaction?.reactorUid ?? null},updated_at=now() WHERE org_id=${org} AND id=${d.id}`;
    return {
      cancelled: false as const,
      d,
      attempt,
      ctx,
      reaction,
      name: bot.name,
      assistantRevisionId: bot.assistantRevisionId,
    };
  });
  if (!job) return false;
  if (job.cancelled) {
    await recordMcpJobOutcome(job.d.mcp_provenance, job.d.id, 'chatbot_delivery_job', 'denied', job.reason);
    return false;
  }
  const { d, attempt, ctx } = job;
  const { reaction } = job;
  let remote: string | null = null;
  const requeue = (reason: string) => scopedSql.$executeRaw`UPDATE chatbot_deliveries
    SET status='queued',reason=${reason},updated_at=now() WHERE org_id=${org} AND id=${d.id}
    AND attempt_id=${attempt} AND status='dispatching'`;
  let quotaAvailable: boolean, stillEligible: boolean;
  try {
    quotaAvailable = await adapter.allowed(account, category);
    const goodSourcesNow = await sourcesAvailable();
    stillEligible = await transaction(org, async (tx) => {
      const [active] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM chatbot_deliveries
      WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt} AND status='dispatching'`;
      if (!active) return false;
      const check = await inspectDelivery(tx, d, goodSourcesNow, false);
      return (
        check.allowed &&
        check.bot.assistantRevisionId === job.assistantRevisionId &&
        check.reaction?.reactorUid === reaction?.reactorUid &&
        check.reaction?.msgId === reaction?.msgId &&
        check.reaction?.cliMsgId === reaction?.cliMsgId
      );
    });
  } catch (error) {
    // No call has entered the SDK. An unavailable preflight dependency is safe to retry.
    await requeue('preflight_unavailable');
    throw error;
  }
  if (!stillEligible) {
    const cancelled = await transaction(org, async (tx) => {
      await readThread(tx, org, d.thread_id, true);
      const count =
        await tx.$executeRaw`UPDATE chatbot_deliveries SET status='cancelled',reason='eligibility_changed',updated_at=now()
        WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt} AND status='dispatching'`;
      if (count) await cancelTail(tx, org, d.run_id, d.kind, d.position);
      return count;
    });
    if (cancelled)
      await recordMcpJobOutcome(d.mcp_provenance, d.id, 'chatbot_delivery_job', 'denied', 'resource_denied');
    return false;
  }
  if (!quotaAvailable || adapter.session(account) !== session || !sendsOn()) {
    await requeue(quotaAvailable ? 'session_changed' : 'quota_deferred');
    return false;
  }
  let confirmed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = reaction
      ? (adapter.react ?? sendReaction)(session, reaction, ctx.external, ctx.group)
      : adapter.send(session, d.text, ctx.external, ctx.group);
    // The SDK cannot cancel an in-flight send; only its receipt window ends.
    const receipt = await Promise.race([
      response,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), adapter.receiptTimeoutMs ?? 180_000);
        timer.unref();
      }),
    ]);
    remote = typeof receipt === 'string' ? receipt : null;
    confirmed = reaction ? receipt === true : !!remote;
  } catch {
    /* The provider may have accepted the call. */
  } finally {
    clearTimeout(timer);
  }
  async function unknown(reason: string) {
    const changed =
      await scopedSql.$executeRaw`UPDATE chatbot_deliveries SET status='unknown',reason=${reason},updated_at=now()
      WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt} AND status='dispatching'`;
    if (changed)
      await recordMcpJobOutcome(
        d.mcp_provenance,
        d.id,
        'chatbot_delivery_job',
        'unknown',
        'completion_unconfirmed',
      );
    return false;
  }
  if (!confirmed) return unknown('sdk_unconfirmed');
  const messageId = randomUUID(),
    metadata = {
      sender: { kind: 'bot_ai', name: job.name },
      chatbot: { runId: d.run_id, botId: d.bot_id, approvedBy: d.approved_by },
    };
  const completion = await transaction(org, async (tx) => {
    await readThread(tx, org, d.thread_id, true);
    const [owned] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM chatbot_deliveries
      WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt} AND status='dispatching' FOR UPDATE`;
    if (!owned) return null;
    if (reaction) {
      const event = await projectReaction(tx, reaction);
      const receipt = {
        source: 'sdk',
        attemptId: attempt,
        targetMessageId: reaction.messageId,
        reactorUid: reaction.reactorUid,
        kind: reaction.kind,
        zaloMsgId: reaction.msgId,
        cliMsgId: reaction.cliMsgId,
      };
      await tx.$executeRaw`UPDATE chatbot_deliveries SET status='accepted',reaction_receipt=${JSON.stringify(receipt)}::jsonb,
        reason=NULL,updated_at=now() WHERE id=${d.id} AND org_id=${org}`;
      return { event };
    }
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`INSERT INTO messages(id,conversation_id,zalo_msg_id,zalo_msg_id_num,sender_type,content,content_type,sent_at,sent_via,metadata,replied_by_user_id)
      VALUES(${messageId},${d.thread_id},${remote},${/^\d{1,19}$/.test(remote!) && BigInt(remote!) <= 9223372036854775807n ? BigInt(remote!) : null},'self',${d.text},'text',now(),'automation',${JSON.stringify(metadata)}::jsonb,${d.approved_by})
      ON CONFLICT(conversation_id,zalo_msg_id) DO UPDATE SET sent_via='automation',metadata=excluded.metadata,replied_by_user_id=excluded.replied_by_user_id RETURNING id`;
    await tx.$executeRaw`UPDATE chatbot_deliveries SET status='accepted',remote_id=${remote},message_id=${rows[0].id},updated_at=now() WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt}`;
    await tx.$executeRaw`UPDATE conversations SET last_message_at=greatest(last_message_at,now()),is_replied=true WHERE id=${d.thread_id} AND org_id=${org}`;
    await settleSelfEchoes(tx, org, d.thread_id);
    return { messageId: rows[0].id };
  }).catch(async () => {
    await unknown('receipt_persistence_failed');
    return null;
  });
  if (!completion) return false;
  await adapter.sent(account, category);
  await recordMcpJobOutcome(d.mcp_provenance, d.id, 'chatbot_delivery_job', 'success');
  if (completion.event && reaction) {
    await emitNickEvent(getIo(), { orgId: org, accountId: account }, 'chat:reactions', {
      conversationId: d.thread_id,
      messageId: reaction.messageId,
      msgId: reaction.messageId,
      reactions: [{ ...completion.event, avatar: reaction.avatar }],
    });
    return true;
  }
  const stored = await prisma.message.findUnique({ where: { id: completion.messageId } });
  if (stored)
    await emitChatMessage({
      io: getIo(),
      orgId: org,
      accountId: account,
      conversationId: d.thread_id,
      privacyMode: ctx.privacy,
      ownerUserId: null,
      message: { ...stored, zaloMsgIdNum: stored.zaloMsgIdNum?.toString() ?? null },
    });
  return true;
}
