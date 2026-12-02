import { confirmMcpEffect } from './mcp-confirmation.js';
import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { viewer, access, verifyScope } from './catalog/scope.js';
import { check, field, found, page, rows, sql } from './catalog/db.js';
import { approvalSession, approverCanDispatch } from './channel-context.js';
import { staffAnswer } from './assistance.js';
import { readThread, sendsOn, transaction } from './store.js';
type AssistanceSource = {
  id: string;
  kind: string;
  status: string;
  question: string;
  answer: string | null;
  triggerCount: number;
  messages: (string | null)[];
  staffMessage: string | null;
  introduction: string | null;
  canApprove: boolean;
};

const liveConversation = sql`JOIN conversations c ON c.id=d.conversation_id AND c.org_id=d.org_id
  AND c.zalo_account_id=d.account_id AND c.deleted_at IS NULL AND NOT c.is_virtual`;
const sourceColumns = sql`cardinality(d.trigger_ids) AS "triggerCount",
  ARRAY(SELECT left(m.content,2400) FROM unnest(d.trigger_ids) WITH ORDINALITY AS t(id,pos)
    JOIN messages m ON m.id=t.id AND m.conversation_id=d.conversation_id AND NOT m.is_deleted ORDER BY t.pos) AS messages,
  (SELECT m.content FROM conversations sc JOIN messages m ON m.conversation_id=sc.id
    WHERE d.kind='staff' AND d.answer IS NOT NULL AND sc.org_id=d.org_id AND sc.zalo_account_id=d.account_id
      AND sc.external_thread_id=d.peer_id AND sc."threadType"='user' AND NOT sc.is_virtual AND sc.deleted_at IS NULL
      AND m.zalo_msg_id=d.reply_remote_id AND m.sender_uid=d.peer_id AND NOT m.is_deleted LIMIT 1) AS "staffMessage",
  (SELECT m.content FROM messages m WHERE d.kind='friend' AND d.status='accepted' AND m.conversation_id=d.conversation_id
    AND m.metadata->>'origin'='friend_request' AND m.metadata->>'requestId'=d.id AND NOT m.is_deleted LIMIT 1) AS introduction`;

function visibleAssistance(row: AssistanceSource) {
  const { triggerCount, messages, staffMessage, introduction, ...item } = row;
  const questionAvailable =
    row.kind === 'friend'
      ? row.status !== 'accepted' || row.question === introduction
      : triggerCount > 0 &&
        messages.length === triggerCount &&
        messages.filter(Boolean).join('\n').slice(0, 2400) === row.question;
  const message = staffMessage && staffAnswer(staffMessage);
  return {
    ...item,
    question: questionAvailable ? row.question : null,
    answer:
      questionAvailable && message && message.id === row.id && message.text === row.answer
        ? row.answer
        : null,
    canApprove: questionAvailable && row.canApprove,
  };
}

