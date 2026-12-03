import { randomUUID } from 'node:crypto';
import jwt from '@fastify/jwt';
import Fastify, { type InjectOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { signFixtureAccess } from './auth-session-fixture.js';
import { createChatbotDb } from './chatbot-db-fixture.js';

const base = '/api/v1/settings/mcp/token-templates';
const draft = {
  name: 'Hỗ trợ khách hàng', description: 'Tra cứu khách hàng và trả lời trong inbox.',
  groupIds: ['crm_search'], includeTools: ['send_message'], excludeTools: ['list_appointments'],
  requiredTools: ['search_contacts', 'send_message'],
};

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('workspace MCP token templates on isolated PostgreSQL', () => {
  const orgId = randomUUID();
  const otherOrg = randomUUID();
  const owner = randomUUID();
  const admin = randomUUID();
  const issuer = randomUUID();
  const noGrant = randomUUID();
  const outsider = randomUUID();
  const issuerGroup = randomUUID();
  let database: Awaited<ReturnType<typeof createChatbotDb>>;
  let app: ReturnType<typeof Fastify>;
  let db: typeof import('../src/shared/database/prisma-client.js');
  let withTenant: typeof import('../src/shared/tenant/tenant-context.js').withTenant;
  let resolveTokenTemplate: typeof import('../src/modules/mcp-auth/workspace-token-templates.js').resolveTokenTemplate;
  let owners: string;
  let admins: string;
  let issuers: string;
  let denied: string;
  let outsiders: string;

  beforeAll(async () => {
    database = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', database.url);
    db = await import('../src/shared/database/prisma-client.js');
    ({ withTenant } = await import('../src/shared/tenant/tenant-context.js'));
    ({ resolveTokenTemplate } = await import('../src/modules/mcp-auth/workspace-token-templates.js'));
    const { mountMcpWorkspaceTokenTemplates } = await import('../src/modules/mcp-auth/workspace-token-template-routes.js');
    await database.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES ($1,$1,now()),($2,$2,now())', [orgId, otherOrg]);
    await database.pool.query('INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES ($1,$2,$1,$3,now())',
      [issuerGroup, orgId, JSON.stringify({ mcp: { access: true }, mcp_token: { create: true } })]);
    await database.pool.query(`INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,password_changed_at,updated_at)
      VALUES ($1,$6,'test',$1,'owner',NULL,now(),now()),($2,$6,'test',$2,'admin',NULL,now(),now()),
             ($3,$6,'test',$3,'member',$8,now(),now()),($4,$6,'test',$4,'member',NULL,now(),now()),
             ($5,$7,'test',$5,'owner',NULL,now(),now())`, [owner, admin, issuer, noGrant, outsider, orgId, otherOrg, issuerGroup]);
    app = Fastify();
    await app.register(jwt, { secret: 'mcp-workspace-templates-isolated-test-key' });
    mountMcpWorkspaceTokenTemplates(app);
    await app.ready();
    [owners, admins, issuers, denied, outsiders] = await Promise.all([
      signFixtureAccess(app, database.pool, owner, orgId), signFixtureAccess(app, database.pool, admin, orgId),
      signFixtureAccess(app, database.pool, issuer, orgId), signFixtureAccess(app, database.pool, noGrant, orgId),
      signFixtureAccess(app, database.pool, outsider, otherOrg),
    ]);
  }, 150_000);

  afterAll(async () => {
    await app?.close();
    await db?.prisma.$disconnect();
    await database?.close();
    vi.unstubAllEnvs();
  });

  function request(token: string, method: InjectOptions['method'] = 'GET', payload?: object, id?: string) {
    return app.inject({ method, url: id ? `${base}/${id}` : base, payload, headers: { authorization: 'Bearer ' + token } });
  }

  async function create(input = draft, token = owners) {
    const response = await request(token, 'POST', input);
    expect(response.statusCode, response.body).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    return response.json().item;
  }

  function resolve(id: string, version: number, workspace = orgId) {
    return withTenant(workspace, () => db.tenantTransaction(tx => resolveTokenTemplate(tx, workspace, id, version)));
  }

  it('lists four versioned built-ins and limits the reply template to the requested write tool', async () => {
    const { patToolDefinition, patToolGroups } = await import('../src/modules/mcp-auth/token-catalog.js');
    const result = await request(issuers);
    expect(result.statusCode, result.body).toBe(200);
    const { items } = result.json<{
      items: Array<{ groupIds: string[]; includeTools: string[]; excludeTools: string[]; requiredTools: string[] }>;
    }>();
    expect(items).toEqual([
      expect.objectContaining({ id: 'customer-support-read', source: 'builtin', version: 1 }),
      expect.objectContaining({ id: 'customer-support-reply', source: 'builtin', version: 1 }),
      expect.objectContaining({ id: 'crm-reporting', source: 'builtin', version: 1 }),
      expect.objectContaining({ id: 'zalo-nick-operations', source: 'builtin', version: 1 }),
    ]);
    for (const { groupIds, includeTools, excludeTools, requiredTools } of items) {
      const groups = patToolGroups.filter(group => groupIds.includes(group.id));
      expect(groups).toHaveLength(groupIds.length);
      const selected = new Set([...groups.flatMap(group => group.tools.map(tool => tool.name)), ...includeTools]);
      for (const name of excludeTools) selected.delete(name);
      for (const name of [...includeTools, ...requiredTools]) {
        expect(selected.has(name)).toBe(true);
        expect(patToolDefinition(name)).toBeDefined();
        expect(patToolDefinition(name)?.webPath).toBeUndefined();
      }
    }
    const required = ['search_contacts', 'list_appointments', 'list_conversations', 'list_conversation_messages', 'send_message'];
    expect(await resolve('customer-support-reply', 1)).toMatchObject({
      groupIds: ['crm_search', 'inbox_read'], includeTools: ['send_message'], requiredTools: required,
    });
    await expect(resolve('customer-support-reply', 2)).rejects.toMatchObject({ statusCode: 409, code: 'MCP_TOKEN_SELECTION_CHANGED' });
    expect((await request(owners, 'PATCH', { expectedVersion: 1, archived: true }, 'customer-support-reply')).statusCode).toBe(404);
  });

  it('admits new tools within the read group scope while excluding different scopes', async () => {
    const { patToolGroups } = await import('../src/modules/mcp-auth/token-catalog.js');
    const group = patToolGroups.find(item => item.id === 'crm_search')!;
    const original = [...group.tools];
    const tools = group.tools as Array<(typeof group.tools)[number]>;
    tools.push({ ...tools[0], name: 'fixture_read_tool' }, { ...tools[0], name: 'fixture_write_tool', scope: 'crm:write' },
      { ...tools[0], name: 'fixture_nick_tool', nick: { permission: 'read' } });
    try {
      const selection = await resolve('customer-support-read', 1);
      expect(selection.groupIds).toContain('crm_search');
      expect(selection.excludeTools).toContain('fixture_write_tool');
      expect(selection.excludeTools).toContain('fixture_nick_tool');
      expect(selection.excludeTools).not.toContain('fixture_read_tool');
    } finally {
      tools.splice(0, tools.length, ...original);
    }
  });

  it('lists only same-workspace templates, permits issuers to read, and restricts mutations', async () => {
    const item = await create();
    const copy = await create({ ...draft, name: 'Hỗ trợ khách hàng (bản sao)' }, admins);
    expect(item).toEqual({ ...draft, id: expect.any(String), version: 1, source: 'workspace' });
    expect(copy.id).not.toBe(item.id);
    expect((await request(issuers)).json().items).toContainEqual(item);
    expect((await request(denied)).statusCode).toBe(403);
    expect((await request('zcrm_mcp_' + 'a'.repeat(64))).statusCode).toBe(401);
    expect((await request(issuers, 'POST', draft)).statusCode).toBe(403);
    expect((await request(issuers, 'PATCH', { expectedVersion: 1, name: 'Không thể sửa' }, item.id)).statusCode).toBe(403);
    expect((await request(outsiders)).json().items).not.toContainEqual(item);
    expect((await request(outsiders, 'PATCH', { expectedVersion: 1, archived: true }, item.id)).statusCode).toBe(404);
    await expect(resolve(item.id, 1, otherOrg)).rejects.toMatchObject({ statusCode: 404, code: 'MCP_TOKEN_TEMPLATE_NOT_FOUND' });
    expect(await resolve(item.id, 1)).toEqual({ groupIds: draft.groupIds, includeTools: draft.includeTools,
      excludeTools: draft.excludeTools, requiredTools: draft.requiredTools });
  });

  it('rejects duplicate active names, unrecognized catalog IDs, secrets and issuance-specific fields', async () => {
    const input = { ...draft, name: '  Báo cáo nội bộ  ' };
    expect((await create(input)).name).toBe('Báo cáo nội bộ');
    const overlap = await create({ ...draft, name: 'Mẫu loại trừ lịch hẹn', includeTools: ['list_appointments', 'send_message'] });
    expect(await resolve(overlap.id, overlap.version)).toMatchObject({
      includeTools: ['list_appointments', 'send_message'], excludeTools: ['list_appointments'],
    });
    const duplicate = await request(owners, 'POST', { ...input, name: 'BÁO   CÁO  NỘI BỘ'.normalize('NFD') });
    expect(duplicate.statusCode, duplicate.body).toBe(409);
    expect(duplicate.json()).toMatchObject({
      code: 'MCP_TOKEN_TEMPLATE_NAME_TAKEN',
    });
    for (const extra of [
      { secret: 'credential' }, { description: 'zcrm_mcp_' + 'a'.repeat(64) }, { userId: issuer },
      { nickSelection: { mode: 'selected', accountIds: [randomUUID()] } }, { orgId: otherOrg },
      { groupIds: ['nonexistent'] }, { includeTools: ['unknown_tool'] }, { includeTools: ['send_message', 'send_message'] },
      { requiredTools: ['list_appointments'] }, { requiredTools: ['get_crm_report'] },
    ]) {
      const response = await request(owners, 'POST', { ...input, name: 'Không hợp lệ', ...extra });
      expect(response.statusCode, response.body).toBe(400);
    }
  });

  it('saves an explicit Full selection larger than the legacy 512-tool limit', async () => {
    const { patToolGroups } = await import('../src/modules/mcp-auth/token-catalog.js');
    const group = patToolGroups.find(item => item.id === 'crm_search')!;
    const tools = group.tools as Array<(typeof group.tools)[number]>;
    const originalLength = tools.length;
    const catalogNames = Array.from({ length: 2049 }, (_, index) => 'fixture_catalog_tool_' + index);
    const includeTools = catalogNames.slice(0, 513);
    tools.push(...catalogNames.map(name => ({ ...tools[0], name })));
    try {
      const item = await create({ name: 'Mẫu Full', description: '', groupIds: [], includeTools,
        excludeTools: [], requiredTools: includeTools });
      expect(item.includeTools).toEqual(includeTools);
      expect(item.requiredTools).toEqual(includeTools);
      expect((await request(owners, 'POST', { name: 'Mẫu vượt giới hạn', includeTools: catalogNames })).statusCode).toBe(400);
    } finally {
      tools.splice(originalLength);
    }
  });

  it('serializes updates and archive against resolution and records only audit operation and ID', async () => {
    const item = await create({ ...draft, name: 'Mẫu cần cập nhật' });
    const responses = await Promise.all([
      request(owners, 'PATCH', { expectedVersion: 1, description: 'Mô tả đã sửa một' }, item.id),
      request(admins, 'PATCH', { expectedVersion: 1, description: 'Mô tả đã sửa hai' }, item.id),
    ]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
    expect(responses.find(response => response.statusCode === 409)?.json()).toMatchObject({ code: 'MCP_TOKEN_TEMPLATE_CHANGED' });
    await expect(resolve(item.id, 1)).rejects.toMatchObject({ statusCode: 409, code: 'MCP_TOKEN_SELECTION_CHANGED' });
    expect((await request(owners, 'PATCH', { expectedVersion: 2, archived: true }, item.id)).json().item.version).toBe(3);
    expect((await request(issuers)).json().items.map((record: { id: string }) => record.id)).not.toContain(item.id);
    await expect(resolve(item.id, 2)).rejects.toMatchObject({ statusCode: 409, code: 'MCP_TOKEN_SELECTION_CHANGED' });
    const audits = await database.pool.query(`SELECT operation, details FROM mcp_audit_events
      WHERE org_id=$1 AND details->>'resourceId'=$2 ORDER BY created_at`, [orgId, item.id]);
    expect(audits.rows).toEqual(['create', 'update', 'archive'].map(action => ({
      operation: 'token_template_' + action, details: { resourceType: 'token_template', resourceId: item.id },
    })));
    expect((await create({ ...draft, name: item.name })).id).not.toBe(item.id);
  });
});
