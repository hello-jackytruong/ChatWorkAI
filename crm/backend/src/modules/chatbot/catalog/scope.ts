import type { FastifyRequest } from 'fastify';
import { buildPrivacyContext } from '../../privacy/redact.js';
import { userHasGrant } from '../../rbac/permission-group-service.js';
import { check, field, found, rows, sql, type Tx } from './db.js';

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
  allAccounts: boolean;
  unlocked: boolean;
};
export async function viewer(req: FastifyRequest): Promise<Viewer> {
  const { orgId, id: userId } = req.user!;
  const privacy = await buildPrivacyContext(req);
  return actorViewer(orgId, userId, privacy.privacyUnlocked);
}
export async function actorViewer(orgId: string, userId: string, unlocked: boolean): Promise<Viewer> {
  const [manager, user] = await Promise.all([
    userHasGrant(userId, 'settings', 'edit'),
    rows<{ role: string }>(sql`SELECT role FROM users WHERE org_id=${orgId} AND id=${userId} AND is_active`),
  ]);
  found(user[0]);
  check(manager || (await userHasGrant(userId, 'conversation', 'access')), 'Không có quyền truy cập.', 403);
  return {
    orgId,
    userId,
    manager,
    allAccounts: ['owner', 'admin'].includes(user[0].role),
    unlocked,
  };
}
export function manage(v: Viewer) {
  check(v.manager, 'Cần quyền chỉnh sửa cấu hình.', 403);
}
function readableAccount(v: Viewer) {
  return sql`a.org_id=${v.orgId} AND a.archived_at IS NULL
    AND (a.privacy_mode='sub' OR (a.privacy_mode='main' AND a.owner_user_id=${v.userId} AND ${v.unlocked}))
    AND (${v.allAccounts} OR a.owner_user_id=${v.userId} OR EXISTS(SELECT 1 FROM zalo_account_access acl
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
export async function verifyScope(v: Viewer, body: Record<string, unknown>, tx?: Tx) {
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
