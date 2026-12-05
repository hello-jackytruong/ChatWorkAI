import { chatbotSchemaReady } from './schema-readiness.js';
import { Prisma } from '@prisma/client';
import { prisma, tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { isChatbotEnabled as runtimeOn } from '../../config/features.js';
import { assistantPolicy, BotError, parseConfig, type AssistantResources, type BotConfig, type Mode } from './policy.js';

export interface Db {
  $queryRaw<T = unknown>(query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]): Promise<T>;
  $executeRaw(query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]): Promise<number>;
}
// Keep repository operations on the current tenant transaction when one is open.
export const scopedSql: Db = {
  $queryRaw: <T>(query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) =>
    tenantTransaction((tx) => tx.$queryRaw<T>(query, ...values)),
  $executeRaw: (query, ...values) => tenantTransaction((tx) => tx.$executeRaw(query, ...values)),
};
export type Bot = {
  id: string;
  orgId: string;
  assistantId: string;
  name: string;
  avatar: string | null;
  enabled: boolean;
  mode: Mode;
  revision: number;
  config: BotConfig;
  accountIds: string[];
  principalId: string;
  enabledAt: Date | null;
  assistantRevisionId?: string | null;
  customerProfiles?: boolean;
};
export type Thread = {
  id: string;
  orgId: string;
  accountId: string;
  conversationId: string;
  externalId: string;
  epoch: number;
  override: Mode | null;
  holdUntil: Date | null;
  holdKind: string | null;
  claim: string | null;
  botId: string;
};
export { runtimeOn };
export { isChatbotLiveSendEnabled as sendsOn } from '../../config/features.js';
export const transaction = <T>(orgId: string, fn: (tx: Db) => Promise<T>) =>
  withTenant(orgId, () => tenantTransaction(fn));
export function missing(): never {
  throw new BotError('Không tìm thấy trong phạm vi truy cập.', 404);
}
export function stale(): never {
  throw new BotError('Dữ liệu đã thay đổi. Hãy mở lại lượt mới nhất.', 409);
}
export function inaccessible(): never {
  throw new BotError('Bạn không có quyền thực hiện thao tác này.', 403);
}
const botSelect = (includeAssistant = false) => Prisma.sql`SELECT b.id,b.org_id AS "orgId",b.assistant_id AS "assistantId",b.name,b.avatar,b.enabled,b.mode,b.config,b.revision,
    b.principal_id AS "principalId", b.enabled_at AS "enabledAt",
    ARRAY(SELECT account_id FROM chatbot_bindings WHERE bot_id=b.id AND org_id=b.org_id ORDER BY account_id) AS "accountIds"
    ${includeAssistant ? Prisma.sql`,r.id AS "assistantRevisionId",jsonb_build_object(
      'permission',r.payload->'permission','documentIds',r.payload->'documentIds',
      'mcpToolIds',r.payload->'mcpToolIds','toolAllowlist',r.payload->'toolAllowlist',
      'customerProfiles',r.payload->'customerProfiles') AS resources` : Prisma.empty}
    FROM chatbot_bots b
    ${includeAssistant ? Prisma.sql`LEFT JOIN chatbot_assistants a ON a.org_id=b.org_id AND a.id=b.assistant_id AND NOT a.archived
      LEFT JOIN chatbot_assistant_revisions r ON r.org_id=a.org_id AND r.id=a.published_revision_id` : Prisma.empty}`;
export async function loadBot(db: Db, org: string, id: string, lock = false, forEditing = false) {
  const [bot] = await db.$queryRaw<
    (Bot & { resources?: AssistantResources & { customerProfiles?: boolean } })[]
  >`${botSelect(!forEditing)} WHERE b.id=${id} AND b.org_id=${org} AND NOT b.archived ${lock ? Prisma.sql`FOR UPDATE OF b` : Prisma.empty}`;
  if (!bot) return undefined;
  const { resources, ...row } = bot;
  return { ...row, customerProfiles: resources?.customerProfiles === true, config: assistantPolicy(parseConfig(bot.config), resources) };
}
export async function listBots(db: Db, org: string, accountIds: string[], requireBinding = false) {
  if (!accountIds.length) return [];
  const rows = await db.$queryRaw<Bot[]>`${botSelect()} WHERE b.org_id=${org} AND NOT b.archived
    ${requireBinding ? Prisma.sql`AND EXISTS(SELECT 1 FROM chatbot_bindings bound WHERE bound.org_id=b.org_id AND bound.bot_id=b.id)` : Prisma.empty}
    AND NOT EXISTS(SELECT 1 FROM chatbot_bindings excluded WHERE excluded.org_id=b.org_id AND excluded.bot_id=b.id
      AND excluded.account_id NOT IN (${Prisma.join(accountIds)})) ORDER BY b.updated_at DESC,b.id`;
  return rows.map((bot) => ({ ...bot, config: parseConfig(bot.config) }));
}
type RoutingPeer = { chatId: string; group: boolean };

