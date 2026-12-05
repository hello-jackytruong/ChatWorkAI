import { enqueueReplyPlan } from './reply-queue.js';
import { authorizeMcpDispatch, type McpProvenance } from '../mcp-auth/workspace-policy.js';
import { recordMcpJobOutcome } from '../mcp-auth/workspace-job-audit.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { chatbotSchemaReady } from './schema-readiness.js';
import { randomUUID } from 'node:crypto';
import { resolveOrCreateUserConversation } from '../chat/conversation-resolver.js';
import { zaloPool } from '../zalo/zalo-pool.js';
import { zaloRateLimiter } from '../zalo/zalo-rate-limiter.js';
import {
  binding,
  loadBot,
  readThread,
  runtimeOn,
  sendsOn,
  threadFor,
  transaction,
  type Db,
} from './store.js';
import { evaluatePolicy, type BotConfig, type Mode, type PolicyContext } from './policy.js';
import { contextFor, labelNames, approverCanDispatch, workerCanAct } from './channel-context.js';

type Gap = {
  orgId: string;
  accountId: string;
  botId: string;
  conversationId: string;
  threadId: string;
  runId: string;
  text: string;
  mode: Mode;
  config: BotConfig;
  epoch: number;
  triggerIds: string[];
};
type Request = {
  id: string;
  org_id: string;
  account_id: string;
  bot_id: string;
  bot_revision: number;
  epoch: number;
  conversation_id: string;
  thread_id: string;
  peer_id: string | null;
  run_id: string | null;
  question: string;
  status: string;
  mode: Mode;
  kind: 'friend' | 'staff';
  approved_by: string | null;
  approval_session_id: string | null;
  approval_token_version: number | null;
  mcp_provenance?: McpProvenance | null;
  assistant_revision_id: string | null;
  trigger_ids: string[];
  expires_at: Date;
};
type FriendEvent = {
  type: number;
  isSelf: boolean;
  threadId: string;
  data?: { fromUid?: string; toUid?: string; message?: string } | string;
};

export function friendPolicy(config: BotConfig, ctx: PolicyContext) {
  if (
    !config.acceptFriends ||
    config.audience === 'chon' ||
    ['full', 'write'].includes(config.permission) ||
    ctx.group
  )
    return null;
  const p = evaluatePolicy(config, ctx);
  if (p.decision !== 'reply' || p.permission === 'write' || p.permission === 'full') return null;
  return ctx.mode === 'draft' ? 'proposed' : 'queued';
}
export function staffAnswer(text: string) {
  const m = /^#CRM-([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\s+([\s\S]{1,3000})$/i.exec(text.trim());
  return m && m[2].trim() ? { id: m[1].toLowerCase(), text: m[2].trim() } : null;
}
export async function recordStaffGap(tx: Db, g: Gap) {
  if (!runtimeOn() || g.mode === 'human') return;
  const [origin] = await tx.$queryRaw<
    { revision: number; assistantRevision: string | null; permission: string; group: boolean; chat: string }[]
  >`
    SELECT r.bot_revision AS revision,r.revision_id AS "assistantRevision",r.permission,c."threadType"='group' AS "group",c.external_thread_id AS chat
    FROM chatbot_runs r JOIN chatbot_threads t ON t.org_id=r.org_id AND t.conversation_id=r.thread_id
    JOIN conversations c ON c.org_id=r.org_id AND c.id=t.conversation_id
    WHERE r.id=${g.runId} AND r.org_id=${g.orgId} AND r.kind='customer' AND r.decision='needs_staff'
      AND r.bot_id=${g.botId} AND r.account_id=${g.accountId} AND r.thread_id=${g.conversationId}
      AND t.id=${g.threadId} AND t.account_id=${g.accountId} AND t.epoch=${g.epoch} FOR UPDATE OF t`;
  if (!origin?.assistantRevision) return;
  const staff = g.config.staffContact;
  const escalate = origin.group || (g.config.escalatePrivate ?? g.config.replyWhen === 'auto');
  const mayAsk =
    escalate &&
    !!staff &&
    staff.accountId === g.accountId &&
    staff.chatId !== origin.chat &&
    origin.permission === 'full';
  const status = !mayAsk ? 'notice' : g.mode === 'draft' ? 'proposed' : 'queued';
  const n =
    await tx.$executeRaw`INSERT INTO chatbot_assistance(org_id,kind,bot_id,bot_revision,account_id,conversation_id,
    thread_id,epoch,run_id,trigger_ids,peer_id,mode,question,status,assistant_revision_id,notify_owner)
    VALUES(${g.orgId},'staff',${g.botId},${origin.revision},${g.accountId},${g.conversationId},${g.threadId},${g.epoch},
      ${g.runId},${g.triggerIds}::text[],${mayAsk ? staff!.chatId : null},${g.mode},${g.text.slice(0, 2400)},${status},${origin.assistantRevision},
      (${escalate} AND NOT EXISTS(SELECT 1 FROM chatbot_assistance WHERE org_id=${g.orgId} AND thread_id=${g.threadId} AND kind='staff' AND notify_owner
        AND created_at>now()-make_interval(mins=>${g.config.bellGapMinutes ?? 10}::int)))) ON CONFLICT DO NOTHING`;
  if (n)
    await tx.$executeRaw`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
    VALUES(${g.orgId},${g.runId},'handoff','staff_request',${status},'{}')`;
}

