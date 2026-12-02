import type { GroupRoster } from '@prisma/client';
import { prisma, tenantTransaction } from '../../shared/database/prisma-client.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';
import { zaloOps, ZaloOpError } from '../../shared/zalo-operations.js';

export const ROSTER_TTL = 6 * 60 * 60 * 1000;
const RETRY_MS = 30_000;
const LEASE_MS = 120_000;
const GROUP_INFO_BATCH = 50;
type Checkpoint = () => Promise<void>;
type Scope = { orgId: string; zaloAccountId: string; groupId: string };
type Profile = { id: string; dName?: string; displayName?: string; zaloName?: string; avatar?: string };
type Grid = {
  groupId?: string; memberIds?: string[]; memVerList?: string[]; currentMems?: Profile[];
  adminIds?: string[]; creatorId?: string; totalMember?: number; hasMoreMember?: number;
  setting?: { lockViewMember?: number | boolean };
  name?: string; groupName?: string; avt?: string; fullAvt?: string;
};
export type GroupInfoResult = { gridInfoMap?: Record<string, Grid>; removedsGroup?: string[] };
type Result = { members: number; friends: number; truncated: boolean; grid?: Grid };
const ongoing = new Map<string, { task: Promise<Result>; expiresAt: number; revision: number }>();
const noChange: Result = { members: 0, friends: 0, truncated: true };
const identity = ({ zaloAccountId, groupId }: Scope) => ({ zaloAccountId_groupId: { zaloAccountId, groupId } });
const forbidden = () => new ZaloOpError('Không có quyền xem thành viên nhóm.', 'INVALID_PARAMS', 403);

function isRosterAdmin(grid: Grid, zaloUid: string | null | undefined) {
  return !!zaloUid && (grid.creatorId === zaloUid || Array.isArray(grid.adminIds) && grid.adminIds.includes(zaloUid));
}

export async function groupsWithVisibleRosters(accountId: string, zaloUid: string | null, memberGroupIds: string[]) {
  const visible = new Set<string>();
  const ids = [...new Set(memberGroupIds)];
  for (let start = 0; start < ids.length; start += GROUP_INFO_BATCH) {
    const batch = ids.slice(start, start + GROUP_INFO_BATCH);
    const info = await zaloOps.getGroupInfo(accountId, batch) as GroupInfoResult | null;
    for (const id of batch) {
      const grid = info?.gridInfoMap?.[id];
      if (!grid || (grid.groupId && grid.groupId !== id) || info?.removedsGroup?.includes(id)) continue;
      const locked = grid.setting?.lockViewMember;
      if (locked === 0 || locked === false || (locked === 1 || locked === true) && isRosterAdmin(grid, zaloUid)) {
        visible.add(id);
      }
    }
  }
  return visible;
}

function shouldRefresh(state: GroupRoster, now: number) {
  if (state.leaseUntil) return +state.leaseUntil <= now;
  const ttl = state.status === 'complete' ? ROSTER_TTL : RETRY_MS;
  return !state.lastAttemptAt || now - state.lastAttemptAt.getTime() >= ttl;
}

async function ensureState(scope: Scope) {
  const existing = await prisma.groupRoster.findFirst({ where: scope });
  if (existing) return existing;
  await prisma.groupRoster.createMany({ data: scope, skipDuplicates: true });
  return prisma.groupRoster.findFirstOrThrow({ where: scope });
}

function profileFields(p?: Profile) {
  return { displayName: p?.displayName || p?.dName || undefined, zaloName: p?.zaloName || undefined,
    avatarUrl: p?.avatar || undefined };
}

async function enrich(scope: Scope, revision: number, snapshotAt: Date, checkpoint?: Checkpoint) {
  const missing = await prisma.groupMember.findMany({
    where: { ...scope, leftAt: null, lastSeenAt: { gte: snapshotAt }, displayName: null, zaloName: null },
    select: { memberUid: true },
  });
  let pending = missing.length;
  for (let i = 0; i < missing.length; i += 50) {
    const wanted = new Set(missing.slice(i, i + 50).map(m => m.memberUid));
    let profiles: Record<string, Profile>;
    await checkpoint?.();
    try {
      const result = await zaloOps.getGroupMembersInfo(scope.zaloAccountId, [...wanted]) as { profiles?: Record<string, Profile> };
      profiles = result.profiles ?? {};
    } catch {
      break;
    }
    await checkpoint?.();
    for (const [key, profile] of Object.entries(profiles)) {
      const uid = profile.id || key.split('_')[0];
      const fields = profileFields(profile);
      if (!wanted.delete(uid) || (!fields.displayName && !fields.zaloName)) continue;
      await prisma.groupMember.updateMany({
        where: { ...scope, memberUid: uid, leftAt: null, displayName: null, zaloName: null }, data: fields,
      });
      pending--;
    }
  }
  await checkpoint?.();
  await prisma.groupRoster.updateMany({ where: { ...scope, revision },
    data: { profilesRetryAt: pending ? new Date(Date.now() + RETRY_MS) : null } });
}

