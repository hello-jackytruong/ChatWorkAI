// Run with local PostgreSQL tools: GROUP_ROSTER_DB_TEST=1 npm test -- tests/group-roster-db.test.ts
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

// Use the actual migration history up to the release immediately preceding rosters.
const legacyHead = '20261201000000_rename_organization_brand_to_dplax';
const sdk = vi.hoisted(() => ({ getGroupInfo: vi.fn(), getGroupMembersInfo: vi.fn() }));
vi.mock('../src/shared/zalo-operations.js', () => ({
  zaloOps: sdk,
  ZaloOpError: class extends Error {
    constructor(message: string, public code: string, public statusCode: number) { super(message); }
  },
}));

describe.runIf(process.env.GROUP_ROSTER_DB_TEST === '1')('group roster on PostgreSQL', () => {
  let root: string;
  let started = false;
  let pool: pg.Pool;
  let databaseUrl: string;
  let client: (typeof import('../src/shared/database/prisma-client.js'))['prisma'] | undefined;

  // A fresh Node process cannot share either a Prisma client or the service's in-memory lock.
  async function secondWorker(action: 'read' | 'force' | 'leave' | 'crash' | 'cron', groupId: string) {
    const program = `
      import Fastify from 'fastify';
      import jwt from '@fastify/jwt';
      import { randomUUID } from 'node:crypto';
      import { issueRefreshToken } from './src/modules/auth/refresh-token-service.ts';
      import { groupRoutes } from './src/modules/zalo/group-routes.ts';
      import { zaloOps } from './src/shared/zalo-operations.ts';
      import { prisma } from './src/shared/database/prisma-client.ts';
      import { getGroupRoster, applyRosterEvent, scheduledGroupInfo } from './src/modules/zalo/group-roster.ts';
      let reads = 0;
      const [action, group] = process.argv.slice(1);
      zaloOps.getGroupInfo = async () => {
        reads++;
        if (action === 'crash') process.exit(42);
        if (action === 'cron') return {gridInfoMap: {[group]: {groupId: group, name: 'Duplicate'}}};
        throw Error('Unexpected request from a second worker');
      };
      let result, foreignStatus;
      try {
        if (action === 'leave') await applyRosterEvent('org','account',group,'leave',[{id:'2'}]);
        else if (action === 'cron') result = await scheduledGroupInfo('org','account',group,true);
        else if (action === 'read') {
          const app = Fastify();
          await app.register(jwt, {secret: randomUUID()});
          await app.register(groupRoutes);
          const session = await issueRefreshToken('owner');
          const token = app.jwt.sign({id:'owner', orgId:'org', role:'owner', typ:'access', sid:session.familyId, tv:session.tokenVersion});
          const read = account => app.inject({method:'GET',
            url:'/api/v1/zalo-accounts/' + account + '/groups/' + group + '/members',
            headers:{authorization:'Bearer ' + token}});
          const response = await read('account');
          if (response.statusCode !== 200) throw Error(response.body);
          result = response.json();
          foreignStatus = (await read('other-account')).statusCode;
          await app.close();
        } else result = await getGroupRoster('org','account',group,{force:action === 'crash' || action === 'force'});
        console.log('RESULT ' + JSON.stringify({reads,result,foreignStatus}));
      } finally { await prisma.$disconnect(); }
    `;
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', program, action, groupId],
      { env: { ...process.env, DATABASE_URL: databaseUrl, DOTENV_CONFIG_PATH: '/dev/null' }, timeout: 15_000 });
    const line = stdout.split('\n').find(line => line.startsWith('RESULT '));
    if (!line) throw new Error('No result from roster worker');
    return JSON.parse(line.slice(7));
  }

  function snapshot(group: string) {
    return { gridInfoMap: { [group]: {
      groupId: group, memberIds: ['1', '2', '3'], memVerList: ['1_v1'], totalMember: 3, hasMoreMember: 0,
      currentMems: [{ id: '1', dName: 'Inline' }], adminIds: ['2'], creatorId: '1',
    } } };
  }

  beforeEach(() => {
    sdk.getGroupInfo.mockReset();
    sdk.getGroupMembersInfo.mockReset().mockResolvedValue({ profiles: {} });
  });

  beforeAll(async () => {
    // A private socket directory isolates even parallel test runs using the same port.
    root = mkdtempSync('/tmp/zcrm-roster-');
    const data = join(root, 'data');
    execFileSync('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-locale', '-E', 'UTF8']);
    execFileSync('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-o',
      `-k ${root} -p 55436 -c listen_addresses='' -c unix_socket_permissions=0700 -c timezone=UTC`, '-w', 'start']);
    started = true;
    databaseUrl = `postgresql://postgres@localhost:55436/postgres?host=${encodeURIComponent(root)}`;
    vi.stubEnv('DATABASE_URL', databaseUrl);
    vi.stubEnv('REDIS_URL', '');
    pool = new pg.Pool({ connectionString: databaseUrl });
    const source = resolve('prisma/migrations');
    const migrations = join(root, 'migrations');
    mkdirSync(migrations);
    for (const name of readdirSync(source)) {
      if (name <= legacyHead || name === 'migration_lock.toml') {
        cpSync(join(source, name), join(migrations, name), { recursive: true });
      }
    }
    const config = join(root, 'prisma.config.mjs');
    writeFileSync(config, `export default ${JSON.stringify({
      schema: resolve('prisma/schema.prisma'), migrations: { path: migrations }, datasource: { url: databaseUrl },
    })}`);
    const deploy = () => execFileSync('npm', ['exec', '--offline', '--', 'prisma', 'migrate', 'deploy', '--config', config],
      { env: { ...process.env, DOTENV_CONFIG_PATH: '/dev/null' }, timeout: 120_000 });
    deploy();
    await pool.query(`
      INSERT INTO organizations (id,name,updated_at) VALUES ('org','Fixture',now()),('other-org','Other',now());
      INSERT INTO users (id,org_id,email,password_hash,full_name,updated_at) VALUES
        ('owner','org','owner@example.invalid','fixture','Owner',now()),
        ('other-owner','other-org','other@example.invalid','fixture','Other',now());
      INSERT INTO zalo_accounts (id,org_id,owner_user_id,status) VALUES
        ('account','org','owner','connected'),('other-account','other-org','other-owner','connected');
      INSERT INTO group_members (id,org_id,zalo_account_id,group_id,member_uid,display_name,is_friend,updated_at)
        VALUES ('legacy','org','account','group','2','Saved Name',true,now()),
               ('other','other-org','other-account','group','9','Other Member',true,now());
    `);
    for (const name of readdirSync(source)) {
      if (name > legacyHead && name !== 'migration_lock.toml') cpSync(join(source, name), join(migrations, name), { recursive: true });
    }
    deploy();
    client = (await import('../src/shared/database/prisma-client.js')).prisma;
  }, 180_000);

  afterAll(async () => {
    try {
      await client?.$disconnect();
      await pool?.end();
    } finally {
      vi.unstubAllEnvs();
      if (started) execFileSync('pg_ctl', ['-D', join(root, 'data'), '-m', 'fast', '-w', 'stop']);
      if (root) rmSync(root, { recursive: true, force: true });
    }
  });

  it('upgrades old marketing rows without claiming they came from a complete roster', async () => {
    const { rows } = await pool.query(`SELECT m.display_name,m.is_friend,m.left_at,r.completed_at
      FROM group_members m LEFT JOIN group_rosters r ON r.org_id=m.org_id
      AND r.zalo_account_id=m.zalo_account_id AND r.group_id=m.group_id WHERE m.id='legacy'`);
    expect(rows).toEqual([{ display_name: 'Saved Name', is_friend: true, left_at: null, completed_at: null }]);
  });

  it('persists unprofiled UIDs and roles, reuses names, and coalesces reads across workers', async () => {
    const { getGroupRoster } = await import('../src/modules/zalo/group-roster.js');
    const inSdk = Promise.withResolvers<void>();
    const release = Promise.withResolvers<ReturnType<typeof snapshot>>();
    sdk.getGroupInfo.mockImplementationOnce(() => { inSdk.resolve(); return release.promise; });
    sdk.getGroupMembersInfo.mockRejectedValue(new Error('profile offline'));
    const writer = getGroupRoster('org', 'account', 'group', { force: true });
    try {
      await Promise.race([inSdk.promise, writer.then(() => { throw Error('Writer did not call SDK'); })]);
      const contending = await secondWorker('force', 'group');
      expect(contending.reads).toBe(0);
      expect(contending.result.status).toBe('loading');
    } finally {
      release.resolve(snapshot('group'));
      await writer;
    }
    const { result, reads, foreignStatus } = await secondWorker('read', 'group');
    expect(foreignStatus).toBe(404);
    expect(reads).toBe(0);
    expect(result.status).toBe('complete');
    expect(result.members).toHaveLength(3);
    expect(result.members).toEqual(expect.arrayContaining([
      expect.objectContaining({ uid: '1', displayName: 'Inline', isOwner: true }),
      expect.objectContaining({ uid: '2', displayName: 'Saved Name', isDeputy: true }),
      expect.objectContaining({ uid: '3', displayName: '3' }),
    ]));
    expect((await pool.query("SELECT count(*)::int AS n FROM group_members WHERE org_id='other-org' AND left_at IS NULL")).rows[0].n).toBe(1);
  }, 30_000);

  it('fences a late snapshot when a different worker confirms a member left', async () => {
    const { getGroupRoster } = await import('../src/modules/zalo/group-roster.js');
    const group = 'race';
    sdk.getGroupInfo.mockResolvedValueOnce(snapshot(group));
    await getGroupRoster('org', 'account', group);
    const inSdk = Promise.withResolvers<void>();
    const release = Promise.withResolvers<ReturnType<typeof snapshot>>();
    sdk.getGroupInfo.mockImplementationOnce(() => { inSdk.resolve(); return release.promise; });
    const delayed = getGroupRoster('org', 'account', group, { force: true });
    try {
      await Promise.race([inSdk.promise, delayed.then(() => { throw Error('Refresh did not call SDK'); })]);
      await secondWorker('leave', group);
    } finally {
      release.resolve(snapshot(group));
      await delayed;
    }
    expect((await secondWorker('read', group)).result.members.map((m: { uid: string }) => m.uid).sort()).toEqual(['1', '3']);
  }, 30_000);

  it('resumes an expired lease left by a dead refresher of a complete roster', async () => {
    const { getGroupRoster } = await import('../src/modules/zalo/group-roster.js');
    const group = 'crash';
    sdk.getGroupInfo.mockResolvedValueOnce(snapshot(group));
    await getGroupRoster('org', 'account', group);
    await expect(secondWorker('crash', group)).rejects.toMatchObject({ code: 42 });
    const expired = await pool.query("UPDATE group_rosters SET lease_until=now()-interval '1 second' WHERE group_id=$1 AND lease_until IS NOT NULL", [group]);
    expect(expired.rowCount).toBe(1);
    sdk.getGroupInfo.mockResolvedValueOnce(snapshot(group));
    const before = sdk.getGroupInfo.mock.calls.length;
    const retried = await getGroupRoster('org', 'account', group);
    expect(sdk.getGroupInfo.mock.calls.length).toBe(before + 1);
    expect(retried.status).toBe('complete');
  }, 30_000);

  it('refuses cached rows after an upstream permission denial, including the next reader', async () => {
    const { getGroupRoster } = await import('../src/modules/zalo/group-roster.js');
    const { ZaloOpError } = await import('../src/shared/zalo-operations.js');
    const group = 'denied';
    sdk.getGroupInfo.mockResolvedValueOnce(snapshot(group));
    await getGroupRoster('org', 'account', group);
    sdk.getGroupInfo.mockRejectedValueOnce(new ZaloOpError('Denied', 'API_ERROR', 403));
    await expect(getGroupRoster('org', 'account', group, { force: true })).rejects.toMatchObject({ statusCode: 403 });
    await expect(getGroupRoster('org', 'account', group)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('retains missing members on a partial read, applies backoff, and reconciles on a complete retry', async () => {
    const { getGroupRoster } = await import('../src/modules/zalo/group-roster.js');
    const group = 'partial';
    sdk.getGroupInfo.mockResolvedValueOnce(snapshot(group));
    await getGroupRoster('org', 'account', group);
    const grid = { groupId: group, memberIds: ['1', '2'], totalMember: 3, hasMoreMember: 1 };
    sdk.getGroupInfo.mockResolvedValueOnce({ gridInfoMap: { [group]: grid } });
    const partial = await getGroupRoster('org', 'account', group, { force: true });
    expect(partial.status).toBe('partial');
    expect(partial.members.map(m => m.uid).sort()).toEqual(['1', '2', '3']);
    expect(partial.members.find(m => m.uid === '3')?.verified).toBe(false);
    await getGroupRoster('org', 'account', group);
    expect(sdk.getGroupInfo).toHaveBeenCalledTimes(2);
    await pool.query("UPDATE group_rosters SET last_attempt_at=now()-interval '1 day' WHERE group_id=$1", [group]);
    sdk.getGroupInfo.mockResolvedValueOnce({ gridInfoMap: { [group]: { ...grid, hasMoreMember: 0, totalMember: 2 } } });
    await getGroupRoster('org', 'account', group);
    await vi.waitFor(async () => {
      const result = await getGroupRoster('org', 'account', group);
      expect(result.status).toBe('complete');
      expect(result.members.map(m => m.uid).sort()).toEqual(['1', '2']);
    });
    expect(sdk.getGroupInfo).toHaveBeenCalledTimes(3);
  });

  it('keeps an explicitly hidden list private across an ambiguous event and a failed recheck', async () => {
    const { getGroupRoster, applyRosterEvent } = await import('../src/modules/zalo/group-roster.js');
    const group = 'hidden';
    sdk.getGroupInfo.mockResolvedValueOnce(snapshot(group));
    await getGroupRoster('org', 'account', group);
    const grid = { ...snapshot(group).gridInfoMap[group], setting: {lockViewMember: 1} };
    sdk.getGroupInfo.mockResolvedValueOnce({ gridInfoMap: { [group]: grid } });
    await expect(getGroupRoster('org', 'account', group, {force: true})).rejects.toMatchObject({statusCode: 403});
    await applyRosterEvent('org', 'account', group, 'invalidate', []);
    sdk.getGroupInfo.mockRejectedValueOnce(new Error('Temporary outage'));
    await expect(getGroupRoster('org', 'account', group)).rejects.toMatchObject({statusCode: 403});
    sdk.getGroupInfo.mockResolvedValueOnce(snapshot(group));
    expect((await getGroupRoster('org', 'account', group, {force: true})).members).toHaveLength(3);
  });

  it('rejects foreign group data and keeps the previous member rows intact', async () => {
    const { getGroupRoster } = await import('../src/modules/zalo/group-roster.js');
    const group = 'target';
    sdk.getGroupInfo.mockResolvedValueOnce(snapshot(group));
    await getGroupRoster('org', 'account', group);
    const foreign = { groupId: 'foreign', memberIds: ['9'], totalMember: 1 };
    for (const gridInfoMap of [{ foreign }, { [group]: foreign }]) {
      sdk.getGroupInfo.mockResolvedValueOnce({ gridInfoMap });
      const result = await getGroupRoster('org', 'account', group, { force: true });
      expect(result.status).toBe('stale');
      expect(result.members.map(m => m.uid).sort()).toEqual(['1', '2', '3']);
    }
  });

  it('commits every UID before profile lookups and retains successful batches when a later batch fails', async () => {
    const { getGroupRoster } = await import('../src/modules/zalo/group-roster.js');
    const group = 'profiles';
    const memberIds = Array.from({ length: 101 }, (_, i) => String(i + 100));
    sdk.getGroupInfo.mockResolvedValue({ gridInfoMap: { [group]: { groupId: group, memberIds, totalMember: 101 } } });
    const firstBatch = Promise.withResolvers<string[]>();
    const release = Promise.withResolvers<void>();
    sdk.getGroupMembersInfo.mockImplementationOnce(async (_account, ids: string[]) => {
      firstBatch.resolve(ids);
      await release.promise;
      return { profiles: Object.fromEntries(ids.map(id => [id, { id, displayName: 'Member ' + id }])) };
    }).mockRejectedValue(new Error('Later profile request failed'));
    const writer = getGroupRoster('org', 'account', group);
    let named: string[];
    try {
      named = await Promise.race([firstBatch.promise, writer.then(() => { throw Error('No profile request'); })]);
      expect(named).toHaveLength(50);
      const persisted = await pool.query("SELECT member_uid FROM group_members WHERE group_id=$1 AND left_at IS NULL", [group]);
      expect(persisted.rows.map(row => row.member_uid).sort()).toEqual([...memberIds].sort());
    } finally {
      release.resolve();
      await writer;
    }
    const cached = await getGroupRoster('org', 'account', group);
    expect(cached.status).toBe('complete');
    expect(cached.members).toHaveLength(101);
    expect(cached.members.find(m => m.uid === named[0])?.displayName).toBe('Member ' + named[0]);
    expect(sdk.getGroupInfo).toHaveBeenCalledTimes(1);
  });

  it('retries overdue profiles without requesting a fresh membership snapshot', async () => {
    const { getGroupRoster } = await import('../src/modules/zalo/group-roster.js');
    const group = 'profile-retry';
    sdk.getGroupInfo.mockResolvedValueOnce(snapshot(group));
    sdk.getGroupMembersInfo.mockRejectedValueOnce(new Error('Temporary profile failure'));
    const first = await getGroupRoster('org', 'account', group);
    expect(first.status).toBe('complete');
    expect(first.members.find(m => m.uid === '3')?.displayName).toBe('3');
    await getGroupRoster('org', 'account', group);
    expect(sdk.getGroupMembersInfo).toHaveBeenCalledTimes(1);

    const aged = await pool.query(`UPDATE group_rosters SET profiles_retry_at=now()-interval '1 minute'
      WHERE group_id=$1 AND profiles_retry_at IS NOT NULL`, [group]);
    expect(aged.rowCount).toBe(1);
    sdk.getGroupMembersInfo.mockResolvedValueOnce({ profiles: {
      '2': { id: '2', displayName: 'Two' }, '3': { id: '3', displayName: 'Three' },
    } });
    await getGroupRoster('org', 'account', group);
    await vi.waitFor(async () => {
      const retried = await getGroupRoster('org', 'account', group);
      expect(retried.members.find(m => m.uid === '3')?.displayName).toBe('Three');
    });
    expect(sdk.getGroupInfo).toHaveBeenCalledTimes(1);
    expect(sdk.getGroupMembersInfo).toHaveBeenCalledTimes(2);
    expect([...sdk.getGroupMembersInfo.mock.calls[1][1]].sort()).toEqual(['2', '3']);
  });

  it('returns loading within a bounded time while the first SDK read is still pending', async () => {
    const { getGroupRoster } = await import('../src/modules/zalo/group-roster.js');
    const group = 'slow-first-read';
    const release = Promise.withResolvers<ReturnType<typeof snapshot>>();
    sdk.getGroupInfo.mockReturnValueOnce(release.promise);
    const first = getGroupRoster('org', 'account', group);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([first, new Promise<undefined>(resolve => {
        deadline = setTimeout(resolve, 3000);
      })]);
      expect(result?.status).toBe('loading');
    } finally {
      clearTimeout(deadline);
      release.resolve(snapshot(group));
      await first;
      await vi.waitFor(async () => expect((await getGroupRoster('org', 'account', group)).status).toBe('complete'));
    }
    expect(sdk.getGroupInfo).toHaveBeenCalledTimes(1);
  });

  it('shares group info across the scheduler and members endpoint when their refreshes overlap', async () => {
    const { getGroupRoster, scheduledGroupInfo } = await import('../src/modules/zalo/group-roster.js');
    const group = 'cron-overlap';
    const inSdk = Promise.withResolvers<void>();
    const release = Promise.withResolvers<ReturnType<typeof snapshot>>();
    sdk.getGroupInfo.mockImplementationOnce(() => { inSdk.resolve(); return release.promise; });
    const reader = getGroupRoster('org', 'account', group);
    try {
      await Promise.race([inSdk.promise, reader.then(() => { throw Error('Reader did not call SDK'); })]);
      const cron = await secondWorker('cron', group);
      expect(cron.reads).toBe(0);
    } finally {
      release.resolve(snapshot(group));
      await reader;
    }
    const due = 'cron-new-activity';
    const grid = { ...snapshot(due).gridInfoMap[due], name: 'New group title' };
    sdk.getGroupInfo.mockClear().mockResolvedValueOnce({ gridInfoMap: { [due]: grid } });
    expect((await scheduledGroupInfo('org', 'account', due, true))?.name).toBe(grid.name);
    expect((await getGroupRoster('org', 'account', due)).members).toHaveLength(3);
    expect(sdk.getGroupInfo).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('marks only the reconnecting account for reconciliation and refreshes it on next use', async () => {
    const { getGroupRoster, markRostersForReconnect } = await import('../src/modules/zalo/group-roster.js');
    const group = 'reconnect';
    sdk.getGroupInfo.mockResolvedValue(snapshot(group));
    await getGroupRoster('org', 'account', group);
    await getGroupRoster('other-org', 'other-account', group);
    await markRostersForReconnect('org', 'account');
    const { rows } = await pool.query(
      'SELECT zalo_account_id,status FROM group_rosters WHERE group_id=$1 ORDER BY zalo_account_id', [group]);
    expect(rows).toEqual([{ zalo_account_id: 'account', status: 'stale' }, { zalo_account_id: 'other-account', status: 'complete' }]);
    expect(sdk.getGroupInfo).toHaveBeenCalledTimes(2);
    expect((await getGroupRoster('org', 'account', group)).status).toBe('complete');
    expect(sdk.getGroupInfo).toHaveBeenCalledTimes(3);
  });

  it.each(['complete', 'partial', 'denied'])('uses the other worker’s committed %s result for Marketing totals', async outcome => {
    const { getGroupRoster } = await import('../src/modules/zalo/group-roster.js');
    const { existsSync } = await import('node:fs');
    const group = 'marketing-' + outcome;
    const friendUid = 'friend-' + outcome;
    const db = client!;
    const contact = await db.contact.create({ data: { orgId: 'org' } });
    await db.friend.create({data: {orgId:'org', zaloAccountId:'account', contactId:contact.id,
      zaloUidInNick:friendUid, friendshipStatus:'accepted'}});
    // The partial snapshot must not count the older, still-active UID.
    sdk.getGroupInfo.mockResolvedValueOnce({gridInfoMap:{[group]:{memberIds:['old'], totalMember:1}}});
    await getGroupRoster('org', 'account', group, { force: true });
    const scan = await db.groupScan.create({ data: {orgId:'org', zaloAccountId:'account', groupIds:[group]} });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    sdk.getGroupInfo.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      if (outcome === 'denied') return {removedsGroup:[group], gridInfoMap:{}};
      return {gridInfoMap:{[group]:{memberIds:[friendUid, 'new'], totalMember:outcome === 'complete' ? 2 : 3}}};
    });
    const writer = getGroupRoster('org', 'account', group, {force:true}).catch(error => {
      if (outcome !== 'denied' || error.statusCode !== 403) throw error;
    });
    await entered.promise;
    const marker = join(root, group + '.contended');
    // Release the SDK response only after the other process observes the live database lease.
    const program = `
      import { writeFileSync } from 'node:fs';
      import { prisma } from './src/shared/database/prisma-client.ts';
      import { processGroupScan } from './src/modules/zalo/group-scan-worker.ts';
      const [scanId, marker] = process.argv.slice(1);
      const read = prisma.groupRoster.findFirst;
      prisma.groupRoster.findFirst = async args => {
        const result = await read(args);
        if (result?.leaseUntil) writeFileSync(marker, '');
        return result;
      };
      try { await processGroupScan(scanId); }
      finally { await prisma.$disconnect(); }
    `;
    const scanner = promisify(execFile)(process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', program, scan.id, marker],
      { env: {...process.env, DATABASE_URL:databaseUrl, DOTENV_CONFIG_PATH:'/dev/null'}, timeout:15_000 });
    try {
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), {timeout:5000});
    } finally {
      release.resolve();
      await Promise.all([writer, scanner]);
    }
    const saved = await db.groupScan.findUniqueOrThrow({ where: {id:scan.id} });
    expect(saved.memberCount).toBe(outcome === 'denied' ? 0 : 2);
    expect(saved.friendCount).toBe(outcome === 'denied' ? 0 : 1);
    expect(saved.state).toBe(outcome === 'complete' ? 'completed' : 'partial');
    if (outcome === 'denied') expect(saved.error).toBeTruthy();
    expect(sdk.getGroupInfo).toHaveBeenCalledTimes(2);
  }, 30_000);
});