export async function receiveStaffAnswer(
  tx: Db,
  org: string,
  account: string,
  external: string,
  sender: string,
  text: string | null | undefined,
  remoteId: string,
) {
  const reply = text && staffAnswer(text);
  if (!reply) return false;
  if (!runtimeOn() || !remoteId || external !== sender) return true;
  // Lock the customer thread before the request, matching generation and delivery lock order.
  const [ref] = await tx.$queryRaw<{ conv: string }[]>`SELECT conversation_id AS conv FROM chatbot_assistance
    WHERE id=${reply.id} AND org_id=${org} AND account_id=${account} AND peer_id=${sender} AND kind='staff' AND status IN ('pending','unknown','dispatching')`;
  if (!ref) return true;
  const thread = await readThread(tx, org, ref.conv, true);
  const [r] = await tx.$queryRaw<
    Request[]
  >`SELECT * FROM chatbot_assistance WHERE org_id=${org} AND account_id=${account} AND id=${reply.id}
      AND peer_id=${sender} AND kind='staff' AND status IN ('pending','unknown','dispatching') FOR UPDATE`;
  if (!r) return true;
  if (r.expires_at.getTime() <= Date.now()) {
    await tx.$executeRaw`UPDATE chatbot_assistance SET status='expired',updated_at=now() WHERE id=${r.id} AND org_id=${org}`;
    return true;
  }
  await tx.$executeRaw`UPDATE chatbot_assistance SET status='answered',answer=${reply.text},reply_remote_id=${remoteId},updated_at=now()
    WHERE org_id=${org} AND id=${r.id}`;
  const bot = thread && (await loadBot(tx, org, thread.botId));
  const contact = bot?.config.staffContact;
  const runId = r.run_id;
  const current =
    bot?.enabled &&
    !!runId &&
    bot.id === r.bot_id &&
    bot.revision === r.bot_revision &&
    !!r.assistant_revision_id &&
    bot.assistantRevisionId === r.assistant_revision_id &&
    contact?.chatId === sender &&
    contact.accountId === account &&
    thread.id === r.thread_id &&
    thread.epoch === r.epoch &&
    (!thread.holdUntil || thread.holdUntil <= new Date());
  let relay = false;
  if (
    current &&
    (thread.override ?? bot.mode) === 'auto' &&
    r.mode === 'auto' &&
    sendsOn() &&
    (await workerCanAct(tx, org, bot.principalId, account, thread.override ?? bot.mode))
  ) {
    await enqueueReplyPlan(tx, { org, conversationId: r.conversation_id, threadId: r.thread_id, accountId: account,
      botId: bot.id, runId, epoch: thread.epoch, botRevision: bot.revision, triggerIds: r.trigger_ids, kind: 'staff_reply' },
      { version: 1, messages: [reply.text], reaction: null });
    relay = true;
  } else if (current && (thread.override ?? bot.mode) === 'draft') {
    const plan = JSON.stringify({version: 1, messages: [reply.text], reaction: null});
    await tx.$executeRaw`INSERT INTO chatbot_drafts(org_id,thread_id,account_id,conversation_id,bot_id,run_id,original_text,text,message_ids,epoch,bot_revision,original_plan,edited_plan)
      VALUES(${org},${r.thread_id},${account},${r.conversation_id},${bot.id},${r.run_id},${reply.text},${reply.text},
        ${r.trigger_ids}::text[],${thread.epoch},${bot.revision},${plan}::jsonb,${plan}::jsonb) ON CONFLICT DO NOTHING`;
  }
  await tx.$executeRaw`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
    VALUES(${org},${r.run_id},'handoff','staff_answer',${relay ? 'queued' : 'saved_for_staff'},'{}')`;
  return true;
}

