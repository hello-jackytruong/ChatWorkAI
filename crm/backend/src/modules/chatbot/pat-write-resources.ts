import { Prisma } from '@prisma/client';
import type { TxClient } from '../../shared/database/prisma-client.js';
import { writeHash, enableBotOperation, publishAssistantOperation,
  type WriteResource } from '../mcp-auth/write-operation-policy.js';
import { accountPermission, actorHasGrants, workerCanAct } from './channel-context.js';
import { assistantMcpToolIds } from './catalog/service.js';
import { loadBot } from './store.js';

export async function lockChatbotPatWrite(tx: TxClient, orgId: string, operation: string, targetId: string) {
  if (operation === publishAssistantOperation) {
    await tx.$queryRaw`SELECT id FROM chatbot_assistants WHERE org_id=${orgId} AND id=${targetId} FOR UPDATE`;
    return;
  }
  const bot = await loadBot(tx, orgId, targetId, true, true);
  if (!bot?.accountIds.length) return;
  await tx.$queryRaw`SELECT id FROM chatbot_assistants WHERE org_id=${orgId} AND id=${bot.assistantId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM zalo_accounts WHERE org_id=${orgId}
    AND id IN (${Prisma.join(bot.accountIds)}) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT g.id FROM zalo_account_access g JOIN zalo_accounts a ON a.id=g.zalo_account_id
    WHERE a.org_id=${orgId} AND a.id IN (${Prisma.join(bot.accountIds)}) ORDER BY g.id FOR UPDATE OF g`;
}

export async function readChatbotPatWrite(tx: TxClient, orgId: string, actorId: string, operation: string,
  targetId: string, payload: Readonly<Record<string, unknown>> | undefined): Promise<WriteResource | undefined> {
  if (operation === publishAssistantOperation) {
    if (!await actorHasGrants(tx, orgId, actorId, [['chatbot_publish', 'access']])) return;
    const [assistant] = await tx.$queryRaw<{
      revision: number; publishedRevisionId: string | null; draft: Record<string, unknown>;
      published: Record<string, unknown> | null; live: boolean;
    }[]>`SELECT a.revision,a.published_revision_id "publishedRevisionId",a.draft,r.payload published,
      EXISTS (SELECT 1 FROM chatbot_bots b WHERE b.org_id=a.org_id AND b.assistant_id=a.id
        AND b.enabled AND NOT b.archived) live
      FROM chatbot_assistants a LEFT JOIN chatbot_assistant_revisions r
        ON r.org_id=a.org_id AND r.assistant_id=a.id AND r.id=a.published_revision_id
      WHERE a.org_id=${orgId} AND a.id=${targetId} AND NOT a.archived`;
    if (!assistant || assistant.live || (payload && payload.expectedRevision !== assistant.revision)) return;
    const tools = assistantMcpToolIds(assistant.draft.toolAllowlist, assistant.draft.mcpToolIds);
    if (tools.length && !await actorHasGrants(tx, orgId, actorId, [['mcp', 'access']])) return;
    const documentIds = assistant.draft.documentIds;
    if (Array.isArray(documentIds) && documentIds.length) {
      if (!await actorHasGrants(tx, orgId, actorId, [['chatbot_knowledge', 'access']])) return;
      const documents = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM chatbot_documents
        WHERE org_id=${orgId} AND id IN (${Prisma.join(documentIds)})
        AND account_id IS NULL AND thread_id IS NULL AND (assistant_id IS NULL OR assistant_id=${targetId})`;
      if (documents.length !== documentIds.length) return;
    }
    return {
      targetIds: [targetId],
      version: writeHash([targetId, assistant]),
    };
  }

  const enable = operation === enableBotOperation;
  const bot = await loadBot(tx, orgId, targetId);
  if (!bot?.accountIds.length || bot.enabled === enable || (payload && payload.expectedRevision !== bot.revision) ||
    (enable && !bot.assistantRevisionId)) return;
  if (!await actorHasGrants(tx, orgId, actorId, [['chatbot', 'edit']]) ||
    (enable && bot.mode === 'auto' && !await actorHasGrants(tx, orgId, actorId, [['chatbot_auto', 'access']]))) return;
  for (const accountId of bot.accountIds)
    if (!await accountPermission(tx, orgId, actorId, accountId, 'admin')) return;
  if (enable && bot.mode !== 'human')
    for (const accountId of bot.accountIds)
      if (!await workerCanAct(tx, orgId, bot.principalId, accountId, bot.mode)) return;
  const accounts = await tx.zaloAccount.findMany({
    where: { orgId, id: { in: bot.accountIds }, archivedAt: null, privacyMode: 'sub' },
    select: { id: true, ownerUserId: true, zaloUid: true }, orderBy: { id: 'asc' },
  });
  if (accounts.length !== bot.accountIds.length) return;
  return {
    targetIds: [targetId],
    accountIds: bot.accountIds,
    version: writeHash([bot, accounts]),
  };
}