async function refresh(scope: Scope, force: boolean, state: GroupRoster, checkpoint?: Checkpoint): Promise<Result> {
  const now = new Date();
  if (state.status === 'revoked') throw forbidden();
  if (!force && !shouldRefresh(state, +now)) return noChange;
  const revision = state.revision + 1;
  await checkpoint?.();
  const claim = await prisma.groupRoster.updateMany({
    where: { ...scope, revision: state.revision, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
    data: { revision, lastAttemptAt: now, leaseUntil: new Date(+now + LEASE_MS) },
  });
  if (!claim.count) return noChange;
  const current = { ...scope, revision };
  let accessChanged = false;
  const check = checkpoint && (async () => {
    try { await checkpoint(); }
    catch (error) { accessChanged = true; throw error; }
  });
  try {
    await check?.();
    const info = await zaloOps.getGroupInfo(scope.zaloAccountId, scope.groupId) as GroupInfoResult;
    await check?.();
    const grid = info.gridInfoMap?.[scope.groupId];
    if (!grid || (grid.groupId && grid.groupId !== scope.groupId) || info.removedsGroup?.includes(scope.groupId)) {
      if (info.removedsGroup?.includes(scope.groupId)) {
        await prisma.groupRoster.updateMany({ where: current, data: { status: 'revoked', leaseUntil: null } });
        throw forbidden();
      }
      throw new Error('Zalo chưa trả danh sách của nhóm này.');
    }
    if (grid.setting?.lockViewMember) {
      const nick = await prisma.zaloAccount.findFirst({ where: { id: scope.zaloAccountId, orgId: scope.orgId }, select: { zaloUid: true } });
      if (!isRosterAdmin(grid, nick?.zaloUid)) {
        await prisma.groupRoster.updateMany({ where: current, data: { status: 'hidden', leaseUntil: null } });
        throw forbidden();
      }
    }

    const inline = new Map((grid.currentMems ?? []).map(p => [p.id, p]));
    const ids = [...new Set([...(grid.memberIds ?? []), ...(grid.memVerList ?? []).map(key => key.split('_')[0]), ...inline.keys()].filter(Boolean))];
    const complete = grid.totalMember === ids.length && !grid.hasMoreMember &&
      [grid.memberIds, grid.currentMems, grid.memVerList].some(Array.isArray);
    const admins = new Set(grid.adminIds ?? []);
    const friends = new Set((await prisma.friend.findMany({
      where: { orgId: scope.orgId, zaloAccountId: scope.zaloAccountId, friendshipStatus: 'accepted', zaloUidInNick: { in: ids } },
      select: { zaloUidInNick: true },
    })).map(row => row.zaloUidInNick));

    const applied = await tenantTransaction(async tx => {
      await check?.();
      // This conditional write locks the group until its members and snapshot commit together.
      const updated = await tx.groupRoster.updateMany({ where: current, data: {
        status: complete ? 'complete' : 'partial', snapshotAt: now, profilesRetryAt: new Date(+now + LEASE_MS),
        completedAt: complete ? now : undefined, leaseUntil: null,
      } });
      if (!updated.count) return false;
      for (const uid of ids) {
        const data = { ...profileFields(inline.get(uid)), isOwner: uid === grid.creatorId,
          isAdmin: uid === grid.creatorId || admins.has(uid), isFriend: friends.has(uid),
          friendCheckedAt: now, lastSeenAt: now, leftAt: null };
        await tx.groupMember.upsert({
          where: { zaloAccountId_groupId_memberUid: { zaloAccountId: scope.zaloAccountId, groupId: scope.groupId, memberUid: uid } },
          create: { ...scope, memberUid: uid, ...data }, update: data,
        });
      }
      if (complete) await tx.groupMember.updateMany({
        where: { ...scope, leftAt: null, memberUid: { notIn: ids } }, data: { leftAt: now },
      });
      return true;
    }, { timeout: 60_000 });
    if (!applied) return noChange;
    await enrich(scope, revision, now, check);
    return { members: ids.length, friends: friends.size, truncated: !complete, grid };
  } catch (err) {
    const denied = err instanceof ZaloOpError && err.statusCode === 403;
    await tenantTransaction(async tx => {
      // A transient error while rechecking a hidden roster must release the
      // lease without restoring visibility to the old snapshot.
      await tx.groupRoster.updateMany({ where: current, data: { leaseUntil: null } });
      if (!accessChanged) await tx.groupRoster.updateMany({ where: { ...current, status: { notIn: ['hidden', 'revoked'] } },
        data: { status: denied ? 'hidden' : 'stale' } });
    });
    throw err;
  }
}

function sync(scope: Scope, force: boolean, state: GroupRoster, checkpoint?: Checkpoint) {
  const key = JSON.stringify([scope.orgId, scope.zaloAccountId, scope.groupId]);
  const active = ongoing.get(key);
  if (active && active.expiresAt > Date.now() && state.revision <= active.revision &&
      (!state.leaseUntil || +state.leaseUntil > Date.now())) return active.task;
  const task = refresh(scope, force, state, checkpoint).finally(() => {
    if (ongoing.get(key)?.task === task) ongoing.delete(key);
  });
  ongoing.set(key, { task, expiresAt: Date.now() + LEASE_MS, revision: state.revision + 1 });
  return task;
}

export async function scanGroupRoster(orgId: string, zaloAccountId: string, groupId: string, checkpoint?: Checkpoint) {
  const scope = { orgId, zaloAccountId, groupId };
  return withTenant(orgId, async () => {
    await checkpoint?.();
    const initial = await ensureState(scope);
    const alreadyClaimed = !!initial.leaseUntil && +initial.leaseUntil > Date.now();
    if (!alreadyClaimed) {
      const result = await sync(scope, true, initial, checkpoint);
      if (result !== noChange) return result;
    }

    // Another process owns this refresh. Only its committed snapshot can supply
    // Marketing's counts, including when a partial snapshot leaves older UIDs active.
    const revision = alreadyClaimed ? initial.revision : initial.revision + 1;
    const deadline = Date.now() + LEASE_MS;
    let pollMs = 100;
    for (;;) {
      await checkpoint?.();
      const totals = await tenantTransaction(async tx => {
        const state = await tx.groupRoster.findFirstOrThrow({ where: scope });
        if (state.status === 'revoked' || (state.status === 'hidden' && !state.leaseUntil)) throw forbidden();
        if (state.revision !== revision) throw new Error('Danh sách nhóm đã thay đổi trong lúc quét.');
        if (state.leaseUntil) {
          if (Date.now() >= Math.min(+state.leaseUntil, deadline)) throw new Error('Lượt đồng bộ danh sách nhóm đã hết hạn.');
          return null;
        }
        if (!state.snapshotAt || +state.snapshotAt !== state.lastAttemptAt?.getTime() ||
            (!alreadyClaimed && +state.snapshotAt === initial.snapshotAt?.getTime()) ||
            !['complete', 'partial'].includes(state.status)) {
          throw new Error('Lượt đồng bộ chưa xác minh được danh sách nhóm.');
        }
        const where = { ...scope, leftAt: null, lastSeenAt: state.snapshotAt };
        const members = await tx.groupMember.count({ where });
        const friends = await tx.groupMember.count({ where: { ...where, isFriend: true } });
        return { members, friends, truncated: state.status === 'partial' };
      }, { isolationLevel: 'RepeatableRead' });
      if (totals) return totals;
      await new Promise(resolve => setTimeout(resolve, pollMs));
      pollMs = Math.min(2_000, pollMs * 2);
    }
  });
}

export function markRostersForReconnect(orgId: string, zaloAccountId: string) {
  return withTenant(orgId, () => prisma.groupRoster.updateMany({
    where: { orgId, zaloAccountId, status: { in: ['complete','partial','stale'] } },
    data: { status: 'stale', revision: { increment: 1 }, lastAttemptAt: null, leaseUntil: null },
  }));
}

// Reuse the metadata cron's one SDK read for a due group. Acquire the revision
// before fetching so an event received during the request fences the snapshot.
export async function scheduledGroupInfo(orgId: string, zaloAccountId: string, groupId: string, recentlyActive: boolean) {
  const scope = { orgId, zaloAccountId, groupId };
  return withTenant(orgId, async () => {
    const state = await prisma.groupRoster.findFirst({ where: scope });
    if (state?.status === 'revoked' || (state?.leaseUntil && +state.leaseUntil > Date.now())) return undefined;
    if ((state && shouldRefresh(state, Date.now())) || (!state && recentlyActive)) {
      return (await sync(scope, false, state ?? await ensureState(scope))).grid;
    }
    const info = await zaloOps.getGroupInfo(zaloAccountId, groupId) as GroupInfoResult;
    return info.gridInfoMap?.[groupId];
  });
}

async function waitForPicker(task: Promise<unknown>, hasSnapshot: boolean) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([task, new Promise<void>(resolve => {
      timer = setTimeout(resolve, hasSnapshot ? 150 : 1500);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function getGroupRoster(orgId: string, zaloAccountId: string, groupId: string, options: { force?: boolean; memberUids?: string[] } = {}) {
  const scope = { orgId, zaloAccountId, groupId };
  const state = await ensureState(scope);
  if (state.status === 'revoked') throw forbidden();
  if (options.force || shouldRefresh(state, Date.now())) {
    try {
      const task = sync(scope, !!options.force, state);
      if (options.force) await task;
      else await waitForPicker(task, !!state.snapshotAt);
    } catch (err) {
      if (err instanceof ZaloOpError && err.statusCode === 403) throw err;
      if (!state.snapshotAt && !(await prisma.groupMember.count({ where: { ...scope, leftAt: null } }))) throw err;
    }
  }
  if (state.status === 'complete' && state.snapshotAt && state.profilesRetryAt && +state.profilesRetryAt <= Date.now()) {
    const due = await prisma.groupRoster.updateMany({ where: { ...scope, revision: state.revision, profilesRetryAt: { lte: new Date() } },
      data: { profilesRetryAt: new Date(Date.now() + LEASE_MS) } });
    if (due.count) await waitForPicker(enrich(scope, state.revision, state.snapshotAt), true);
  }
  return tenantTransaction(async tx => {
    const latest = await tx.groupRoster.findFirstOrThrow({ where: scope });
    if (latest.status === 'revoked' || latest.status === 'hidden') throw forbidden();
    const rows = await tx.groupMember.findMany({ where: { ...scope, leftAt: null, memberUid: options.memberUids ? { in: options.memberUids } : undefined }, orderBy: [{ displayName: 'asc' }, { memberUid: 'asc' }] });
    const status = latest.leaseUntil ? 'loading' : latest.status;
    return { status, members: rows.map(row => ({
      uid: row.memberUid, displayName: row.displayName || row.zaloName || row.memberUid,
      avatar: row.avatarUrl, isOwner: row.isOwner, isDeputy: row.isAdmin && !row.isOwner,
      verified: !!latest.snapshotAt && row.lastSeenAt >= latest.snapshotAt && (status === 'complete' || status === 'partial'),
    })) };
  }, { isolationLevel: 'RepeatableRead' });
}

export async function applyRosterEvent(orgId: string, zaloAccountId: string, groupId: string,
  action: 'join' | 'leave' | 'invalidate' | 'revoke' | 'rejoin' | 'checkAccess', members: Profile[], eventAt?: Date) {
  const scope = { orgId, zaloAccountId, groupId };
  await withTenant(orgId, async () => {
    await ensureState(scope);
    await tenantTransaction(async tx => {
      const state = await tx.groupRoster.update({ where: identity(scope), data: { revision: { increment: 1 } } });
      if (state.orgId !== orgId) throw forbidden();
      if (eventAt && state.eventAt && eventAt < state.eventAt) action = 'invalidate';
      if (state.status === 'revoked' && action !== 'rejoin') return;
      const now = new Date();
      const invalidate = ['invalidate', 'rejoin', 'checkAccess'].includes(action);
      let status = state.status;
      if (action === 'revoke') status = 'revoked';
      else if (action === 'checkAccess' || action === 'rejoin') status = 'hidden';
      else if (invalidate && status !== 'hidden') status = 'stale';
      await tx.groupRoster.updateMany({ where: scope, data: { status, leaseUntil: null,
        lastAttemptAt: invalidate ? null : state.lastAttemptAt, eventAt: eventAt && (!state.eventAt || eventAt > state.eventAt) ? eventAt : undefined } });
      if (action === 'revoke') {
        await tx.groupMember.updateMany({ where: { ...scope, leftAt: null }, data: { leftAt: now } });
      } else if (action === 'leave') {
        await tx.groupMember.updateMany({ where: { ...scope, memberUid: { in: members.map(m => m.id) } }, data: { leftAt: now } });
      } else if (action === 'join') {
        for (const p of members) {
          const data = { ...profileFields(p), leftAt: null, lastSeenAt: now };
          await tx.groupMember.upsert({ where: { zaloAccountId_groupId_memberUid: { zaloAccountId, groupId, memberUid: p.id } },
            create: { ...scope, memberUid: p.id, ...data }, update: data });
        }
      }
    });
  });
}