export async function observeFriend(org: string, account: string, event: FriendEvent, observedAt: Date) {
  if (!runtimeOn() || event.isSelf || !event.data) return;
  const data = typeof event.data === 'object' ? event.data : null;
  const peer = data?.fromUid || event.threadId;
  if (!peer || peer.length > 160 || !(await chatbotSchemaReady())) return;
  if ([1, 3, 4, 6].includes(event.type)) {
    await transaction(
      org,
      (tx) => tx.$executeRaw`UPDATE chatbot_assistance SET open=false,
      status=CASE WHEN status IN ('queued','proposed') THEN 'cancelled' ELSE status END,updated_at=now()
      WHERE org_id=${org} AND account_id=${account} AND peer_id=${peer} AND kind='friend' AND open`,
    );
    return;
  }
  if (event.type !== 2 || !data?.fromUid || data.fromUid !== event.threadId) return;
  const winner = await transaction(org, tx => binding(tx, org, account, { chatId: peer, group: false }));
  if (!winner?.enabled || !winner.config.acceptFriends) return;
  const [source] = await transaction(
    org,
    (tx) => tx.$queryRaw<
      { contact: string; ownUid: string; botId: string }[]
    >`SELECT f.contact_id AS contact,a.zalo_uid AS "ownUid",b.id AS "botId"
    FROM friends f JOIN zalo_accounts a ON a.id=f.zalo_account_id AND a.org_id=f.org_id
    JOIN chatbot_bindings x ON x.account_id=a.id AND x.org_id=a.org_id JOIN chatbot_bots b ON b.org_id=x.org_id AND b.id=x.bot_id
    WHERE f.org_id=${org} AND f.zalo_account_id=${account} AND f.zalo_uid_in_nick=${peer} AND f.friendship_status='pending_received'
      AND b.id=${winner.id} AND a.archived_at IS NULL AND a.privacy_mode='sub' AND b.enabled AND b.config->>'acceptFriends'='true' AND b.enabled_at<=${observedAt}`,
  );
  if (!source || source.ownUid !== data.toUid || peer === source.ownUid) return;
  const conv = await resolveOrCreateUserConversation({
    orgId: org,
    nickId: account,
    contactId: source.contact,
    externalThreadId: peer,
  });
  await transaction(org, async (tx) => {
    const bot = await binding(tx, org, account, { chatId: peer, group: false });
    if (!bot?.enabled || !bot.assistantRevisionId || bot.id !== source.botId || !bot.enabledAt || bot.enabledAt > observedAt) return;
    const ctx = await contextFor(tx, org, account, conv);
    if (!ctx || ctx.deleted || ctx.archived || ctx.group || ctx.external !== peer || ctx.privacy !== 'sub')
      return;
    const threadId = await threadFor(tx, org, account, conv, peer),
      thread = await readThread(tx, org, conv, true);
    if (!thread) return;
    const mode = thread.override ?? bot.mode;
    if (!await workerCanAct(tx, org, bot.principalId, account, mode)) return;
    const labels = bot.config.skipLabels.length ? await labelNames(tx, org, account, peer) : [];
    const status = friendPolicy(bot.config, {
      accountId: account,
      chatId: peer,
      group: false,
      mentioned: false,
      labels,
      now: new Date(),
      timezone: ctx.timezone,
      enabled: true,
      mode,
      hold: !!thread.holdUntil && thread.holdUntil > new Date(),
    });
    if (!status || (status === 'queued' && !sendsOn())) return;
    await tx.$executeRaw`INSERT INTO chatbot_assistance(org_id,kind,bot_id,bot_revision,account_id,conversation_id,thread_id,
      epoch,peer_id,mode,question,status,assistant_revision_id) VALUES(${org},'friend',${bot.id},${bot.revision},${account},${conv},${threadId},
      ${thread.epoch},${peer},${mode},${typeof data.message === 'string' ? data.message.slice(0, 2400) : ''},${status},${bot.assistantRevisionId}) ON CONFLICT DO NOTHING`;
  });
}

