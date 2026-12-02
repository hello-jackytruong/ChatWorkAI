import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { injectFixtureStdio, signFixtureAccess } from './auth-session-fixture.js';

const nonces = new Set<string>();
vi.mock('../src/shared/redis-client.js', () => ({
  getRedis: async () => ({ set: async (key: string) => nonces.has(key) ? null : (nonces.add(key), 'OK') }),
}));
const pool = vi.hoisted(() => ({ getObservedStatus: vi.fn() }));
vi.mock('../src/modules/zalo/zalo-pool.js', () => ({ zaloPool: pool }));
let fixturePatScope: string[] | undefined;
vi.mock('../src/modules/mcp-auth/workspace-policy.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/modules/mcp-auth/workspace-policy.js')>();
  return { ...actual, authorizeMcpDispatch: async (...args: Parameters<typeof actual.authorizeMcpDispatch>) => {
    const denial = await actual.authorizeMcpDispatch(...args);
    if (!denial && fixturePatScope) args[2]?.(fixturePatScope);
    return denial;
  } };
});

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('MCP Zalo health with PostgreSQL and observed status fixtures', () => {
  const org = randomUUID();
  const otherOrg = randomUUID();
  const owner = randomUUID();
  const sale = randomUUID();
  const outsider = randomUUID();
  const observed = 'fixture-observed';
  const stale = 'fixture-stale';
  const manual = 'fixture-manual';
  const archived = 'fixture-archived';
  const hidden = 'fixture-hidden';
  const archivedNoLogin = 'fixture-archived-unlinked';
  const archivedGrant = 'fixture-archived-grant';
  const foreign = 'fixture-foreign';
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    for (const [id, name] of [[org, 'Org A'], [otherOrg, 'Org B']])
      await db.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES($1,$2,now())', [id, name]);
    for (const [id, orgId, role] of [[owner, org, 'owner'], [sale, org, 'member'], [outsider, otherOrg, 'owner']])
      await db.pool.query('INSERT INTO users(id,org_id,password_hash,full_name,role,updated_at) VALUES($1,$2,$1,$1,$3,now())', [id, orgId, role]);
    const group = randomUUID();
    await db.pool.query('INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES($1,$2,$3,$4,now())',
      [group, org, 'Zalo health', { mcp: { access: true }, zalo_account: { access: true } }]);
    await db.pool.query('UPDATE users SET permission_group_id=$1 WHERE id=$2', [group, sale]);
    for (const [id, orgId, ownerId, status, reason, archivedAt] of [
      [observed, org, sale, 'disconnected', null, null],
      [stale, org, sale, 'connected', null, null],
      [manual, org, owner, 'disconnected', 'manual', null],
      [archived, org, sale, 'disconnected', null, new Date()],
      [archivedNoLogin, org, sale, 'disconnected', null, new Date()],
      [archivedGrant, org, owner, 'disconnected', null, new Date()],
      [hidden, org, owner, 'disconnected', null, null],
      [foreign, otherOrg, outsider, 'connected', null, null],
    ]) {
      await db.pool.query(
        'INSERT INTO zalo_accounts(id,org_id,owner_user_id,zalo_uid,display_name,status,disconnect_reason,archived_at,proxy_url,session_data) VALUES($1,$2,$3,$1,$1,$4,$5,$6,$7,$8)',
        [id, orgId, ownerId, status, reason, archivedAt, 'http://fixture:do-not-return@proxy.example.test', '{"fixtureCookie":"do-not-return"}'],
      );
    }
    await db.pool.query('UPDATE zalo_accounts SET zalo_uid=NULL WHERE id=$1', [archivedNoLogin]);
    for (const accountId of [manual, archivedGrant]) {
      await db.pool.query('INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission) VALUES($1,$2,$3,$4)',
        [randomUUID(), accountId, sale, 'read']);
    }
    await db.pool.query('INSERT INTO zalo_account_status_log(id,account_id,org_id,status,started_at) VALUES($1,$2,$3,$4,now()-\'2 days\'::interval)',
      [randomUUID(), observed, org, 'connected']);
    for (const [accountId, sent] of [[observed, 1], [manual, 3]] as const) {
      const chat = randomUUID();
      await db.pool.query('INSERT INTO conversations(id,org_id,zalo_account_id) VALUES($1,$2,$3)', [chat, org, accountId]);
      await db.pool.query(`INSERT INTO messages(id,conversation_id,sender_type,sent_at)
        SELECT $1 || '-' || seq, $1, 'self', now() FROM generate_series(1,$2::integer) AS seq`, [chat, sent]);
    }
    for (const [accountId, limit] of [[manual, 17], [hidden, 19]]) {
      await db.pool.query('INSERT INTO sdk_limits(id,org_id,zalo_account_id,category,daily_limit,burst_limit,burst_window_ms,updated_at) VALUES ($1,$2,$3,$4,$5,3,30000,now())',
        [randomUUID(), org, accountId, 'message', limit]);
    }
    pool.getObservedStatus.mockImplementation((id: string) =>
      id === observed || id === foreign ? 'connected' : undefined);
    app = Fastify();
    await app.register(jwt, { secret: 'mcp-zalo-health-test' });
    const { mountMcpStdioAuthorization } = await import('../src/modules/mcp-auth/routes.js');
    mountMcpStdioAuthorization(app);
    const { zaloHealthRoutes } = await import('../src/modules/zalo/zalo-health-routes.js');
    await app.register(zaloHealthRoutes);
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.close();
    vi.unstubAllEnvs();
  });

  const get = async (suffix: string, id = sale, orgId = org) =>
    injectFixtureStdio(app, await signFixtureAccess(app, db.pool, id, orgId), 'GET', '/api/v1/zalo-accounts/' + suffix);

  it('uses pool presence, preserves stored provenance and paginates before enrichment', async () => {
    const first = await get('health?limit=1&status=connected');
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ accounts: [{ id: observed, status: 'connected', statusSource: 'pool', uptime: { percent: 100 } }] });
    expect(first.body).not.toContain('do-not-return');
    pool.getObservedStatus.mockClear();
    const next = (await get('health?limit=1')).json();
    expect(next.accounts).toHaveLength(1);
    expect(pool.getObservedStatus.mock.calls).toEqual([[manual]]);
    expect((await get('health?limit=2&cursor=' + next.nextCursor)).json().accounts.map((row: {id: string}) => row.id))
      .toEqual([observed, stale]);
    const older = (await get('health?status=unknown')).json().accounts;
    expect(older).toMatchObject([{ id: stale, status: 'unknown', statusSource: 'unobserved', storedStatus: 'connected' }]);
    expect((await get('health?status=archived')).json().accounts).toMatchObject([{ id: archived, status: 'archived' }, { id: archivedNoLogin, status: 'archived' }]);
    expect((await get('health/' + manual)).json()).toMatchObject({ status: 'disconnected', statusSource: 'stored', requiresLogin: true, syncStatus: 'not_tracked' });
    expect((await get('health-summary')).json()).toMatchObject({
      total: 3, byStatus: { connected: 1, disconnected: 1, unknown: 1 }, today: { sent: 4 },
    });
  });

  it('denies hidden/foreign nicks and projects effective limits only for a visible nick', async () => {
    expect((await get('health/' + hidden)).statusCode).toBe(404);
    expect((await get('health/' + archivedGrant)).statusCode).toBe(404);
    expect((await get('health/' + archivedGrant, owner, org)).statusCode).toBe(200);
    expect((await get('health/' + foreign)).statusCode).toBe(404);
    expect((await get('health/' + hidden + '/sdk-limits')).statusCode).toBe(404);
    expect((await get('health/' + manual + '/sdk-limits')).json()).toMatchObject({
      accountId: manual, limits: { message: { daily: 17, source: 'nick_override' } },
    });
    expect((await get('health-sdk-limits')).statusCode).toBe(403);
    expect((await get('health-sdk-limits', owner, org, 'owner')).json()).toMatchObject({
      limits: { message: { daily: 200, source: 'default' } },
    });
    expect((await get('health?limit=101')).statusCode).toBe(400);
  });

  it('applies trusted nick scope before status observation, aggregate and pagination', async () => {
    fixturePatScope = [observed, stale, hidden, foreign];
    try {
      pool.getObservedStatus.mockClear();
      const first = (await get('health?limit=1&includeArchived=true')).json();
      expect(first.accounts.map(({ id }: { id: string }) => id)).toEqual([observed]);
      expect(first.nextCursor).toBe(observed);
      expect(pool.getObservedStatus.mock.calls).toEqual([[observed]]);
      expect((await get('health?limit=1&cursor=' + first.nextCursor)).json()).toMatchObject({ accounts: [{ id: stale }], nextCursor: null });
      expect((await get('health?status=archived')).json().accounts).toEqual([]);
      expect((await get('health-summary')).json()).toMatchObject({
        total: 2, byStatus: { connected: 1, disconnected: 0, unknown: 1 }, today: { sent: 1 },
      });
    } finally {
      fixturePatScope = undefined;
    }
  });
});
