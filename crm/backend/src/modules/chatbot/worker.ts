import { enqueueReplyPlan } from './reply-queue.js';
import { chatbotSchemaReady } from './schema-readiness.js';
import { startWakeQueue, stopWakeQueue } from './wakeup.js';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { withTenant, runSystemQuery } from '../../shared/tenant/tenant-context.js';
import { logger } from '../../shared/utils/logger.js';
import { contextFor, labelNames, workerCanAct } from './channel-context.js';
import { zaloPool } from '../zalo/zalo-pool.js';
import { evaluatePolicy } from './policy.js';
import { runIdleMinutes } from './engine/store.js';
import { maxRunInputs } from './engine/inputs.js';
import { parseProfileConfirmation } from './profile-identifiers.js';
import { runAssistant } from './engine/run.js';
import { startReplayWorker, stopReplayWorker } from './engine/replay-operations.js';
import { scopedSql, loadBot, readThread, runtimeOn, sendsOn, transaction, type Db } from './store.js';
import { dispatchAssistance, recordStaffGap } from './assistance.js';
import { dispatchNext } from './delivery.js';

type Event = {
  id: string;
  seq: bigint;
  text: string | null;
  metadata: {
    senderId: string;
    group: boolean;
    name: string;
    mentionIds: string[];
    quoteOwner: string | null;
    quoteRemoteId?: string;
  };
};

function groupTyping(account: string, external: string, recheck: () => Promise<boolean>) {
  const session = zaloPool.getApi(account);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let stopped = false;

  function pulse() {
    if (stopped || !sendsOn() || !session?.sendTypingEvent || zaloPool.getApi(account) !== session) return;
    inFlight = (async () => {
      try {
        await session.sendTypingEvent(external, 1);
      } catch {
        return;
      }
      if (stopped) return;
      timer = setTimeout(async () => {
        if (await recheck().catch(() => false)) pulse();
      }, 4000);
      timer.unref();
    })();
  }

  return {
    start: pulse,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      // A late typing event would otherwise overtake the reply queued by this turn.
      await inFlight;
    },
  };
}

