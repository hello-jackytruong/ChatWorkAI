import { botTools } from './connected-tools.js';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest, FastifyInstance } from 'fastify';
import { isChatbotMcpWritesEnabled } from '../../../config/features.js';
import { prisma, tenantTransaction } from '../../../shared/database/prisma-client.js';
import { hasZaloAccess } from '../../zalo/zalo-access-middleware.js';
import { assertContactEditable } from '../../contacts/contact-scope.js';
import { userHasGrant } from '../../rbac/permission-group-service.js';
import { check, found, sql } from '../catalog/db.js';
import { viewer } from '../catalog/scope.js';
import { authorizeMcpDispatch } from '../../mcp-auth/workspace-policy.js';
import { issueCredential, restSecrets } from '../../mcp-auth/credential.js';
import { getAssistantRevision } from '../catalog/service.js';
import { workerCanAct } from '../channel-context.js';
import { loadBot, readThread, scopedSql } from '../store.js';

import { authorizedRun, runEvidenceAvailable } from './history.js';
import { validArgs, visibleTools } from './tools.js';

type Operation = {
  id: string;
  tool: string;
  status: string;
  detail: Record<string, string>;
  contactId: string;
};
export async function approveOperation(
  app: FastifyInstance,
  req: FastifyRequest,
  runId: string,
  opId: string,
  body: Record<string, unknown>,
) {
  const v = await viewer(req, ['chatbot_approval', 'access']),
    r = await authorizedRun(v, runId);
  check(await userHasGrant(v.userId, 'chatbot_history', 'access'), 'Không có quyền xem lịch sử.', 403);
  check(body.confirm === true && typeof body.expected === 'object', 'Xác nhận riêng nội dung tác động này.');
  check(
    r.kind === 'customer' &&
      r.mode === 'draft' &&
      r.threadId &&
      r.accountId &&
      r.botId &&
      r.revisionId &&
      r.decision === 'reply',
    'Lượt này không có tác động CRM có thể duyệt.',
    409,
  );
  check(isChatbotMcpWritesEnabled(), 'Thao tác ghi CRM đang tắt.', 409);
  const actor = await prisma.user.findFirstOrThrow({
    where: { orgId: v.orgId, id: v.userId, isActive: true },
    select: { role: true, email: true },
  });
  check(
    (await userHasGrant(v.userId, 'contact', 'edit')) &&
      (await hasZaloAccess({
        userId: v.userId,
        orgId: v.orgId,
        role: actor.role,
        zaloAccountId: r.accountId,
        minPermission: 'chat',
      })),
    'Không có quyền chỉnh sửa CRM.',
    403,
  );
  check(await runEvidenceAvailable(v.orgId, r.id), 'Nguồn dữ liệu đã thay đổi.', 409);
  const rev = await getAssistantRevision(v.orgId, r.assistantId, r.revisionId);
  const chat = r.threadId,
    botId = r.botId,
    account = r.accountId;
  const c = found(
    await prisma.conversation.findFirst({
      where: {
        id: chat,
        orgId: v.orgId,
        zaloAccountId: account,
        deletedAt: null,
        threadType: 'user',
        isVirtual: false,
        zaloAccount: { archivedAt: null, privacyMode: 'sub' },
      },
      select: { contactId: true },
    }),
  );
  check(c.contactId, 'Không có quyền sửa khách hàng.', 403);
  await assertContactEditable({
    orgId: v.orgId, userId: v.userId, legacyRole: actor.role, contactId: c.contactId,
  });
  const contact = c.contactId;
  const action = await tenantTransaction(async (tx) => {
    const thread = await readThread(tx, v.orgId, chat, true),
      bot = await loadBot(tx, v.orgId, botId, true);
    check(
      thread &&
        bot?.enabled &&
        thread.botId === botId &&
        bot.revision === r.botRevision &&
        bot.assistantId === r.assistantId &&
        (thread.override ?? bot.mode) === 'draft' &&
        await workerCanAct(tx, v.orgId, bot.principalId, account, 'draft') &&
        (!thread.holdUntil || thread.holdUntil <= new Date()),
      'Bot hoặc hội thoại đã đổi.',
      409,
    );
    const [draft] = await tx.$queryRaw<
      { epoch: number; status: string }[]
    >`SELECT epoch,status FROM chatbot_drafts WHERE org_id=${v.orgId} AND run_id=${r.id}`;
    check(
      draft?.epoch === thread.epoch && ['draft', 'approved'].includes(draft.status),
      'Bản nháp đã hết hiệu lực.',
      409,
    );
    const op = found(
      (
        await tx.$queryRaw<
          Operation[]
        >`SELECT id,tool,status,detail,contact_id "contactId" FROM chatbot_operations
      WHERE org_id=${v.orgId} AND id=${opId} AND run_id=${r.id} FOR UPDATE`
      )[0],
    );
    check(
      op.status === 'proposed' &&
        op.contactId === contact &&
        validArgs(op.tool, op.detail) &&
        isDeepStrictEqual(op.detail, body.expected),
      'Đề nghị này đã thay đổi hoặc đã được xử lý.',
      409,
    );
    check(
      visibleTools(r.permission, botTools(bot.config, rev.toolAllowlist), ['add_contact_note', 'create_appointment']).includes(
        op.tool,
      ),
      'Công cụ không được phép.',
      403,
    );
    if (op.tool === 'create_appointment') {
      check(await userHasGrant(v.userId, 'appointment', 'create'), 'Không có quyền tạo lịch hẹn.', 403);
    }
    const denial = await authorizeMcpDispatch(req.mcpProvenance ??
      { orgId: v.orgId, actorId: bot.principalId, source: 'worker' });
    check(!denial, 'MCP không còn khả dụng cho thao tác này.', 403);
    await tx.$executeRaw`UPDATE chatbot_operations SET status='dispatching',approved_by=${v.userId} WHERE org_id=${v.orgId} AND id=${opId}`;
    return op;
  });
  let status = 'unknown';
  try {
    const current = await readThread(scopedSql, v.orgId, chat);
    const currentBot = await loadBot(scopedSql, v.orgId, botId);
    const stillAllowed = async () => {
      try {
        await viewer(req, ['chatbot_approval', 'access']);
        const currentRole = await prisma.user.findFirstOrThrow({
          where: { id: v.userId, orgId: v.orgId, isActive: true }, select: { role: true },
        });
        await assertContactEditable({ orgId: v.orgId, userId: v.userId, legacyRole: currentRole.role, contactId: contact });
        return await userHasGrant(v.userId, 'chatbot_history', 'access') &&
          (action.tool !== 'create_appointment' || await userHasGrant(v.userId, 'appointment', 'create')) &&
          await hasZaloAccess({ userId: v.userId, orgId: v.orgId, role: currentRole.role, zaloAccountId: account, minPermission: 'chat' });
      } catch {
        return false;
      }
    };
    if (
      !isChatbotMcpWritesEnabled() ||
      !currentBot?.enabled ||
      currentBot.revision !== r.botRevision ||
      !current ||
      current.botId !== botId ||
      (current.override ?? currentBot.mode) !== 'draft' ||
      !await workerCanAct(scopedSql, v.orgId, currentBot.principalId, account, 'draft') ||
      !await stillAllowed() ||
      (current.holdUntil && current.holdUntil > new Date()) ||
      !(await runEvidenceAvailable(v.orgId, runId))
    )
      status = 'denied';
    else {
      const note = action.tool === 'add_contact_note';
      const url = note ? '/api/v1/contacts/' + encodeURIComponent(contact) + '/notes' : '/api/v1/appointments';
      const provenance = req.mcpProvenance;
      const headers: Record<string, string> = {};
      if (req.headers.cookie) headers.cookie = req.headers.cookie;
      if (provenance) {
        const source = provenance.source === 'stdio' ? 'stdio' : provenance.source === 'worker' ? 'worker' : 'human';
        const token = issueCredential(restSecrets.key, {
          id: v.userId, orgId: v.orgId, role: actor.role, email: actor.email ?? '',
          tv: req.user.tv!, sid: req.user.sid,
        }, { method: 'POST', url }, source, 'chatbot-approval', {
          connectionId: provenance.connectionId, generation: provenance.generation,
        });
        if (source === 'stdio') headers.authorization = 'McpStdio ' + token;
        else {
          headers['x-zalocrm-mcp-credential'] = token;
          headers['x-zalocrm-mcp-bridge'] = restSecrets.peer;
        }
      } else if (req.headers.authorization) headers.authorization = req.headers.authorization;
      const result = await app.inject({
        method: 'POST', url, headers,
        payload: note ? { body: action.detail.body } : { ...action.detail, contactId: contact },
      });
      if (result.statusCode >= 200 && result.statusCode < 300) status = 'ok';
      else if (result.statusCode >= 400 && result.statusCode < 500) status = 'denied';
    }
  } finally {
    await tenantTransaction(
      (tx) =>
        tx.$executeRaw`UPDATE chatbot_operations SET status=${status} WHERE org_id=${v.orgId} AND id=${opId} AND status='dispatching'`,
    );
  }
  return { id: opId, status };
}
