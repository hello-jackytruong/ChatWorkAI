import { hasGrant, type Action, type GrantsJson, type Resource } from '../rbac/permission-types.js';
import type { Mode } from './policy.js';
import type { Db } from './store.js';

export async function contextFor(db: Db, org: string, account: string, conversation: string) {
  const [c] = await db.$queryRaw<
    {
      external: string;
      group: boolean;
      timezone: string;
      uid: string | null;
      privacy: string;
      deleted: boolean;
      archived: boolean;
    }[]
  >`SELECT c.external_thread_id AS external,c."threadType"='group' AS "group",o.timezone,a.zalo_uid AS uid,a.privacy_mode AS privacy,
       (c.deleted_at IS NOT NULL OR c.is_virtual) AS deleted,a.archived_at IS NOT NULL AS archived FROM conversations c
       JOIN organizations o ON o.id=c.org_id JOIN zalo_accounts a ON a.id=c.zalo_account_id AND a.org_id=c.org_id
       WHERE c.id=${conversation} AND c.org_id=${org} AND a.id=${account}`;
  return c;
}
export async function labelNames(db: Db, org: string, account: string, external: string) {
  const labels = await db.$queryRaw<{ name: string; applies: boolean; fresh: boolean }[]>`SELECT text AS name,
    jsonb_exists(conversations::jsonb,${external}) AS applies,synced_at>now()-interval '24 hours' AS fresh FROM zalo_labels WHERE org_id=${org} AND zalo_account_id=${account}`;
  return labels.length && labels.every((l) => l.fresh)
    ? labels.filter((l) => l.applies).map((l) => l.name)
    : null;
}

type Permission = 'read' | 'chat' | 'admin';
const grants: Record<Permission, string[]> = {
  read: ['read', 'chat', 'admin'],
  chat: ['chat', 'admin'],
  admin: ['admin'],
};

/** Use the caller's connection so the user and account are read under the same tenant RLS setting. */
export async function accountPermission(
  db: Db,
  org: string,
  userId: string,
  accountId: string,
  minimum: Permission,
) {
  const [row] = await db.$queryRaw<{ allowed: boolean }[]>`SELECT EXISTS(
    SELECT 1 FROM users u JOIN zalo_accounts a ON a.org_id=u.org_id AND a.id=${accountId}
    WHERE u.org_id=${org} AND u.id=${userId} AND u.is_active AND a.archived_at IS NULL AND
      (a.owner_user_id=u.id OR EXISTS(
        SELECT 1 FROM zalo_account_access acl WHERE acl.user_id=u.id AND acl.zalo_account_id=a.id
          AND acl.permission=ANY(${grants[minimum]}::text[])
      ))
    ) AS allowed`;
  return row.allowed;
}

export async function currentActorGrants(db: Db, org: string, userId: string) {
  const [actor] = await db.$queryRaw<{ role: string; grants: GrantsJson | null }[]>`
    SELECT u.role, pg.grants FROM users u
    LEFT JOIN permission_groups pg ON pg.org_id=u.org_id AND pg.id=u.permission_group_id AND pg.archived_at IS NULL
    WHERE u.org_id=${org} AND u.id=${userId} AND u.is_active
  `;
  if (!actor) return null;
  const organizationAdmin = actor.role === 'owner' || actor.role === 'admin';
  return (resource: Resource, action: Action) => organizationAdmin || hasGrant(actor.grants ?? {}, resource, action);
}

export async function actorHasGrants(
  db: Db, org: string, userId: string, checks: ReadonlyArray<readonly [Resource, Action]>,
) {
  const has = await currentActorGrants(db, org, userId);
  return !!has && checks.every(([resource, action]) => has(resource, action));
}

export async function workerCanAct(db: Db, org: string, userId: string, account: string, mode: Mode) {
  if (mode === 'human') return false;
  const checks: [Resource, Action][] = [['chatbot', 'access'], ['conversation', 'access'], ['ai', 'access']];
  if (mode === 'auto') checks.push(['chatbot_auto', 'access'], ['conversation', 'edit']);
  return await actorHasGrants(db, org, userId, checks) &&
    await accountPermission(db, org, userId, account, mode === 'auto' ? 'chat' : 'read');
}

export function approvalSession(user: { sid?: string; tv?: number }) {
  if (!user.sid || !Number.isSafeInteger(user.tv)) {
    throw Object.assign(new Error('Cần phiên đăng nhập hiện hành để duyệt thao tác.'), { statusCode: 401 });
  }
  return { sessionId: user.sid, tokenVersion: user.tv! };
}

export async function approverCanDispatch(
  db: Db,
  org: string,
  userId: string,
  nick: string,
  approval: { approval_session_id: string | null; approval_token_version: number | null },
  permission: 'chat' | 'admin' = 'chat',
) {
  if (!approval.approval_session_id || approval.approval_token_version === null) return false;
  const [session] = await db.$queryRaw<Array<{ live: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM refresh_tokens t JOIN users u ON u.id=t.user_id
      WHERE u.org_id=${org} AND u.id=${userId} AND u.is_active
        AND u.jwt_token_version=${approval.approval_token_version}
        AND t.token_version=u.jwt_token_version AND t.family_id=${approval.approval_session_id}
        AND t.revoked_at IS NULL AND t.expires_at>now()
    ) AS live
  `;
  return session.live &&
    await actorHasGrants(db, org, userId, [
      ['chatbot_approval', 'access'], ['conversation', 'access'], ['conversation', 'edit'],
    ]) &&
    await accountPermission(db, org, userId, nick, 'chat') &&
    (permission !== 'admin' || await accountPermission(db, org, userId, nick, 'admin'));
}
