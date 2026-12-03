import type { FastifyRequest } from 'fastify';
import { Prisma } from '@prisma/client';
import { loadCurrentPrincipal } from '../../auth/current-principal.js';
import type { Resource, Action } from '../../rbac/permission-types.js';
import { buildPrivacyContext } from '../../privacy/redact.js';
import { currentActorGrants } from '../channel-context.js';
import { scopedSql, type Db } from '../store.js';
import { check, field, found, rows, sql } from './db.js';

export type KnowledgeScope = {
  orgId: string;
  assistantId?: string | null;
  accountId?: string | null;
  threadId?: string | null;
  originalThreadId?: string | null;
  documentIds?: string[] | null;
  versionIds?: string[];
  lessonVersions?: { id: string; revision: number }[];
};
export type Viewer = {
  orgId: string;
  userId: string;
  manager: boolean;
  canReadConversations: boolean;
  canApprove: boolean;
  canReadKnowledge: boolean;
  canUseMcp: boolean;
  canManageMcp: boolean;
  canManageBots: boolean;
  unlocked: boolean;
  patNickScope?: readonly string[];
};
export function chatbotPatNickScope(req: FastifyRequest) {
  return req.mcpProvenance?.source === 'pat' ? req.mcpPatNickScope ?? [] : undefined;
}
export async function viewer(req: FastifyRequest, ...grants: ReadonlyArray<readonly [Resource, Action]>): Promise<Viewer> {
  const user = req.user!;
  const principal = await loadCurrentPrincipal(user, user.typ === 'access');
  check(principal, 'Phiên đã hết hạn hoặc tài khoản đã bị khoá.', 401);
  const { orgId, id: userId } = principal;
  const privacy = await buildPrivacyContext(req);
  const actor = await actorViewer(orgId, userId, privacy.privacyUnlocked, ...grants);
  return { ...actor, patNickScope: chatbotPatNickScope(req) };
}
export async function actorViewer(
  orgId: string, userId: string, unlocked: boolean,
  ...grants: ReadonlyArray<readonly [Resource, Action]>
): Promise<Viewer> {
  const has = await currentActorGrants(scopedSql, orgId, userId);
  check(has && grants.every(([resource, action]) => has(resource, action)), 'Không có quyền truy cập.', 403);
  const creatingKnowledge = grants.some(([resource, action]) => resource === 'chatbot_knowledge' && action === 'create');
  return {
    orgId, userId,
    manager: creatingKnowledge || has('chatbot_knowledge', 'edit') || has('chatbot_publish', 'access'),
    canReadConversations: has('conversation', 'access'),
    canApprove: has('chatbot_approval', 'access') && has('conversation', 'edit'),
    canReadKnowledge: has('chatbot_knowledge', 'access'),
    canUseMcp: has('mcp', 'access'),
    canManageMcp: has('mcp', 'edit'),
    canManageBots: has('chatbot', 'edit'),
    unlocked,
  };
}
export function manage(v: Viewer) {
  check(v.manager, 'Cần quyền chỉnh sửa cấu hình.', 403);
}
export function readableAccount(v: Viewer) {
  return sql`${v.canReadConversations} AND a.org_id=${v.orgId} AND a.archived_at IS NULL
    ${v.patNickScope === undefined ? Prisma.empty : sql`AND a.id=ANY(${v.patNickScope}::text[]) AND a.privacy_mode='sub'`}
    AND (a.privacy_mode='sub' OR (a.privacy_mode='main' AND a.owner_user_id=${v.userId} AND ${v.unlocked}))
    AND (a.owner_user_id=${v.userId} OR EXISTS(SELECT 1 FROM zalo_account_access acl
      WHERE acl.zalo_account_id=a.id AND acl.user_id=${v.userId} AND acl.permission IN ('read','chat','admin')))`;
}
/** All catalog rows with access scopes are aliased 'd'. */
export function access(v: Viewer) {
  return sql`d.org_id=${v.orgId} AND (d.account_id IS NULL OR EXISTS(SELECT 1 FROM zalo_accounts a WHERE a.id=d.account_id AND ${readableAccount(v)}))`;
}
const activeThread = sql`(d.thread_id IS NULL OR EXISTS(SELECT 1 FROM conversations c WHERE c.org_id=d.org_id
  AND c.zalo_account_id=d.account_id AND c.id=d.thread_id AND c.deleted_at IS NULL AND NOT c.is_virtual))`;
export function documentAccess(v: Viewer) {
  return sql`${access(v)} AND ${activeThread}`;
}
export function contextScope(s: KnowledgeScope) {
  return sql`d.org_id=${s.orgId} AND ${activeThread} AND (d.account_id IS NULL OR EXISTS(SELECT 1 FROM zalo_accounts a WHERE a.org_id=d.org_id AND a.id=d.account_id AND a.archived_at IS NULL)) AND (d.assistant_id IS NULL OR d.assistant_id=${s.assistantId ?? null})
    AND (d.account_id IS NULL OR d.account_id=${s.accountId ?? null}) AND (d.thread_id IS NULL OR (d.thread_id=${s.threadId ?? null} AND (d.original_thread_id IS NULL OR d.original_thread_id=${s.originalThreadId ?? null})))`;
}
export async function verifyScope(v: Viewer, body: Record<string, unknown>, tx?: Pick<Db, '$queryRaw'>) {
  const assistantId = field(body.assistantId, 160) || null,
    threadId = field(body.threadId, 160) || null;
  let accountId = field(body.accountId, 160) || null;
  if (threadId) {
    const c = found(
      (
        await rows<{ account: string }>(
          sql`SELECT zalo_account_id AS account FROM conversations WHERE id=${threadId} AND org_id=${v.orgId} AND deleted_at IS NULL AND NOT is_virtual`,
          tx,
        )
      )[0],
    );
    check(!accountId || accountId === c.account, 'Hội thoại thuộc nick khác.');
    accountId = c.account;
  }
  if (accountId)
    found(
      (
        await rows(
          sql`SELECT a.id FROM zalo_accounts a WHERE a.id=${accountId} AND ${readableAccount(v)}`,
          tx,
        )
      )[0],
    );
  if (assistantId)
    found(
      (
        await rows(
          sql`SELECT id FROM chatbot_assistants WHERE org_id=${v.orgId} AND id=${assistantId} AND NOT archived`,
          tx,
        )
      )[0],
    );
  return { assistantId, threadId, accountId };
}
