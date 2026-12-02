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
import { scopedSql, loadBot, readThread, sendsOn, transaction } from './store.js';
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
};
export type Transport = {
  session: (account: string) => object | null;
  allowed: (account: string) => Promise<boolean>;
  sent: (account: string) => void;
  send: (session: object, text: string, external: string, group: boolean) => Promise<string | null>;
};
const transport: Transport = {
  session: (account) => zaloPool.getApi(account),
  allowed: async (account) => (await zaloRateLimiter.checkLimits(account, 'message')).allowed,
  sent: (account) => {
    zaloRateLimiter.recordSend(account, 'message');
  },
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
  const [candidate] = await scopedSql.$queryRaw<
    Delivery[]
  >`SELECT d.* FROM chatbot_deliveries d WHERE d.org_id=${org} AND d.account_id=${account} AND d.status='queued'
    AND NOT EXISTS(SELECT 1 FROM chatbot_deliveries older WHERE older.org_id=d.org_id AND older.chat_thread_id=d.chat_thread_id AND older.status IN ('dispatching','unknown'))
    ORDER BY d.created_at,d.id LIMIT 1`;
  if (!candidate || !(await adapter.allowed(account))) return false;
  const sourcesAvailable = async () =>
    candidate.kind === 'staff_reply'
      ? await staffReplyAvailable(org, candidate.run_id, candidate.text)
      : (await evidence(org, candidate.run_id)) ||
        (!!candidate.approved_by && (await staffReplyAvailable(org, candidate.run_id, candidate.text, true)));
  const goodSources = await sourcesAvailable();
  const job = await transaction(org, async (tx) => {
    const thread = await readThread(tx, org, candidate.thread_id, true);
    const [d] = await tx.$queryRaw<
      Delivery[]
    >`SELECT * FROM chatbot_deliveries WHERE id=${candidate.id} AND org_id=${org} AND status='queued' FOR UPDATE`;
    if (!d) return;
    const [prior] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM chatbot_deliveries WHERE org_id=${org} AND chat_thread_id=${d.chat_thread_id} AND status IN ('dispatching','unknown') LIMIT 1`;
    if (prior) return;
    const bot = await loadBot(tx, org, d.bot_id, true),
      ctx = await contextFor(tx, org, account, d.thread_id);
    let allowed = !!(
      sendsOn() &&
      thread?.botId === bot?.id &&
      thread?.epoch === d.epoch &&
      bot?.enabled &&
      bot.assistantRevisionId &&
      bot.revision === d.bot_revision &&
      goodSources &&
      ctx &&
      !ctx.archived &&
      !ctx.deleted &&
      ctx.privacy !== 'main'
    );
    if (allowed && thread && bot && ctx) {
      const mode = thread.override ?? bot.mode;
      const inputs = await tx.$queryRaw<
        { metadata: { mentionIds: string[]; quoteOwner: string | null } }[]
      >`SELECT i.metadata FROM chatbot_ingress i JOIN messages m ON m.id=i.message_id
        WHERE i.org_id=${org} AND i.thread_id=${thread.id} AND i.message_id=ANY(${d.trigger_ids}::text[]) AND NOT m.is_deleted AND m.conversation_id=${d.thread_id}`;
      const mentioned =
        !!ctx.uid &&
        inputs.some((i) => i.metadata.mentionIds.includes(ctx.uid!) || i.metadata.quoteOwner === ctx.uid);
      const held =
        !!thread.holdUntil &&
        thread.holdUntil > new Date() &&
        !(ctx.group && mentioned && bot.config.holdMinutes != null && thread.holdKind === 'manual');
      const labels = bot.config.skipLabels.length ? await labelNames(tx, org, account, ctx.external) : [];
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
        hold: held,
      });
      allowed =
        inputs.length === d.trigger_ids.length &&
        verdict.decision !== 'silent' &&
        (mode === 'auto' || !!d.approved_by) &&
        (await workerCanAct(tx, org, bot.principalId, account, mode));
      if (allowed && d.approved_by)
        allowed = await approverCanDispatch(tx, org, d.approved_by, account, d);
    }
    const denial = allowed && d.mcp_provenance ? await authorizeMcpDispatch(d.mcp_provenance) : null;
    if (!allowed || !ctx || !bot || denial) {
      await tx.$executeRaw`UPDATE chatbot_deliveries SET status='cancelled',reason='eligibility_changed',updated_at=now() WHERE id=${d.id} AND org_id=${org}`;
      return { cancelled: true as const, d, reason: denial ?? 'resource_denied' };
    }
    if (adapter.session(account) !== session) return;
    const attempt = randomUUID();
    await tx.$executeRaw`UPDATE chatbot_deliveries SET status='dispatching',attempt_id=${attempt},updated_at=now() WHERE org_id=${org} AND id=${d.id}`;
    return {
      cancelled: false as const,
      d,
      attempt,
      ctx,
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
  let remote: string | null = null;
  const stillEligible = await sourcesAvailable() && await transaction(org, async (tx) => {
    const thread = await readThread(tx, org, d.thread_id);
    const bot = await loadBot(tx, org, d.bot_id);
    const current = await contextFor(tx, org, account, d.thread_id);
    if (!thread || thread.id !== d.chat_thread_id || thread.epoch !== d.epoch || thread.botId !== d.bot_id ||
        !bot?.enabled || bot.revision !== d.bot_revision || bot.assistantRevisionId !== job.assistantRevisionId ||
        !current || current.deleted || current.archived || current.privacy !== 'sub') return false;
    const mode = thread.override ?? bot.mode;
    return (mode === 'auto' || !!d.approved_by) &&
      await workerCanAct(tx, org, bot.principalId, account, mode) &&
      (!d.approved_by || await approverCanDispatch(tx, org, d.approved_by, account, d)) &&
      (!d.mcp_provenance || !await authorizeMcpDispatch(d.mcp_provenance));
  });
  if (!stillEligible) {
    await scopedSql.$executeRaw`UPDATE chatbot_deliveries SET status='cancelled',reason='eligibility_changed',updated_at=now()
      WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt} AND status='dispatching'`;
    await recordMcpJobOutcome(d.mcp_provenance, d.id, 'chatbot_delivery_job', 'denied', 'resource_denied');
    return false;
  }
  if (adapter.session(account) !== session || !sendsOn()) {
    await scopedSql.$executeRaw`UPDATE chatbot_deliveries SET status='queued',reason='session_changed',updated_at=now() WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt} AND status='dispatching'`;
    return false;
  }
  try {
    remote = await adapter.send(session, d.text, ctx.external, ctx.group);
  } catch {
    /* SDK may have accepted the request. Reconciliation owns this attempt. */
  }
  if (!remote) {
    await scopedSql.$executeRaw`UPDATE chatbot_deliveries SET status='unknown',reason='sdk_unconfirmed',updated_at=now() WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt}`;
    await recordMcpJobOutcome(d.mcp_provenance, d.id, 'chatbot_delivery_job', 'unknown', 'completion_unconfirmed');
    return false;
  }
  adapter.sent(account);
  const messageId = randomUUID(),
    metadata = {
      sender: { kind: 'bot_ai', name: job.name },
      chatbot: { runId: d.run_id, botId: d.bot_id, approvedBy: d.approved_by },
    };
  const [message] = await transaction(org, async (tx) => {
    await readThread(tx, org, d.thread_id, true);
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`INSERT INTO messages(id,conversation_id,zalo_msg_id,zalo_msg_id_num,sender_type,content,content_type,sent_at,sent_via,metadata,replied_by_user_id)
      VALUES(${messageId},${d.thread_id},${remote},${/^\d{1,19}$/.test(remote!) && BigInt(remote!) <= 9223372036854775807n ? BigInt(remote!) : null},'self',${d.text},'text',now(),'automation',${JSON.stringify(metadata)}::jsonb,${d.approved_by})
      ON CONFLICT(conversation_id,zalo_msg_id) DO UPDATE SET sent_via='automation',metadata=excluded.metadata,replied_by_user_id=excluded.replied_by_user_id RETURNING id`;
    await tx.$executeRaw`UPDATE chatbot_deliveries SET status='accepted',remote_id=${remote},message_id=${rows[0].id},updated_at=now() WHERE org_id=${org} AND id=${d.id} AND attempt_id=${attempt}`;
    await tx.$executeRaw`UPDATE conversations SET last_message_at=greatest(last_message_at,now()),is_replied=true WHERE id=${d.thread_id} AND org_id=${org}`;
    await settleSelfEchoes(tx, org, d.thread_id);
    return rows;
  });
  await recordMcpJobOutcome(d.mcp_provenance, d.id, 'chatbot_delivery_job', 'success');
  const stored = await prisma.message.findUnique({ where: { id: message.id } });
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
