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
    WHERE u.org_id=${org} AND u.id=${userId} AND u.is_active AND
      (u.role IN ('owner','admin') OR a.owner_user_id=u.id OR EXISTS(
        SELECT 1 FROM zalo_account_access acl WHERE acl.user_id=u.id AND acl.zalo_account_id=a.id
          AND acl.permission=ANY(${grants[minimum]}::text[])
      ))
    ) AS allowed`;
  return row.allowed;
}