async function claimBatch(org: string, account: string) {
  return transaction(org, async (tx) => {
    const [row] = await tx.$queryRaw<
      { id: string; conv: string }[]
    >`SELECT id,conversation_id AS conv FROM chatbot_threads WHERE org_id=${org} AND account_id=${account}
      AND ready_at<=now() AND (lease_until IS NULL OR lease_until<=now()) AND redirect_id IS NULL AND conversation_id IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM chatbot_deliveries d WHERE d.org_id=${org} AND d.chat_thread_id=chatbot_threads.id AND d.status IN ('dispatching','unknown'))
      ORDER BY ready_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!row) return;
    const thread = await readThread(tx, org, row.conv),
      bot = thread && (await loadBot(tx, org, thread.botId));
    const ctx = await contextFor(tx, org, account, row.conv);
    if (!thread || !bot?.enabled || !bot.assistantRevisionId || !ctx || ctx.deleted || ctx.archived || ctx.privacy === 'main' ||
        !await workerCanAct(tx, org, bot.principalId, account, thread.override ?? bot.mode)) {
      await tx.$executeRaw`UPDATE chatbot_ingress SET covered=true WHERE org_id=${org} AND thread_id=${row.id} AND NOT covered`;
      await tx.$executeRaw`UPDATE chatbot_threads SET ready_at=NULL,claim=NULL,lease_until=NULL WHERE id=${row.id} AND org_id=${org}`;
      return;
    }
    // Never authorize old events against a changed bot or a later activation.
    await tx.$executeRaw`UPDATE chatbot_ingress i SET covered=true WHERE i.thread_id=${row.id} AND i.org_id=${org}
      AND NOT i.covered AND (bot_id<>${bot.id} OR bot_revision<>${bot.revision} OR observed_at<${bot.enabledAt}
        OR NOT EXISTS (SELECT 1 FROM messages m WHERE m.id=i.message_id AND m.conversation_id=${row.conv} AND NOT m.is_deleted))`;
    const pending = await tx.$queryRaw<
      Event[]
    >`SELECT i.message_id AS id,i.seq,m.content AS text,i.metadata FROM chatbot_ingress i JOIN messages m ON m.id=i.message_id
      WHERE i.thread_id=${row.id} AND i.org_id=${org} AND NOT i.covered ORDER BY i.seq LIMIT ${maxRunInputs}`;
    const nextSender = ctx.group ? pending.findIndex(event => event.metadata.senderId !== pending[0].metadata.senderId) : -1;
    const batch = nextSender < 0 ? pending : pending.slice(0, nextSender);
    const confirmationIndex = bot.customerProfiles
      ? batch.findIndex(event => !!event.text && parseProfileConfirmation(event.text, event.metadata.quoteRemoteId) !== null) : -1;
    const events = confirmationIndex < 0 ? batch : batch.slice(0, Math.max(1, confirmationIndex));
    if (!events.length) {
      await tx.$executeRaw`UPDATE chatbot_threads SET ready_at=NULL,batch_started_at=NULL,claim=NULL,lease_until=NULL WHERE org_id=${org} AND id=${thread.id}`;
      return;
    }
    const batchId = [bot.id, bot.revision, thread.id, thread.epoch, events[0].seq, events.at(-1)!.seq].join(
      '/',
    );
    if (thread.claim) {
      // A slow, live owner can still commit with its claim. Stealing it here would fence a valid reply.
      const [active] = await tx.$queryRaw<
        { id: string }[]
      >`SELECT r.id FROM chatbot_runs r WHERE r.org_id=${org} AND r.batch_id=${batchId}
        AND r.decision='running' AND greatest(r.created_at,coalesce((SELECT max(s.created_at) FROM chatbot_steps s
          WHERE s.org_id=r.org_id AND s.run_id=r.id),r.created_at))>=now()-make_interval(mins=>${runIdleMinutes}::int)`;
      if (active) {
        await tx.$executeRaw`UPDATE chatbot_threads SET lease_until=now()+interval '15 seconds' WHERE org_id=${org} AND id=${thread.id}`;
        return;
      }
    }
    const mentioned =
      !!ctx.uid &&
      events.some((e) => e.metadata.mentionIds.includes(ctx.uid!) || e.metadata.quoteOwner === ctx.uid);
    const held = thread.holdUntil && thread.holdUntil > new Date();
    if (held && !(ctx.group && mentioned && thread.holdKind === 'manual' && bot.config.holdMinutes != null)) {
      if (ctx.group && thread.holdKind === 'manual' && bot.config.holdMinutes === null)
        await tx.$executeRaw`UPDATE chatbot_ingress SET covered=true WHERE org_id=${org} AND thread_id=${row.id} AND NOT covered`;
      await tx.$executeRaw`UPDATE chatbot_threads SET ready_at=hold_until WHERE id=${row.id} AND org_id=${org}`;
      return;
    }
    const mode = thread.override ?? bot.mode;
    const labels = bot.config.skipLabels.length ? await labelNames(tx, org, account, ctx.external) : [];
    const policyContext = {
      accountId: account,
      chatId: ctx.external,
      group: ctx.group,
      mentioned,
      labels,
      timezone: ctx.timezone,
      now: new Date(),
      enabled: true,
      mode,
      hold: false,
    };
    const policy = evaluatePolicy(bot.config, policyContext, bot.customerProfiles);
    if (policy.reason === 'group_not_allowed' || policy.reason === 'person_not_allowed') {
      const count = !ctx.group || mentioned ? 1 : 0;
      await tx.$executeRaw`INSERT INTO chatbot_pending_chats(org_id,bot_id,account_id,chat_id,is_group,name,call_count)
        VALUES(${org},${bot.id},${account},${ctx.external},${ctx.group},${(events[0].metadata.name || ctx.external).slice(0, 160)},${count})
        ON CONFLICT(bot_id,account_id,chat_id) DO UPDATE SET call_count=chatbot_pending_chats.call_count+excluded.call_count,name=excluded.name,updated_at=now()`;
    }
    const claim = randomUUID();
    await tx.$executeRaw`UPDATE chatbot_threads SET claim=${claim},lease_until=now()+interval '3 minutes' WHERE id=${row.id} AND org_id=${org}`;
    return { thread, bot, events, policy, mode, claim, ctx, policyContext, batchId };
  });
}

export async function processNext(org: string, account: string, generate = runAssistant) {
  if (!runtimeOn()) return false;
  const job = await claimBatch(org, account);
  if (!job) return false;
  const { bot, thread, claim, events, policy, mode, ctx } = job;
  const triggerIds = events.map((e) => e.id);
  const recheck = async () => {
    const current = await readThread(scopedSql, org, thread.conversationId);
    const active = await loadBot(scopedSql, org, bot.id);
    const context = await contextFor(scopedSql, org, account, thread.conversationId);
    if (!runtimeOn() || !active || !current || !context) return false;
    const labels = active.config.skipLabels.length
      ? await labelNames(scopedSql, org, account, context.external)
      : [];
    const fresh = evaluatePolicy(active.config, {
      ...job.policyContext,
      labels,
      now: new Date(),
      mode: current.override ?? active.mode,
    }, active.customerProfiles);
    if (fresh.decision === 'silent' && policy.decision !== 'silent') return false;
    const [busy] = await scopedSql.$queryRaw<
      { id: string }[]
    >`SELECT id FROM chatbot_deliveries WHERE org_id=${org} AND chat_thread_id=${thread.id} AND status IN ('dispatching','unknown') LIMIT 1`;
    if (busy) return false;
    return (
      current?.claim === claim &&
      current.epoch === thread.epoch &&
      current.botId === bot.id &&
      active?.enabled === true &&
      active.revision === bot.revision &&
      active.assistantRevisionId === bot.assistantRevisionId &&
      !!context &&
      !context.deleted &&
      !context.archived &&
      context.privacy !== 'main' &&
      await workerCanAct(scopedSql, org, bot.principalId, account, current.override ?? active.mode)
    );
  };
  const available = await recheck();
  const typing = available && ctx.group && mode === 'auto' && bot.config.typing && sendsOn()
    ? groupTyping(account, ctx.external, recheck)
    : undefined;
  const result = await generate({
    orgId: org,
    principalId: bot.principalId,
    assistantId: bot.assistantId,
    revisionId: bot.assistantRevisionId ?? undefined,
    botId: bot.id,
    botRevision: bot.revision,
    botConfig: bot.config,
    accountId: account,
    threadId: thread.conversationId,
    triggerIds,
    kind: 'customer',
    permission: policy.permission,
    mode,
    policyContext: job.policyContext,
    blockedReason: !available ? 'scope_revoked' : policy.decision === 'silent' ? policy.reason : undefined,
    judge: policy.decision === 'judge' ? {} : undefined,
    batchId: job.batchId,
    recheck,
    onCompose: typing?.start,
    profileChannel: {
      senderId: events[0].metadata.senderId,
      group: ctx.group,
      selectedGroup: bot.config.groups.some(group => group.accountId === account && group.chatId === ctx.external),
      confirmation: events.length === 1 && events[0].text
        ? parseProfileConfirmation(events[0].text, events[0].metadata.quoteRemoteId) : null,
    },
  }).finally(() => typing?.stop());
  await transaction(org, async (tx) => {
    const current = await readThread(tx, org, thread.conversationId, true);
    if (current?.claim !== claim || current.epoch !== thread.epoch) return;
    if (result.pending) {
      // Keep inputs uncovered until the running provider turn commits or is recorded as interrupted.
      await tx.$executeRaw`UPDATE chatbot_threads SET lease_until=now()+interval '15 seconds' WHERE org_id=${org} AND id=${thread.id}`;
      return;
    }
    const active = await loadBot(tx, org, thread.botId);
    const stillAllowed = active?.enabled && active.revision === bot.revision &&
      active.assistantRevisionId === bot.assistantRevisionId &&
      await workerCanAct(tx, org, active.principalId, account, current.override ?? active.mode);
    const plan = result.replyPlan ?? { version: 1 as const, messages: result.text?.trim() ? [result.text] : [], reaction: null };
    if (stillAllowed && available && result.decision === 'reply' && (plan.messages.length || plan.reaction || plan.media?.length)) {
      const text = plan.messages.join('\n');
      const jobs = mode === 'auto' && sendsOn()
        ? await enqueueReplyPlan(tx, {org, conversationId: thread.conversationId, threadId: thread.id, accountId: account,
          botId: bot.id, runId: result.id, epoch: thread.epoch, botRevision: bot.revision, triggerIds,
          mediaAutoPurposes: bot.config.mediaAutoPurposes}, plan)
        : null;
      if (mode === 'draft' || (jobs?.length === 0 && (plan.version === 2 || plan.version === 3))) {
        const json = JSON.stringify(plan);
        await tx.$executeRaw`INSERT INTO chatbot_drafts(org_id,thread_id,account_id,conversation_id,bot_id,run_id,original_text,text,message_ids,epoch,bot_revision,original_plan,edited_plan)
          VALUES(${org},${thread.id},${account},${thread.conversationId},${bot.id},${result.id},${text},${text},${triggerIds}::text[],${thread.epoch},${bot.revision},${json}::jsonb,${json}::jsonb) ON CONFLICT(run_id) DO NOTHING`;
      }
    }
    if (
      stillAllowed &&
      result.decision === 'needs_staff' &&
      available &&
      mode !== 'human'
    ) {
      await recordStaffGap(tx, {
        orgId: org,
        accountId: account,
        botId: bot.id,
        conversationId: thread.conversationId,
        threadId: thread.id,
        runId: result.id,
        text: events
          .map((e) => e.text)
          .filter(Boolean)
          .join('\n'),
        mode,
        config: bot.config,
        epoch: thread.epoch,
        triggerIds,
      });
    }
    await tx.$executeRaw`UPDATE chatbot_ingress SET covered=true WHERE org_id=${org} AND thread_id=${thread.id} AND message_id=ANY(${triggerIds}::text[])`;
    await tx.$executeRaw`UPDATE chatbot_threads SET claim=NULL,lease_until=NULL,batch_started_at=NULL,
      ready_at=CASE WHEN EXISTS(SELECT 1 FROM chatbot_ingress WHERE thread_id=${thread.id} AND NOT covered) THEN now() ELSE NULL END
      WHERE org_id=${org} AND id=${thread.id}`;
  });
  return true;
}

let timer: ReturnType<typeof setInterval> | undefined;
let pending: Promise<void> | undefined;
export function startBotWorker() {
  if (timer || !runtimeOn()) return;
  startReplayWorker();
  const runAccount = async (org: string, id: string) => {
    if (!runtimeOn() || !zaloPool.getApi(id)) return;
    await withTenant(org, async () => {
      await dispatchNext(org, id);
      await dispatchAssistance(org, id);
      await processNext(org, id);
    });
  };
  startWakeQueue(process.env.REDIS_URL, async (org, id) => {
    if (await chatbotSchemaReady()) await runAccount(org, id);
  });
  const tick = async () => {
    const accounts = Object.entries(zaloPool.getAllStatuses())
      .filter(([, s]) => s === 'connected')
      .map(([id]) => id);
    if (!accounts.length || !(await chatbotSchemaReady())) return;
    const rows = await runSystemQuery(
      () => scopedSql.$queryRaw<
        { id: string; orgId: string }[]
      >`SELECT a.id,a.org_id AS "orgId" FROM zalo_accounts a
      JOIN chatbot_bindings binding ON binding.org_id=a.org_id AND binding.account_id=a.id
      JOIN chatbot_bots bot ON bot.org_id=a.org_id AND bot.id=binding.bot_id AND bot.enabled AND NOT bot.archived
      WHERE a.id IN (${Prisma.join(accounts)}) AND a.archived_at IS NULL`,
    );
    await Promise.allSettled(
      rows.map((a) =>
        runAccount(a.orgId, a.id).catch((e) =>
          logger.error('[chatbot] processing tick failed', {
            account: a.id,
            reason: e instanceof Error ? e.name : 'unknown',
          }),
        ),
      ),
    );
  };
  timer = setInterval(() => {
    if (!pending)
      pending = tick()
        .catch((e) => logger.error('[chatbot] worker tick failed', e))
        .finally(() => {
          pending = undefined;
        });
  }, 1000);
  timer.unref();
}
export async function stopBotWorker() {
  clearInterval(timer);
  timer = undefined;
  await Promise.all([stopWakeQueue(), stopReplayWorker(), pending]);
}