type Session = {
  sendMessage: (
    msg: { msg: string },
    peer: string,
    type: number,
  ) => Promise<{ message?: { msgId?: number | string } }>;
  acceptFriendRequest: (peer: string) => Promise<unknown>;
};
const transport = {
  session: (account: string): Session | null =>
    zaloPool.getStatus(account) === 'connected' ? zaloPool.getApi(account) : null,
  allowed: (account: string, kind: Request['kind']) =>
    zaloRateLimiter
      .checkLimits(account, kind === 'friend' ? 'friend_action' : 'message')
      .then((r) => r.allowed),
  used: (account: string, kind: Request['kind']) =>
    zaloRateLimiter.recordSend(account, kind === 'friend' ? 'friend_action' : 'message'),
};
async function mayDispatch(tx: Db, r: Request) {
  const org = r.org_id,
    account = r.account_id;
  const thread = await readThread(tx, org, r.conversation_id);
  if (!thread || thread.id !== r.thread_id || thread.botId !== r.bot_id || thread.epoch !== r.epoch)
    return false;
  if (r.mcp_provenance && await authorizeMcpDispatch(r.mcp_provenance)) return false;
  const bot = await loadBot(tx, org, r.bot_id),
    ctx = await contextFor(tx, org, account, r.conversation_id);
  if (
    !bot?.enabled ||
    bot.revision !== r.bot_revision ||
    !r.assistant_revision_id ||
    bot.assistantRevisionId !== r.assistant_revision_id ||
    !ctx ||
    ctx.privacy !== 'sub' ||
    ctx.deleted ||
    ctx.archived ||
    !r.peer_id ||
    !(await workerCanAct(tx, org, bot.principalId, account, thread.override ?? bot.mode))
  )
    return false;
  const mode = thread.override ?? bot.mode;
  if (mode !== r.mode || mode === 'human' || (mode === 'draft' && !r.approved_by)) return false;
  if (r.approved_by && !(await approverCanDispatch(tx, org, r.approved_by, account, r, 'admin'))) return false;
  const labels = bot.config.skipLabels.length ? await labelNames(tx, org, account, ctx.external) : [];
  const inputs = r.trigger_ids.length
    ? await tx.$queryRaw<
        { mentioned: boolean; content: string | null }[]
      >`SELECT m.content,jsonb_exists(coalesce(i.metadata->'mentionIds','[]'),${ctx.uid ?? ''}) OR i.metadata->>'quoteOwner'=${ctx.uid ?? ''} AS mentioned
    FROM chatbot_ingress i JOIN messages m ON m.id=i.message_id AND m.conversation_id=${r.conversation_id}
    WHERE i.org_id=${org} AND i.thread_id=${thread.id} AND i.message_id=ANY(${r.trigger_ids}::text[]) AND NOT m.is_deleted ORDER BY i.seq`
    : [];
  if (inputs.length !== r.trigger_ids.length) return false;
  if (
    r.kind === 'staff' &&
    (!inputs.length ||
      inputs
        .map((i) => i.content)
        .filter(Boolean)
        .join('\n')
        .slice(0, 2400) !== r.question)
  )
    return false;
  const context = {
    accountId: account,
    chatId: ctx.external,
    group: ctx.group,
    mentioned: inputs.some((i) => i.mentioned),
    labels,
    now: new Date(),
    timezone: ctx.timezone,
    enabled: true,
    mode,
    hold: !!thread.holdUntil && thread.holdUntil > new Date(),
  };
  const policy = evaluatePolicy(bot.config, context);
  if (policy.decision === 'silent') return false;
  if (r.kind === 'friend') {
    const f =
      (await tx.$queryRaw`SELECT id FROM friends WHERE org_id=${org} AND zalo_account_id=${account} AND zalo_uid_in_nick=${r.peer_id} AND friendship_status='pending_received'`) as unknown[];
    return r.peer_id === ctx.external && !!friendPolicy(bot.config, context) && !!f.length;
  }
  const contact = bot.config.staffContact;
  if (
    policy.permission !== 'full' ||
    contact?.accountId !== account ||
    contact.chatId !== r.peer_id ||
    r.peer_id === ctx.external
  )
    return false;
  // The human explicitly designated this DM on this account. Never resolve a name or guess a group ID.
  const target =
    (await tx.$queryRaw`SELECT id FROM conversations WHERE org_id=${org} AND zalo_account_id=${account} AND external_thread_id=${r.peer_id}
    AND "threadType"='user' AND NOT is_virtual AND deleted_at IS NULL`) as unknown[];
  return (
    !!target.length && !bot.config.blocked.some((p) => p.accountId === account && p.chatId === r.peer_id)
  );
}
async function recordIntro(tx: Db, r: Request) {
  if (!r.question.trim()) return;
  const messageId = randomUUID(),
    metadata = JSON.stringify({ origin: 'friend_request', requestId: r.id });
  await tx.$executeRaw`INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,content_type,sent_at,metadata)
    VALUES(${messageId},${r.conversation_id},'contact',${r.peer_id},${r.question},'text',now(),${metadata}::jsonb)`;
  if (!staffAnswer(r.question)) {
    const { observeMessage } = await import('./inbound.js');
    await observeMessage(tx, r.org_id, r.conversation_id, messageId, {
      accountId: r.account_id,
      senderUid: r.peer_id!,
      senderName: '',
      threadId: r.peer_id!,
      threadType: 'user',
      content: r.question,
      contentType: 'text',
      msgId: 'friend-request/' + r.id,
      timestamp: Date.now(),
      isSelf: false,
    });
  }
}
export async function dispatchAssistance(org: string, account: string, adapter = transport) {
  if (!runtimeOn()) return false;
  // Expired unanswered requests retain their correlation record. A lost SDK receipt remains unknown.
  await transaction(org, async (tx) => {
    await tx.$executeRaw`UPDATE chatbot_assistance SET status='expired',updated_at=now() WHERE org_id=${org} AND account_id=${account}
      AND expires_at<=now() AND status IN ('notice','queued','proposed','pending')`;
    await tx.$executeRaw`UPDATE chatbot_assistance SET status='unknown',updated_at=now() WHERE org_id=${org} AND account_id=${account}
      AND status='dispatching' AND updated_at<now()-interval '3 minutes'`;
  });
  const session = adapter.session(account);
  if (!sendsOn() || !session) return false;
  const [candidate] = await transaction(
    org,
    (tx) => tx.$queryRaw<Request[]>`SELECT * FROM chatbot_assistance
    WHERE org_id=${org} AND account_id=${account} AND status='queued' AND expires_at>now() ORDER BY created_at,id LIMIT 1`,
  );
  if (!candidate || !(await adapter.allowed(account, candidate.kind))) return false;
  const attempt = randomUUID();
  const result = await transaction(org, async (tx) => {
    await readThread(tx, org, candidate.conversation_id, true);
    const [r] = await tx.$queryRaw<
      Request[]
    >`SELECT * FROM chatbot_assistance WHERE id=${candidate.id} AND org_id=${org} AND status='queued' AND expires_at>now() FOR UPDATE`;
    if (!r) return;
    if (!(await mayDispatch(tx, r))) {
      await tx.$executeRaw`UPDATE chatbot_assistance SET status='cancelled',updated_at=now() WHERE id=${r.id} AND org_id=${org}`;
      return { item: r, cancelled: true };
    }
    if (!sendsOn() || adapter.session(account) !== session) return;
    await tx.$executeRaw`UPDATE chatbot_assistance SET status='dispatching',attempt_id=${attempt},updated_at=now() WHERE org_id=${org} AND id=${r.id}`;
    return { item: r, cancelled: false };
  });
  if (!result) return false;
  const r = result.item;
  if (result.cancelled) {
    await recordMcpJobOutcome(r.mcp_provenance, r.id, 'chatbot_assistance_job', 'denied', 'resource_denied');
    return false;
  }
  let next = 'unknown',
    remote: string | null = null;
  if (!sendsOn() || adapter.session(account) !== session ||
      !await transaction(org, (tx) => mayDispatch(tx, r))) next = 'cancelled';
  else {
    try {
      if (r.kind === 'friend') {
        await session.acceptFriendRequest(r.peer_id!);
        next = 'accepted';
      } else {
        const msg = `Cần hỗ trợ trả lời khách:\n${r.question}\n\nTrả lời bằng “#CRM-${r.id} nội dung trả lời”.`;
        const receipt = await session.sendMessage({ msg }, r.peer_id!, 0);
        remote = receipt?.message?.msgId ? String(receipt.message.msgId) : null;
        next = remote ? 'pending' : 'unknown';
      }
      await adapter.used(account, r.kind);
    } catch {
      /* The SDK could already have acted. Keep unknown; never resend this attempt. */
    }
  }
  await transaction(org, async (tx) => {
    const n =
      await tx.$executeRaw`UPDATE chatbot_assistance SET status=${next},request_remote_id=${remote},updated_at=now()
      WHERE org_id=${org} AND id=${r.id} AND attempt_id=${attempt} AND status='dispatching'`;
    if (n && r.kind === 'friend' && next === 'accepted') await recordIntro(tx, r);
    if (r.run_id && n)
      await tx.$executeRaw`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
      VALUES(${org},${r.run_id},'handoff','staff_dispatch',${next},${JSON.stringify({ requestId: r.id, remoteId: remote })}::jsonb)`;
  });
  await recordMcpJobOutcome(r.mcp_provenance, r.id, 'chatbot_assistance_job',
    next === 'cancelled' ? 'denied' : next === 'unknown' ? 'unknown' : 'success');
  return true;
}

