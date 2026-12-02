import { randomUUID } from 'node:crypto';
import jwt from '@fastify/jwt';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sanitizeGrants } from '../src/modules/rbac/permission-types.js';
import { signFixtureAccess } from './auth-session-fixture.js';
import { createChatbotDb } from './chatbot-db-fixture.js';

it('keeps workspace, audit and token grants independent of mcp.edit', () => {
  expect(sanitizeGrants({ mcp: { access: true, edit: true } })).toEqual({ mcp: { access: true, edit: true } });
  expect(sanitizeGrants({
    mcp_workspace: { access: true, edit: true, delete: true },
    mcp_audit: { access: true, view_all: true, edit: true },
    mcp_token: { create: true, edit: true, view_all: true },
  })).toEqual({
    mcp_workspace: { access: true, edit: true }, mcp_audit: { access: true, view_all: true },
    mcp_token: { create: true, edit: true },
  });
});

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('workspace MCP policy on isolated PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof createChatbotDb>>;
  let policy: typeof import('../src/modules/mcp-auth/workspace-policy.js');
  let prisma: typeof import('../src/shared/database/prisma-client.js').prisma;
  const orgId = randomUUID();
  const otherOrg = randomUUID();
  const owner = randomUUID();
  const admin = randomUUID();
  const staff = randomUUID();
  const noAccess = randomUUID();
  const group = randomUUID();
  const otherOwner = randomUUID();

  beforeAll(async () => {
    database = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', database.url);
    vi.stubEnv('MCP_OAUTH_ENABLED', 'false');
    const db = await import('../src/shared/database/prisma-client.js');
    prisma = db.prisma;
    policy = await import('../src/modules/mcp-auth/workspace-policy.js');
    await database.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES ($1,$1,now()),($2,$2,now())', [orgId, otherOrg]);
    await database.pool.query('INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES ($1,$2,$1,$3,now())',
      [group, orgId, JSON.stringify({ mcp: { access: true } })]);
    await database.pool.query(`INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,updated_at)
      VALUES ($1,$6,'test',$1,'owner',NULL,now()),($2,$6,'test',$2,'admin',NULL,now()),
      ($3,$6,'test',$3,'member',$8,now()),($4,$6,'test',$4,'member',NULL,now()),
      ($5,$7,'test',$5,'owner',NULL,now())`, [owner, admin, staff, noAccess, otherOwner, orgId, otherOrg, group]);
  }, 150000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await database?.close();
    vi.unstubAllEnvs();
  });

  it('checks current grants, serializes policy versions, and isolates a paused workspace', async () => {
    expect(await policy.mcpWorkspaceDenial(orgId, owner)).toBeNull();
    expect(await policy.mcpWorkspaceDenial(orgId, admin)).toBeNull();
    expect(await policy.mcpWorkspaceDenial(orgId, staff)).toBeNull();
    expect(await policy.mcpWorkspaceDenial(orgId, noAccess)).toBe('MCP_ACCESS_DENIED');
    expect(await policy.mcpWorkspaceDenial(otherOrg, owner)).toBe('MCP_ACCESS_DENIED');
    expect(await policy.readMcpWorkspacePolicy(orgId)).toMatchObject({ enabled: true, version: 0 });
    const outcomes = await Promise.all([
      policy.updateMcpWorkspacePolicy({ id: owner, orgId }, false, 0),
      policy.updateMcpWorkspacePolicy({ id: admin, orgId }, false, 0),
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await policy.readMcpWorkspacePolicy(orgId)).toMatchObject({ enabled: false, version: 1 });
    expect(await policy.mcpWorkspaceDenial(orgId, owner)).toBe('MCP_WORKSPACE_PAUSED');
    expect(await policy.mcpWorkspaceDenial(otherOrg, otherOwner)).toBeNull();
    expect(await policy.authorizeMcpDispatch({ orgId, actorId: staff })).toBe('MCP_WORKSPACE_PAUSED');
    expect((await database.pool.query("SELECT outcome FROM mcp_audit_events WHERE org_id=$1 AND operation='workspace_pause'", [orgId])).rows)
      .toEqual([{ outcome: 'success' }]);
    await policy.updateMcpWorkspacePolicy({ id: owner, orgId }, true, 1);
    expect(await policy.authorizeMcpDispatch({ orgId, actorId: staff })).toBeNull();
    await database.pool.query("UPDATE permission_groups SET grants='{}' WHERE id=$1", [group]);
    expect(await policy.authorizeMcpDispatch({ orgId, actorId: staff })).toBe('MCP_ACCESS_DENIED');
    await database.pool.query('UPDATE users SET is_active=false WHERE id=$1', [admin]);
    expect(await policy.authorizeMcpDispatch({ orgId, actorId: admin })).toBe('MCP_ACCESS_DENIED');
  });

  it.each(['pause', 'workspace revocation'] as const)('denies %s when its edit grant is removed while the request waits', async action => {
    const manager = randomUUID();
    const managerGroup = randomUUID();
    await database.pool.query('INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES ($1,$2,$1,$3,now())',
      [managerGroup, orgId, JSON.stringify({ mcp_workspace: { access: true, edit: true } })]);
    await database.pool.query(`INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,updated_at)
      VALUES ($1,$2,'test',$1,'member',$3,now())`, [manager, orgId, managerGroup]);
    const current = await policy.readMcpWorkspacePolicy(orgId);
    const connectionId = randomUUID();
    if (action === 'workspace revocation') {
      await database.pool.query(`INSERT INTO mcp_oauth_connections(id,org_id,user_id,issuer,grant_id,client_id,scopes,status,updated_at)
        VALUES ($1,$2,$3,'https://issuer.example.invalid',$1,'fixture-client',ARRAY['crm:read'],'active',now())`, [connectionId, orgId, owner]);
    }
    const settingsPath = '/api/v1/settings/mcp';
    const mutation = action === 'pause'
      ? { method: 'PATCH' as const, url: settingsPath + '/policy', payload: { enabled: !current.enabled, expectedVersion: current.version } }
      : { method: 'POST' as const, url: settingsPath + '/connections/' + connectionId + '/revoke?scope=workspace' };
    const { registerMcpWorkspaceRuntime } = await import('../src/modules/mcp-auth/routes.js');
    const app = Fastify();
    try {
      await app.register(jwt, { secret: 'mcp-workspace-policy-isolated-test-key' });
      await registerMcpWorkspaceRuntime(app);
      await app.ready();
      const token = await signFixtureAccess(app, database.pool, manager, orgId);
      const grantChange = await database.pool.connect();
      try {
        await grantChange.query('BEGIN');
        await grantChange.query('SELECT id FROM organizations WHERE id=$1 FOR NO KEY UPDATE', [orgId]);
        await grantChange.query('UPDATE permission_groups SET grants=$1 WHERE id=$2',
          [JSON.stringify({ mcp_workspace: { access: true } }), managerGroup]);
        const { rows: [connection] } = await grantChange.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        let requestFinished = false;
        const pending = app.inject({
          ...mutation,
          headers: { authorization: 'Bearer ' + token },
        }).then(response => {
          requestFinished = true;
          return response;
        });
        // The initial route check can still see the grant until the RBAC transaction commits.
        await vi.waitFor(async () => {
          if (requestFinished) return;
          const blocked = await database.pool.query(
            'SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [connection.pid]);
          expect(blocked.rowCount).toBeGreaterThan(0);
        }, { timeout: 3000 });
        await grantChange.query('COMMIT');
        const response = await pending;
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({ code: 'RBAC_FORBIDDEN' });
        if (action === 'pause') {
          expect(await policy.readMcpWorkspacePolicy(orgId)).toEqual(current);
        } else {
          const result = await database.pool.query('SELECT revoked_at FROM mcp_oauth_connections WHERE id=$1', [connectionId]);
          expect(result.rows).toEqual([{ revoked_at: null }]);
        }
      } catch (error) {
        await grantChange.query('ROLLBACK');
        throw error;
      } finally {
        grantChange.release();
      }
    } finally {
      await app.close();
    }
  });
});
