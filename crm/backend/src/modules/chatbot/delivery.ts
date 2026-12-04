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
import { excludeClaimedMediaIds, linkKnownMediaMessages } from './media-echo.js';
import { MediaPreparationError, isMediaAction, normalizeMediaReceipt, prepareMedia, sendMedia, type MediaObject, type MediaReader, type MediaReceipt } from './delivery-media.js';
import { resolvePublishedMedia } from './catalog/media.js';
import { manualMediaSentSince, mediaBlocked, mediaCanDispatch, readMediaBlocks } from './media-dedup.js';
import type { ReplyMedia, ReplyPlan } from './reply-behavior.js';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../shared/database/prisma-client.js';
import { emitChatMessage } from '../../shared/realtime/emit-chat.js';
import { getIo } from '../../shared/event-buffer.js';
import { getObjectStream } from '../../shared/storage/minio-client.js';
import { logger } from '../../shared/utils/logger.js';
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
  created_at: Date;
  attempt_id: string | null;
  kind: string;
  position: number;
  action_type: 'text' | 'reaction' | 'image_album' | 'file';
  media_payload: ReplyMedia[] | null;
  call_started_at: Date | null;
  recovery_of: string | null;
  reaction_kind: 'heart' | 'like' | null;
  target_message_id: string | null;
};
export type Transport = {
  receiptTimeoutMs?: number;
  session: (account: string) => object | null;
  allowed: (account: string, type: 'message' | 'reaction') => Promise<boolean>;
  sent: (account: string, type: 'message' | 'reaction') => void | Promise<void>;
  react?: (session: object, target: ReactionTarget, external: string, group: boolean) => Promise<boolean>;
  readMedia?: MediaReader;
  sendMedia?: typeof sendMedia;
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
const readyPosition = Prisma.sql`(d.recovery_of IS NOT NULL OR NOT EXISTS(
  SELECT 1 FROM chatbot_deliveries predecessor WHERE predecessor.org_id=d.org_id AND predecessor.run_id=d.run_id
    AND predecessor.kind=d.kind AND predecessor.recovery_of IS NULL AND predecessor.position<d.position
    AND predecessor.status NOT IN ('accepted','delivered','read')))
  AND NOT EXISTS(SELECT 1 FROM chatbot_deliveries busy WHERE busy.org_id=d.org_id AND busy.chat_thread_id=d.chat_thread_id
    AND busy.status IN ('dispatching','unknown'))`;

async function resolveMedia(db: Db, d: Delivery, assistantId: string, group: boolean, purposes: readonly string[]) {
  if (!d.media_payload?.length || !mediaCanDispatch(!!d.approved_by, purposes, d.media_payload)) return null;
  if (await manualMediaSentSince(db, d.org_id, d.thread_id, d.created_at, d.media_payload)) return 'media_duplicate' as const;
  if (d.recovery_of) {
    const blocks = await readMediaBlocks(db, d.org_id, d.thread_id, d.run_id);
    if (d.media_payload.some(item => mediaBlocked({ ...item, resend: false }, blocks, d.trigger_ids))) return 'media_duplicate' as const;
  }
  const assets: MediaObject[] = [];
  for (const item of d.media_payload) {
    const result = await resolvePublishedMedia(
      { orgId: d.org_id, assistantId, accountId: d.account_id, threadId: d.thread_id, group },
      { revisionId: item.version, assetId: item.assetId },
      { db, lock: true },
    );
    if (!result || result.originalHash !== item.hash || result.kind !== item.kind) return null;
    assets.push(result);
  }
  return assets;
}

async function introducedMedia(db: Db, d: Delivery) {
  type StoredPlan = { plan: Extract<ReplyPlan, { version: 3 }> };
  const [stored] = d.approved_by
    ? await db.$queryRaw<StoredPlan[]>`SELECT edited_plan AS plan FROM chatbot_drafts
        WHERE org_id=${d.org_id} AND run_id=${d.run_id} AND thread_id=${d.chat_thread_id}
          AND status='approved' AND approved_by=${d.approved_by} AND edited_plan->>'version'='3'`
    : await db.$queryRaw<StoredPlan[]>`SELECT reply_plan AS plan FROM chatbot_runs
        WHERE org_id=${d.org_id} AND id=${d.run_id} AND reply_plan->>'version'='3'`;
  if (!stored) return [];
  const action = stored.plan.actions[d.position];
  if (action?.type !== 'text' || action.text !== d.text) return null;
  const related = action.afterDelivery ? null : action.relatedMedia;
  if (!related?.length) return [];
  const positions = stored.plan.actions.flatMap((step, position) =>
    position > d.position && 'items' in step && related.includes(step.ref) ? [position] : []);
  if (positions.length !== related.length) return null;
  const jobs = await db.$queryRaw<Delivery[]>`SELECT * FROM chatbot_deliveries
    WHERE org_id=${d.org_id} AND run_id=${d.run_id} AND kind=${d.kind} AND thread_id=${d.thread_id}
      AND chat_thread_id=${d.chat_thread_id} AND account_id=${d.account_id} AND bot_id=${d.bot_id}
      AND epoch=${d.epoch} AND bot_revision=${d.bot_revision} AND approved_by IS NOT DISTINCT FROM ${d.approved_by}
      AND recovery_of IS NULL AND status='queued' AND action_type IN ('image_album','file')
      AND position=ANY(${positions}::int[]) ORDER BY position`;
  return jobs.length === positions.length ? jobs : null;
}

function sameMedia(current: MediaObject[] | null, original: MediaObject[] | null) {
  if (!current || !original) return current === original;
  return current.length === original.length && current.every((item, i) => {
    const prior = original[i];
    return item.minioKey === prior.minioKey && item.contentHash === prior.contentHash &&
      item.sizeBytes === prior.sizeBytes && item.filename === prior.filename && item.mimeType === prior.mimeType;
  });
}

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
    thread.accountId !== account ||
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
  }, bot.customerProfiles);
  if (
    verdict.decision === 'silent' ||
    !(await workerCanAct(db, org, bot.principalId, account, mode)) ||
    (d.approved_by && !(await approverCanDispatch(db, org, d.approved_by, account, d, d.recovery_of ? 'admin' : 'chat')))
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
  const purposes = bot.config.mediaAutoPurposes ?? [];
  if (d.action_type === 'text' && d.kind === 'reply') {
    const introductions = await introducedMedia(db, d);
    if (!introductions) return denied;
    for (const target of introductions) {
      if (bot.config.mediaSuggestions === false) return denied;
      const eligibility = await resolveMedia(db, target, bot.assistantId, ctx.group, purposes);
      if (eligibility === 'media_duplicate') return { allowed: false as const, reason: eligibility };
      if (!eligibility) return denied;
    }
  }
  const media = isMediaAction(d.action_type) && bot.config.mediaSuggestions !== false
    ? await resolveMedia(db, d, bot.assistantId, ctx.group, purposes)
    : null;
  if (media === 'media_duplicate') return { allowed: false as const, reason: media };
  if (isMediaAction(d.action_type) && !media) return denied;
  return { allowed: true as const, ctx, bot, reaction, media };
}