function winningBinding(org: string | Prisma.Sql, account: string | Prisma.Sql, chatId: string | Prisma.Sql | null, group: boolean | Prisma.Sql) {
  const specific = Prisma.sql`b.config @> jsonb_build_object(
    CASE WHEN ${group} THEN 'groups' ELSE 'people' END,
    jsonb_build_array(jsonb_build_object('accountId', ${account}::text, 'chatId', ${chatId}::text))
  )`;
  const broad = Prisma.sql`CASE WHEN ${group} THEN b.config->>'audience' = 'all'
    ELSE coalesce(b.config->>'audience', 'nhom') <> 'chon' END`;
  return Prisma.sql`SELECT b.id FROM chatbot_bindings x JOIN chatbot_bots b ON b.org_id=x.org_id AND b.id=x.bot_id
    WHERE x.org_id=${org} AND x.account_id=${account} AND NOT b.archived
      AND (${chatId}::text IS NULL OR coalesce((b.config->>'defaultForNick')::boolean,true) OR ${specific})
    ORDER BY b.enabled DESC, (${specific}) DESC, (CASE WHEN ${specific} THEN true ELSE ${broad} END) DESC NULLS LAST,
      coalesce((b.config->>'routingPriority')::int,0) DESC, b.id LIMIT 1`;
}