export function registerAssistanceRoutes(app: FastifyInstance) {
  const path = '/api/v1/chatbot/assistance';
  app.get(path, { preHandler: requireGrant('chatbot_history', 'access') }, async (req) => {
    const v = await viewer(req, ['chatbot_history', 'access']),
      q = req.query as Record<string, unknown>;
    const account = field(q.accountId, 160),
      conversation = field(q.conversationId, 160);
    if (account || conversation) await verifyScope(v, { accountId: account, threadId: conversation });
    const items =
      await rows<AssistanceSource>(sql`SELECT ${sourceColumns},d.id,d.kind,d.account_id AS "accountId",d.conversation_id AS "conversationId",
      d.run_id AS "runId",d.peer_id AS "peerId",d.status,d.question,d.answer,d.created_at AS "createdAt",d.expires_at AS "expiresAt",
      (d.status='proposed' AND d.expires_at>now() AND ${sendsOn()} AND ${v.canApprove}
        AND EXISTS (SELECT 1 FROM chatbot_bots b JOIN chatbot_assistants ast ON ast.org_id=b.org_id AND ast.id=b.assistant_id
          WHERE b.org_id=d.org_id AND b.id=d.bot_id AND b.enabled AND NOT b.archived AND b.revision=d.bot_revision
            AND NOT ast.archived AND ast.published_revision_id=d.assistant_revision_id)
        AND EXISTS(SELECT 1 FROM zalo_accounts a WHERE a.id=d.account_id AND a.org_id=d.org_id AND (
        a.owner_user_id=${v.userId} OR EXISTS(SELECT 1 FROM zalo_account_access g WHERE g.zalo_account_id=a.id AND g.user_id=${v.userId} AND g.permission='admin')))) AS "canApprove"
      FROM chatbot_assistance d ${liveConversation} WHERE ${access(v)}
        ${account ? sql`AND d.account_id=${account}` : Prisma.empty} ${conversation ? sql`AND d.conversation_id=${conversation}` : Prisma.empty}
      ORDER BY d.created_at DESC,d.id ${page(q)}`);
    return { items: items.map(visibleAssistance) };
  });
  app.post(path + '/:id/approve', {
    preHandler: [requireGrant('chatbot_history', 'access'), requireGrant('chatbot_approval', 'access'),
      requireGrant('conversation', 'edit')],
  }, async (req) => {
    confirmMcpEffect(req, (req.body as { confirmSend?: unknown })?.confirmSend);
    const v = await viewer(req, ['chatbot_approval', 'access']),
      account = field((req.body as { accountId?: string })?.accountId, 160, true);
    const id = field((req.params as { id: string }).id, 160, true);
    await verifyScope(v, { accountId: account });
    const approval = approvalSession(req.user!);
    return transaction(v.orgId, async (tx) => {
      check(
        await approverCanDispatch(tx, v.orgId, v.userId, account, {
          approval_session_id: approval.sessionId, approval_token_version: approval.tokenVersion,
        }, 'admin'),
        'Không có quyền duyệt thao tác cho nick này.',
        403,
      );
      check(sendsOn(), 'Chưa bật tác động qua Zalo.', 409);
      const [r] = await tx.$queryRaw<
        (AssistanceSource & { conversation: string; epoch: number; bot: string; thread: string })[]
      >(sql`
        SELECT ${sourceColumns},d.kind,d.id,d.question,d.answer,d.status,true AS "canApprove",d.conversation_id AS conversation,d.epoch,d.bot_id AS bot,d.thread_id AS thread FROM chatbot_assistance d ${liveConversation}
        WHERE d.org_id=${v.orgId} AND d.account_id=${account} AND d.id=${id} AND d.status='proposed' AND d.expires_at>now()`);
      found(r);
      check(visibleAssistance(r).canApprove, 'Nguồn của yêu cầu đã thay đổi.', 409);
      const t = await readThread(tx, v.orgId, r.conversation, true);
      check(
        t &&
          t.id === r.thread &&
          t.epoch === r.epoch &&
          t.botId === r.bot &&
          (!t.holdUntil || t.holdUntil <= new Date()),
        'Lượt này đã thay đổi.',
        409,
      );
      const n =
        await tx.$executeRaw`UPDATE chatbot_assistance d SET approved_by=${v.userId},approval_session_id=${approval.sessionId},
          approval_token_version=${approval.tokenVersion},status='queued',updated_at=now(),
          mcp_provenance=${req.mcpProvenance ? JSON.stringify(req.mcpProvenance) : null}::jsonb
        FROM chatbot_bots b JOIN chatbot_assistants a ON a.org_id=b.org_id AND a.id=b.assistant_id AND NOT a.archived
        WHERE b.id=d.bot_id AND b.org_id=d.org_id AND b.enabled AND NOT b.archived AND b.revision=d.bot_revision
          AND a.published_revision_id=d.assistant_revision_id
          AND coalesce(${t.override}::text,b.mode)=d.mode AND d.org_id=${v.orgId} AND d.account_id=${account} AND d.id=${id}
          AND d.status='proposed' AND d.expires_at>now()`;
      check(n, 'Lượt này đã thay đổi.', 409);
      return { id, status: 'queued', ...(req.mcpProvenance && { operationId: id }) };
    });
  });
}