/** A human's confirmed answer is separate evidence from the model's original gap. */
export async function staffReplyAvailable(org: string, runId: string, text: string, approved = false, deliveryId?: string) {
  const [row] = await transaction(
    org,
    (tx) => tx.$queryRaw<
      { id: string; answer: string; content: string | null; revisionId: string | null; assistantId: string }[]
    >`
    SELECT a.id,a.answer,m.content,r.revision_id AS "revisionId",r.assistant_id AS "assistantId"
    FROM chatbot_assistance a JOIN chatbot_runs r ON r.org_id=a.org_id AND r.id=a.run_id
    JOIN chatbot_bots b ON b.id=a.bot_id AND b.org_id=a.org_id AND b.enabled AND NOT b.archived AND b.revision=a.bot_revision
    JOIN conversations c ON c.org_id=a.org_id AND c.zalo_account_id=a.account_id AND c.external_thread_id=a.peer_id
    JOIN messages m ON m.conversation_id=c.id AND m.zalo_msg_id=a.reply_remote_id AND m.sender_uid=a.peer_id AND NOT m.is_deleted
    WHERE a.org_id=${org} AND a.run_id=${runId} AND a.kind='staff' AND a.status='answered' AND r.kind='customer'
      AND r.decision='needs_staff' AND c.deleted_at IS NULL AND NOT c.is_virtual AND c."threadType"='user'
      AND a.expires_at>now() AND b.config->'staffContact'->>'accountId'=a.account_id AND b.config->'staffContact'->>'chatId'=a.peer_id
      AND (a.answer=${text} OR (${approved} AND EXISTS (SELECT 1 FROM chatbot_drafts d WHERE d.org_id=a.org_id
        AND d.run_id=a.run_id AND d.original_text=a.answer AND d.approved_by IS NOT NULL
        AND (d.text=${text} OR EXISTS (SELECT 1 FROM chatbot_deliveries action WHERE action.org_id=d.org_id
          AND action.run_id=d.run_id AND action.id=${deliveryId ?? null} AND action.approved_by=d.approved_by
          AND ((action.action_type='text' AND action.text=${text} AND d.edited_plan->'messages'->>action.position=action.text)
            OR (action.action_type='reaction' AND d.edited_plan->'reaction'->>'kind'=action.reaction_kind
              AND d.edited_plan->'reaction'->>'targetMessageId'=action.target_message_id)))))))`,
  );
  if (!row?.content || !row.revisionId) return false;
  const reply = staffAnswer(row.content);
  if (reply?.id !== row.id || reply.text !== row.answer) return false;
  const { checkAssistantEvidence } = await import('./catalog/service.js');
  const current = await prisma.chatbotAssistant.findFirst({
    where: { id: row.assistantId, orgId: org, archived: false, publishedRevisionId: row.revisionId },
    select: { id: true },
  });
  return !!current && await checkAssistantEvidence(org, row.assistantId, row.revisionId);
}