export async function binding(db: Db, org: string, account: string, peer?: RoutingPeer) {
  const [row] = await db.$queryRaw<{ id: string }[]>(winningBinding(org, account, peer?.chatId ?? null, peer?.group ?? false));
  return row ? loadBot(db, org, row.id) : undefined;
}
export async function threadFor(
  db: Db,
  org: string,
  account: string,
  conversation: string,
  external: string,
) {
  const [created] = await db.$queryRaw<
    { id: string }[]
  >`INSERT INTO chatbot_threads(org_id,account_id,conversation_id,external_id)
    VALUES(${org},${account},${conversation},${external})
    ON CONFLICT DO NOTHING RETURNING id`;
  if (created) return created.id;
  const [thread] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM chatbot_threads
    WHERE org_id=${org} AND account_id=${account} AND conversation_id=${conversation} AND redirect_id IS NULL`;
  if (!thread) missing();
  return thread.id;
}
export async function readThread(db: Db, org: string, conversation: string, lock = false) {
  const [row] = await db.$queryRaw<
    Thread[]
  >`SELECT t.id,t.org_id AS "orgId",t.account_id AS "accountId",t.conversation_id AS "conversationId",
    t.external_id AS "externalId",t.epoch,t.mode_override AS override,t.hold_until AS "holdUntil",t.hold_kind AS "holdKind",t.claim,b.id AS "botId"
    FROM chatbot_threads t JOIN conversations c ON c.id=t.conversation_id AND c.org_id=t.org_id
    CROSS JOIN LATERAL (${winningBinding(Prisma.sql`t.org_id`, Prisma.sql`t.account_id`,
      Prisma.sql`t.external_id`, Prisma.sql`(c."threadType"='group')`)}) b
    WHERE t.org_id=${org} AND t.conversation_id=${conversation} AND t.redirect_id IS NULL ${lock ? Prisma.sql`FOR UPDATE OF t` : Prisma.empty}`;
  return row;
}
export async function invalidate(db: Db, org: string, threadId: string) {
  await db.$executeRaw`UPDATE chatbot_drafts SET status='stale',revision=revision+1 WHERE org_id=${org} AND thread_id=${threadId} AND status='draft'`;
  await db.$executeRaw`UPDATE chatbot_deliveries SET status='cancelled',reason='superseded',updated_at=now() WHERE org_id=${org}
    AND chat_thread_id=${threadId} AND status='queued'`;
}
export async function humanAction(
  db: Db,
  thread: Thread,
  kind: 'compose' | 'manual' | 'observed_manual' | 'takeover',
  minutes: number,
  userId: string | null,
) {
  if (kind === 'compose' || kind === 'manual') {
    const [open] = await db.$queryRaw<
      { id: string }[]
    >`SELECT id FROM chatbot_deliveries WHERE org_id=${thread.orgId}
      AND chat_thread_id=${thread.id}
      AND (status='unknown' OR (status='dispatching' AND (action_type IN ('text','reaction') OR call_started_at IS NOT NULL))) LIMIT 1`;
    if (open) throw new BotError('Một lượt gửi đang chờ đối soát.', 409);
  }
  await invalidate(db, thread.orgId, thread.id);
  await db.$executeRaw`UPDATE chatbot_threads SET epoch=epoch+1, claim=NULL,lease_until=NULL,
    hold_until=now()+make_interval(secs=>${minutes * 60}::int),hold_kind=${kind === 'observed_manual' ? 'manual' : kind},hold_owner=${userId},
    ready_at=CASE WHEN ready_at IS NULL THEN NULL ELSE greatest(ready_at,now()+make_interval(secs=>${minutes * 60}::int)) END
    WHERE id=${thread.id} AND org_id=${thread.orgId}`;
  if (kind !== 'compose')
    await db.$executeRaw`UPDATE chatbot_ingress SET covered=true WHERE thread_id=${thread.id} AND org_id=${thread.orgId} AND NOT covered`;
}
export async function beforeManualSend(
  org: string,
  conversationId: string,
  userId: string | null,
  clientKey?: string | null,
  beforePersist?: (tx: TxClient) => Promise<void>,
) {
  if (!runtimeOn()) return false;
  return withTenant(org, () => tenantTransaction(async (tx) => {
    if (!(await chatbotSchemaReady(tx))) return false;
    let thread = await readThread(tx, org, conversationId, true);
    let initializedThread = false;
    if (!thread) {
      const [c] = await tx.$queryRaw<
        { account: string; external: string }[]
      >`SELECT c.zalo_account_id AS account,c.external_thread_id AS external
        FROM conversations c JOIN chatbot_bindings b ON b.org_id=c.org_id AND b.account_id=c.zalo_account_id
        JOIN chatbot_bots bot ON bot.org_id=b.org_id AND bot.id=b.bot_id AND bot.enabled AND NOT bot.archived
        WHERE c.id=${conversationId} AND c.org_id=${org} AND NOT c.is_virtual AND c.deleted_at IS NULL AND c.external_thread_id IS NOT NULL`;
      if (!c) return false;
      await threadFor(tx, org, c.account, conversationId, c.external);
      thread = await readThread(tx, org, conversationId, true);
      initializedThread = true;
      await beforePersist?.(tx);
    }
    if (!thread) return false;
    const bot = await loadBot(tx, org, thread.botId);
    if (!bot?.enabled) return false;
    if (!initializedThread) await beforePersist?.(tx);
    if (clientKey) {
      const count =
        await tx.$executeRaw`INSERT INTO chatbot_manual_sends(org_id,thread_id,client_key) VALUES(${org},${thread.id},${clientKey}) ON CONFLICT DO NOTHING`;
      if (!count) throw new BotError('Lượt gửi này đã được tiếp nhận. Đang chờ đối soát.', 409);
    }
    await humanAction(tx, thread, 'manual', bot.config.holdMinutes ?? 10, userId);
    return true;
  }));
}

export async function beforeExternalSend(
  org: string,
  account: string,
  external: string,
  user: string | null,
  beforePersist?: (tx: TxClient) => Promise<void>,
) {
  if (!runtimeOn()) return;
  const row = await prisma.conversation.findFirst({
    where: { orgId: org, zaloAccountId: account, externalThreadId: external },
    select: { id: true },
  });
  if (row) await beforeManualSend(org, row.id, user, undefined, beforePersist);
}
