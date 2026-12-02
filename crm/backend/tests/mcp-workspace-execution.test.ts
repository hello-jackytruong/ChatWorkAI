import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { signFixtureAccess } from './auth-session-fixture.js';

const nonces = new Set<string>();
vi.mock('../src/shared/redis-client.js', () => ({ getRedis: async () => ({
  set: async (key: string) => nonces.has(key) ? null : (nonces.add(key), 'OK'),
}) }));

it.runIf(process.env.CHATBOT_DB_TEST === '1')('uses the current browser actor and disables an open internal MCP session on pause or logout', async () => {
  const db = await createChatbotDb();
  vi.stubEnv('DATABASE_URL', db.url);
  vi.stubEnv('MCP_OAUTH_ENABLED', 'false');
  vi.stubEnv('MCP_INTERNAL_ENABLED', 'true');
  const app = Fastify();
  const { prisma } = await import('../src/shared/database/prisma-client.js');
  try {
    const { authMiddleware } = await import('../src/modules/auth/auth-middleware.js');
    const { updateMcpWorkspacePolicy } = await import('../src/modules/mcp-auth/workspace-policy.js');
    const { openWorkspaceMcp } = await import('../src/modules/mcp-auth/workspace-internal.js');
    await app.register(jwt, { secret: 'local-private-assistant-fixture' });
    const read = vi.fn((id, orgId) => ({ contacts: [{ id, orgId }] }));
    app.get('/api/v1/contacts', { preHandler: authMiddleware }, req => read(req.user.id, req.user.orgId));
    const [orgId, otherOrg, owner, coworker, outsider, groupId] = Array.from({ length: 6 }, () => randomUUID());
    await db.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES($1,$1,now()),($2,$2,now())', [orgId, otherOrg]);
    await db.pool.query('INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES($1,$2,$1,$3,now())',
      [groupId, orgId, JSON.stringify({ mcp: { access: true }, contact: { access: true } })]);
    await db.pool.query(`INSERT INTO users(id,org_id,full_name,password_hash,role,permission_group_id,updated_at) VALUES
      ($1,$4,$1,'fixture','owner',NULL,now()),($2,$4,$2,'fixture','member',$6,now()),($3,$5,$3,'fixture','owner',NULL,now())`,
      [owner, coworker, outsider, orgId, otherOrg, groupId]);
    const sessions = await Promise.all([[owner, orgId], [coworker, orgId], [outsider, otherOrg]].map(async ([id, org]) =>
      app.jwt.decode(await signFixtureAccess(app, db.pool, id, org)) as { id: string; orgId: string; tv: number; sid: string }));
    const selected = ['search_contacts', 'send_message', 'delete_crm_contact'];
    const connectors = await Promise.all(sessions.map(actor => openWorkspaceMcp(app, actor, randomUUID(), selected, false)));
    try {
      for (const connector of connectors) expect(connector?.tools.map(tool => tool.name)).toEqual(['search_contacts']);
      for (let index = 0; index < sessions.length; index++) {
        const result = await connectors[index]!.call('search_contacts', {}, 'fixture-' + index);
        expect(JSON.stringify(result.output)).toContain(sessions[index].id);
        expect(JSON.stringify(result.output)).not.toContain(sessions[(index + 1) % sessions.length].id);
      }
      await updateMcpWorkspacePolicy({ id: owner, orgId }, false, 0);
      await expect(connectors[0]!.call('search_contacts', {}, 'paused')).rejects.toThrow();
      expect(await connectors[2]!.call('search_contacts', {}, 'other')).toHaveProperty('output');
      await updateMcpWorkspacePolicy({ id: owner, orgId }, true, 1);
      vi.stubEnv('MCP_INTERNAL_ENABLED', 'false');
      await expect(connectors[0]!.call('search_contacts', {}, 'disabled')).rejects.toThrow();
      expect(await openWorkspaceMcp(app, sessions[0], randomUUID(), selected, false)).toBeNull();
      vi.stubEnv('MCP_INTERNAL_ENABLED', 'true');
      await db.pool.query('UPDATE refresh_tokens SET revoked_at=now() WHERE family_id=$1', [sessions[1].sid]);
      await expect(connectors[1]!.call('search_contacts', {}, 'logged-out')).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(4);
      const { rows } = await db.pool.query(`SELECT actor_id,org_id,outcome FROM mcp_audit_events WHERE source='internal'`);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ actor_id: owner, org_id: orgId, outcome: 'denied' }),
        expect.objectContaining({ actor_id: coworker, org_id: orgId, outcome: 'denied' }),
        expect.objectContaining({ actor_id: outsider, org_id: otherOrg, outcome: 'success' }),
      ]));
    } finally {
      await Promise.all(connectors.map(connector => connector?.close()));
    }
  } finally {
    await app.close();
    await prisma.$disconnect();
    await db.close();
    vi.unstubAllEnvs();
  }
}, 90_000);