export async function dispatchNext(
  org: string,
  account: string,
  adapter = transport,
  evidence = runEvidenceAvailable,
) {
  const session = adapter.session(account);
  if (!sendsOn() || !session) return false;
  // Media claims are safe to reclaim until the durable SDK boundary is entered.
  await scopedSql.$executeRaw`UPDATE chatbot_deliveries SET status='queued',reason='lost_preparation',
    attempt_id=NULL,attempt_started_at=NULL,updated_at=now()
    WHERE org_id=${org} AND account_id=${account} AND status='dispatching' AND updated_at<now()-interval '3 minutes'
    AND action_type IN ('image_album','file') AND call_started_at IS NULL`;
  await scopedSql.$executeRaw`UPDATE chatbot_deliveries SET status='unknown',reason='lost_dispatcher',updated_at=now()
    WHERE org_id=${org} AND account_id=${account} AND status='dispatching' AND updated_at<now()-interval '3 minutes'
    AND (action_type IN ('text','reaction') OR call_started_at IS NOT NULL)`;
  const nextCandidate = async (only?: 'message' | 'reaction') => {
    const [row] = await scopedSql.$queryRaw<
      Delivery[]
    >`SELECT d.* FROM chatbot_deliveries d WHERE d.org_id=${org}
      AND d.account_id=${account} AND d.status='queued' AND ${readyPosition}
      ${only ? Prisma.sql`AND (d.action_type='reaction')=${only === 'reaction'}` : Prisma.empty}
      ORDER BY d.created_at,d.id LIMIT 1`;
    return row;
  };
  const categoryOf = (d: Delivery) => (d.action_type === 'reaction' ? 'reaction' : 'message');
  let next = await nextCandidate();
  if (!next) return false;
  if (!(await adapter.allowed(account, categoryOf(next)))) {
    next = await nextCandidate(next.action_type === 'reaction' ? 'message' : 'reaction');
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
      const specific = check.reason === 'reaction_target_unavailable' || check.reason === 'media_duplicate';
      const reason = specific ? check.reason : 'eligibility_changed';
      await tx.$executeRaw`UPDATE chatbot_deliveries SET status='cancelled',reason=${reason},updated_at=now() WHERE id=${d.id} AND org_id=${org}`;
      await cancelTail(tx, org, d.run_id, d.kind, d.position);
      return {
        cancelled: true as const,
        d,
        reason: specific ? ('resource_denied' as const) : check.reason,
      };
    }
    const { reaction, ctx, bot, media } = check;
    if (adapter.session(account) !== session || !sendsOn()) return;
    const attempt = randomUUID();
    await tx.$executeRaw`UPDATE chatbot_deliveries SET status='dispatching',attempt_id=${attempt},attempt_started_at=now(),call_started_at=NULL,
      reaction_actor_uid=${reaction?.reactorUid ?? null},updated_at=now() WHERE org_id=${org} AND id=${d.id}`;
    return {
      cancelled: false as const,
      d,
      attempt,
      ctx,
      reaction,
      media,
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
    SET status='queued',reason=${reason},call_started_at=NULL,updated_at=now() WHERE org_id=${org} AND id=${d.id}
    AND attempt_id=${attempt} AND status='dispatching'`;
  const cancel = async (reason: string) => {
    const cancelled = await transaction(org, async (tx) => {
      await readThread(tx, org, d.thread_id, true);
      const count =
        await tx.$executeRaw`UPDATE chatbot_deliveries SET status='cancelled',reason=${reason},updated_at=now()
        WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt} AND status='dispatching'`;
      if (count) await cancelTail(tx, org, d.run_id, d.kind, d.position);
      return count;
    });
    if (cancelled)
      await recordMcpJobOutcome(d.mcp_provenance, d.id, 'chatbot_delivery_job', 'denied', 'resource_denied');
    return false;
  };
  let prepared: Awaited<ReturnType<typeof prepareMedia>> | undefined;
  const cleanup = () => prepared?.cleanup().catch(error => logger.warn({ err: error }, '[chatbot] Temporary media cleanup failed'));
  try {
    if (job.media && isMediaAction(d.action_type))
      prepared = await prepareMedia(d.action_type, job.media,
        adapter.readMedia ?? (asset => getObjectStream(asset.minioKey, { throwOnFailure: true })));
  } catch (error) {
    if (error instanceof MediaPreparationError) return cancel(error.message);
    await requeue('media_preparation_unavailable');
    throw error;
  }
  let quotaAvailable: boolean, stillEligible: boolean, mediaCallMarked = false;
  let eligibilityReason = 'eligibility_changed';
  try {
    quotaAvailable = await adapter.allowed(account, category);
    const goodSourcesNow = await sourcesAvailable();
    stillEligible = await transaction(org, async (tx) => {
      await readThread(tx, org, d.thread_id, true);
      const [active] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM chatbot_deliveries
      WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt} AND status='dispatching'`;
      if (!active) return false;
      const check = await inspectDelivery(tx, d, goodSourcesNow, true);
      if (!check.allowed && (check.reason === 'media_duplicate' || check.reason === 'reaction_target_unavailable'))
        eligibilityReason = check.reason;
      const eligible =
        check.allowed &&
        check.bot.assistantRevisionId === job.assistantRevisionId &&
        check.ctx.external === ctx.external && check.ctx.group === ctx.group && check.ctx.uid === ctx.uid &&
        check.reaction?.reactorUid === reaction?.reactorUid &&
        check.reaction?.msgId === reaction?.msgId &&
        check.reaction?.cliMsgId === reaction?.cliMsgId &&
        sameMedia(check.media, job.media);
      if (!prepared || !eligible || !quotaAvailable || adapter.session(account) !== session || !sendsOn())
        return eligible;
      mediaCallMarked = !!await tx.$executeRaw`UPDATE chatbot_deliveries SET call_started_at=now(),updated_at=now()
        WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt} AND status='dispatching' AND call_started_at IS NULL`;
      return mediaCallMarked;
    });
  } catch (error) {
    // No call has entered the SDK. An unavailable preflight dependency is safe to retry.
    await cleanup();
    await requeue('preflight_unavailable');
    throw error;
  }
  if (!stillEligible) {
    await cleanup();
    return cancel(eligibilityReason);
  }
  if (!quotaAvailable || (prepared && !mediaCallMarked) || adapter.session(account) !== session || !sendsOn()) {
    await cleanup();
    await requeue(quotaAvailable ? 'session_changed' : 'quota_deferred');
    return false;
  }
  let confirmed = false;
  let mediaResponse: unknown;
  let mediaSdk: Promise<unknown> | undefined;
  const timedOut = Symbol('receipt timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (prepared) {
      try {
        mediaSdk = (adapter.sendMedia ?? sendMedia)(session, prepared.paths, ctx.external, ctx.group);
      } catch (error) {
        mediaSdk = Promise.reject(error);
      }
      // Only release media paths when the SDK stops reading them, even after receipt timeout.
      void mediaSdk.then(cleanup, cleanup);
      void Promise.resolve().then(() => adapter.sent(account, category))
        .catch(error => logger.warn({ err: error }, '[chatbot] Media rate-limit accounting failed'));
    }
    const response = mediaSdk ?? (reaction
      ? (adapter.react ?? sendReaction)(session, reaction, ctx.external, ctx.group)
      : adapter.send(session, d.text, ctx.external, ctx.group));
    // The SDK cannot cancel an in-flight send; only its receipt window ends.
    const receipt = await Promise.race([
      response,
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), adapter.receiptTimeoutMs ?? 180_000);
        timer.unref();
      }),
    ]);
    remote = typeof receipt === 'string' ? receipt : null;
    confirmed = reaction ? receipt === true : !!remote;
    if (prepared) mediaResponse = receipt;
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
  if (!confirmed && !prepared) return unknown('sdk_unconfirmed');
  const messageId = randomUUID(),
    metadata = {
      sender: { kind: 'bot_ai', name: job.name },
      chatbot: { runId: d.run_id, botId: d.bot_id, approvedBy: d.approved_by },
    };
  const emitMediaMessages = async (ids: string[]) => {
    for (const message of await prisma.message.findMany({ where: { id: { in: ids }, conversationId: d.thread_id } }))
      await emitChatMessage({
        io: getIo(), orgId: org, accountId: account, conversationId: d.thread_id, privacyMode: ctx.privacy,
        ownerUserId: null, message: { ...message, zaloMsgIdNum: message.zaloMsgIdNum?.toString() ?? null },
      });
  };
  const persistMedia = (receipt: MediaReceipt, link: boolean, late = false) => transaction(org, async tx => {
    await readThread(tx, org, d.thread_id, true);
    const [owned] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM chatbot_deliveries
      WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt}
      AND (status='unknown' OR (status='dispatching' AND NOT ${late})) FOR UPDATE`;
    if (!owned) return null;
    await excludeClaimedMediaIds(tx, d, receipt);
    const messageIds = link ? await linkKnownMediaMessages(tx, d, receipt, metadata) : [];
    const accepted = link && receipt.items.length === receipt.expected;
    const reason = accepted ? null : link ? 'sdk_unconfirmed' : 'receipt_persistence_failed';
    await tx.$executeRaw`UPDATE chatbot_deliveries SET status=${accepted ? 'accepted' : 'unknown'},
      reason=${reason},media_receipt=${JSON.stringify(receipt)}::jsonb,updated_at=now()
      WHERE id=${d.id} AND org_id=${org} AND attempt_id=${attempt}`;
    if (link && receipt.items.length) {
      await tx.$executeRaw`UPDATE conversations c SET last_message_at=greatest(c.last_message_at,d.call_started_at),is_replied=true
        FROM chatbot_deliveries d WHERE d.id=${d.id} AND d.org_id=${org} AND d.account_id=${account}
          AND c.id=d.thread_id AND c.org_id=d.org_id AND c.zalo_account_id=d.account_id`;
    }
    if (accepted) await settleSelfEchoes(tx, org, d.thread_id);
    return { accepted, messageIds };
  });
  if (mediaSdk && job.media) {
    const expected = job.media.length;
    const receipt = normalizeMediaReceipt(attempt, expected, mediaResponse);
    const completion = await persistMedia(receipt, true).catch(() => persistMedia(receipt, false));
    if (mediaResponse === timedOut) {
      void mediaSdk.then(async response => {
        const lateReceipt = normalizeMediaReceipt(attempt, expected, response);
        if (!lateReceipt.attachmentIds.length) return;
        const late = await persistMedia(lateReceipt, true, true).catch(() => persistMedia(lateReceipt, false, true));
        if (!late) return;
        if (late.accepted) await recordMcpJobOutcome(d.mcp_provenance, d.id, 'chatbot_delivery_job', 'success');
        await emitMediaMessages(late.messageIds);
      }, () => {}).catch(error => logger.warn({ err: error }, '[chatbot] Late media receipt persistence failed'));
    }
    if (!completion) return false;
    await recordMcpJobOutcome(d.mcp_provenance, d.id, 'chatbot_delivery_job', completion.accepted ? 'success' : 'unknown',
      completion.accepted ? undefined : 'completion_unconfirmed');
    await emitMediaMessages(completion.messageIds);
    return completion.accepted;
  }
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
  const message = completion.messageId ? await prisma.message.findUnique({ where: { id: completion.messageId } }) : null;
  if (message)
    await emitChatMessage({
      io: getIo(),
      orgId: org,
      accountId: account,
      conversationId: d.thread_id,
      privacyMode: ctx.privacy,
      ownerUserId: null,
      message: { ...message, zaloMsgIdNum: message.zaloMsgIdNum?.toString() ?? null },
    });
  return true;
}
