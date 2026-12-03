import { createHash, randomUUID } from 'node:crypto';
import jwt from '@fastify/jwt';
import Fastify, { type InjectOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { signFixtureAccess } from './auth-session-fixture.js';
import { createChatbotDb } from './chatbot-db-fixture.js';

const base = '/api/v1/settings/mcp';
const report = { tool: 'get_crm_report', operation: 'GET /api/v1/reports/messages', url: '/api/v1/reports/messages' };
const input = { label: 'Reports for Codex', scopes: ['crm:read'], toolGroups: ['reports_read'] };
const day = 86_400_000;

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('workspace MCP access token lifecycle on isolated PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof createChatbotDb>>;
  let app: ReturnType<typeof Fastify>;
  let service: typeof import('../src/modules/mcp-auth/workspace-tokens.js');
  let policy: typeof import('../src/modules/mcp-auth/workspace-policy.js');
  let prisma: typeof import('../src/shared/database/prisma-client.js').prisma;
  let ownerJwt: string;
  let memberJwt: string;
  let outsiderJwt: string;
  let enabled = true;
  let issuanceEnabled = true;
  const orgId = randomUUID();
  const outsiderOrg = randomUUID();
  const owner = randomUUID();
  const member = randomUUID();
  const outsider = randomUUID();
  const memberGroup = randomUUID();
  const firstNick = randomUUID();
  const secondNick = randomUUID();
  const outsiderNick = randomUUID();
  const workspaceGrants = { mcp: { access: true }, engagement_score: { access: true, view_all: true } };

  beforeAll(async () => {
    database = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', database.url);
    prisma = (await import('../src/shared/database/prisma-client.js')).prisma;
    service = await import('../src/modules/mcp-auth/workspace-tokens.js');
    policy = await import('../src/modules/mcp-auth/workspace-policy.js');
    const routes = await import('../src/modules/mcp-auth/workspace-token-routes.js');
    await database.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES ($1,$1,now()),($2,$2,now())', [orgId, outsiderOrg]);
    await database.pool.query('INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES ($1,$2,$1,$3,now())',
      [memberGroup, orgId, JSON.stringify(workspaceGrants)]);
    await database.pool.query(`INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,password_changed_at,updated_at)
      VALUES ($1,$4,'test',$1,'owner',NULL,now(),now()),($2,$4,'test',$2,'member',$6,now(),now()),
             ($3,$5,'test',$3,'owner',NULL,now(),now())`, [owner, member, outsider, orgId, outsiderOrg, memberGroup]);
    await database.pool.query(`INSERT INTO zalo_accounts(id,org_id,owner_user_id)
      VALUES ($1,$4,$6),($2,$4,$6),($3,$5,$7)`,
      [firstNick, secondNick, outsiderNick, orgId, outsiderOrg, owner, outsider]);
    app = Fastify();
    await app.register(jwt, { secret: 'mcp-workspace-token-isolated-test-key' });
    routes.mountMcpWorkspaceTokens(app, { patEnabled: () => enabled, issuanceEnabled: () => issuanceEnabled });
    await app.ready();
    [ownerJwt, memberJwt, outsiderJwt] = await Promise.all([
      signFixtureAccess(app, database.pool, owner, orgId), signFixtureAccess(app, database.pool, member, orgId),
      signFixtureAccess(app, database.pool, outsider, outsiderOrg),
    ]);
  }, 150000);

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    await database?.close();
    vi.unstubAllEnvs();
  });

  function request(token: string, path: string, method: InjectOptions['method'] = 'GET', payload?: object) {
    return app.inject({ url: base + path, method, payload, headers: { authorization: 'Bearer ' + token } });
  }

  async function create(payload: object = input, token = ownerJwt) {
    const response = await request(token, '/tokens', 'POST', payload);
    expect(response.statusCode, response.body).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    return response.json();
  }

  it('issues mixed rights using per-tool nick ceilings and freezes authority across ACL changes and rotation', async () => {
    vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'true');
    const actor = { orgId, id: owner };
    const nickGrants = { read: [firstNick, secondNick].sort(), chat: [secondNick], admin: [] };
    const grants = { ...workspaceGrants, contact: { access: true }, conversation: { access: true, edit: true } };
    const conversations = [randomUUID(), randomUUID()];
    const payload = {
      label: 'Mixed workflow', principalType: 'service', userId: member,
      selection: { mode: 'custom', groupIds: [], includeTools: ['search_contacts', 'list_conversations', 'send_message', report.tool], excludeTools: [] },
      nickSelection: { mode: 'selected', accountIds: [firstNick, secondNick] },
    } as const;
    await database.pool.query('UPDATE permission_groups SET grants=$2 WHERE id=$1', [memberGroup, JSON.stringify(grants)]);
    await database.pool.query(`INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission)
      VALUES ($1,$3,$5,'read'),($2,$4,$5,'chat')`, [randomUUID(), randomUUID(), firstNick, secondNick, member]);
    await database.pool.query(`INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id)
      VALUES ($1,$3,$4,$1),($2,$3,$5,$2)`, [...conversations, orgId, firstNick, secondNick]);
    try {
      const preview = await service.previewCombinedMcpToken(actor, payload, () => true);
      expect(preview).toMatchObject({ scopeMode: 'mixed', nickGrants,
        requiresPartialConfirmation: true,
        excluded: [expect.objectContaining({ tool: 'send_message', accountId: firstNick })] });
      expect(preview.tools).toContainEqual(expect.objectContaining({ name: 'send_message', nickPermission: 'chat',
        operations: [{ method: 'POST', path: '/api/v1/conversations/:id/messages' }] }));
      const mint = { ...payload, selectionVersion: preview.selectionVersion };
      await expect(service.issueCombinedMcpToken(actor, mint, () => true)).rejects.toMatchObject({ statusCode: 400 });
      const { token, secret } = await service.issueCombinedMcpToken(actor, { ...mint, acceptPartial: true }, () => true);
      const stored = (await database.pool.query(`SELECT tools, scopes, operations, operation_grants, combined_snapshot
        FROM mcp_access_tokens WHERE id=$1`, [token.id])).rows[0];
      expect(stored).toMatchObject({ tools: [], scopes: [], operations: [], operation_grants: [],
        combined_snapshot: { version: 2, nickGrants } });
      const previousSnapshot = { ...stored.combined_snapshot, version: 1, tools: preview.tools.map(tool => ({ ...tool,
        operations: tool.operations.map(operation => ({ ...operation, requiresApproval: tool.name === 'send_message' })),
      })) };
      await database.pool.query('UPDATE mcp_access_tokens SET combined_snapshot=$2 WHERE id=$1', [token.id, JSON.stringify(previousSnapshot)]);
      expect(await service.authenticateMcpPat(secret)).toMatchObject({ tools: preview.tools.map(tool => tool.name) });
      const dispatch = { orgId, actorId: member, connectionId: token.id, generation: 0 };
      const search = { ...dispatch, tool: 'search_contacts', operation: 'GET /api/v1/contacts', url: '/api/v1/contacts' };
      const inbox = { ...dispatch, tool: 'list_conversations', operation: 'GET /api/v1/conversations', url: '/api/v1/conversations' };
      const send = (index: number) => ({ ...dispatch, tool: 'send_message', operation: 'POST /api/v1/conversations/:id/messages',
        url: '/api/v1/conversations/' + conversations[index] + '/messages' });
      const workspaceScope = vi.fn();
      const inboxScope = vi.fn();
      expect(await service.validateMcpPatDispatch(search, undefined, workspaceScope)).toBe(true);
      expect(workspaceScope).not.toHaveBeenCalled();
      expect(await service.validateMcpPatDispatch(inbox, undefined, inboxScope)).toBe(true);
      expect(inboxScope).toHaveBeenCalledWith(nickGrants.read);
      expect(await service.validateMcpPatDispatch(send(0))).toBe(false);
      expect(await service.validateMcpPatDispatch(send(1))).toBe(true);
      const { patToolDefinition } = await import('../src/modules/mcp-auth/token-catalog.js');
      const searchDefinition = patToolDefinition('search_contacts')!;
      const originalOperations = searchDefinition.operations;
      const addedOperation = 'GET /api/v1/contacts/:id';
      try {
        searchDefinition.operations = [...originalOperations, addedOperation];
        const refreshed = await service.previewCombinedMcpToken(actor, payload, () => true);
        expect(refreshed.tools.find(tool => tool.name === 'search_contacts')?.operations).toContainEqual({
          method: 'GET', path: '/api/v1/contacts/:id',
        });
        expect(await service.validateMcpPatDispatch({ ...search, operation: addedOperation, url: '/api/v1/contacts/fixture' })).toBe(false);
        searchDefinition.nick = { permission: 'read' };
        expect(await service.validateMcpPatDispatch(search)).toBe(false);
        expect(await service.validateMcpPatDispatch(inbox)).toBe(true);
      } finally {
        searchDefinition.operations = originalOperations;
        delete searchDefinition.nick;
      }
      await database.pool.query(`UPDATE zalo_account_access SET permission='chat' WHERE zalo_account_id=$1 AND user_id=$2`, [firstNick, member]);
      expect(await service.validateMcpPatDispatch(send(0))).toBe(false);
      const rotated = await service.rotateMcpToken(actor, 'workspace', token.id, { expectedGeneration: 0 }, () => true);
      expect(await service.authenticateMcpPat(secret)).toBeNull();
      expect((await service.authenticateMcpPat(rotated.secret))?.nickAccountsByTool.get('send_message')).toEqual([secondNick]);
      const workerSend = { ...send(1), generation: 1, source: 'pat' as const, scope: 'crm:write' as const };
      const workerScope = vi.fn();
      expect(await policy.authorizeMcpDispatch(workerSend, true, workerScope)).toBeNull();
      expect(workerScope).toHaveBeenCalledWith([secondNick]);
      await database.pool.query('DELETE FROM zalo_account_access WHERE zalo_account_id=$1 AND user_id=$2', [secondNick, member]);
      expect(await policy.authorizeMcpDispatch(workerSend)).toBe('MCP_CONNECTION_REVOKED');
      const narrowed = await service.authenticateMcpPat(rotated.secret);
      expect(narrowed?.tools).toEqual(expect.arrayContaining(['search_contacts', 'list_conversations']));
      expect(narrowed?.tools).not.toEqual(expect.arrayContaining([report.tool]));
      expect(narrowed?.tools).not.toEqual(expect.arrayContaining(['send_message']));
      vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'false');
      await expect(service.previewCombinedMcpToken(actor, payload, () => true)).rejects.toMatchObject({
        statusCode: 403, code: 'MCP_TOKEN_ISSUANCE_DISABLED',
      });
      expect(await service.authenticateMcpPat(rotated.secret)).toMatchObject({ denied: 'mcp_access_denied' });
      expect(await policy.authorizeMcpDispatch({ ...search, generation: 1, source: 'pat', scope: 'crm:read' }))
        .toBe('MCP_CONNECTION_REVOKED');
      expect(await service.getMcpToken({ orgId }, token.id, true)).toMatchObject({ status: 'disabled', granted: { nickGrants } });
      await expect(service.rotateMcpToken(actor, 'workspace', token.id, { expectedGeneration: 1 }, () => true))
        .rejects.toMatchObject({ statusCode: 403 });
      await service.revokeMcpToken(actor, 'workspace', token.id);
    } finally {
      vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'false');
      await database.pool.query('DELETE FROM conversations WHERE id=ANY($1)', [conversations]);
      await database.pool.query('DELETE FROM zalo_account_access WHERE user_id=$1 AND zalo_account_id=ANY($2)', [member, [firstNick, secondNick]]);
      await database.pool.query('UPDATE permission_groups SET grants=$2 WHERE id=$1', [memberGroup, JSON.stringify(workspaceGrants)]);
    }
  });

  it('recomputes all eligible nicks at issuance and rejects a foreign selected nick', async () => {
    vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'true');
    const actor = { orgId, id: owner };
    const payload = { label: 'All eligible', principalType: 'personal', selection: {
      mode: 'custom', groupIds: ['inbox_read'], includeTools: [], excludeTools: ['list_conversation_messages'],
    }, nickSelection: { mode: 'allEligible' } } as const;
    const added = randomUUID();
    try {
      const preview = await service.previewCombinedMcpToken(actor, payload, () => true);
      expect(preview.tools.map(item => item.name)).toEqual(['list_conversations']);
      await database.pool.query('INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES ($1,$2,$3)', [added, orgId, owner]);
      await expect(service.issueCombinedMcpToken(actor, { ...payload, selectionVersion: preview.selectionVersion }, () => true))
        .rejects.toMatchObject({ statusCode: 409, code: 'MCP_TOKEN_SELECTION_CHANGED' });
      await expect(service.previewCombinedMcpToken(actor, { ...payload,
        nickSelection: { mode: 'selected', accountIds: [outsiderNick] } }, () => true)).rejects.toMatchObject({ statusCode: 403 });
      const selectedPayload = { ...payload, nickSelection: { mode: 'selected', accountIds: [added] } } as const;
      const selectedPreview = await service.previewCombinedMcpToken(actor, selectedPayload, () => true);
      await database.pool.query('DELETE FROM zalo_accounts WHERE id=$1', [added]);
      await expect(service.issueCombinedMcpToken(actor, { ...selectedPayload, selectionVersion: selectedPreview.selectionVersion }, () => true))
        .rejects.toMatchObject({ statusCode: 409, code: 'MCP_TOKEN_SELECTION_CHANGED' });
    } finally {
      vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'false');
      await database.pool.query('DELETE FROM zalo_accounts WHERE id=$1', [added]);
    }
  });

  it('resolves Full on the server and fails closed on an unknown or malformed snapshot', async () => {
    vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'true');
    const actor = { orgId, id: owner };
    const payload = { label: 'Full PAT', principalType: 'personal', selection: { mode: 'full' },
      nickSelection: { mode: 'allEligible' } } as const;
    try {
      const preview = await service.previewCombinedMcpToken(actor, payload, () => true);
      expect(preview.scopeMode).toBe('mixed');
      expect(preview.tools.map(item => item.name)).toEqual(expect.arrayContaining([
        'list_zalo_accounts', 'get_my_crm_profile', 'list_saved_reports', 'search_contacts',
      ]));
      expect(preview.excluded).toEqual(expect.arrayContaining([
        expect.objectContaining({ tool: 'send_attachments', code: 'tool_unavailable' }),
        expect.objectContaining({ tool: 'forward_message', code: 'web_only' }),
      ]));
      const { token, secret } = await service.issueCombinedMcpToken(actor, {
        ...payload, selectionVersion: preview.selectionVersion, acceptPartial: true,
      }, () => true);
      const auth = await service.authenticateMcpPat(secret);
      expect(auth?.tools).toEqual(preview.tools.map(tool => tool.name));
      const dispatch = { orgId, actorId: owner, connectionId: token.id, generation: 0, ...report };
      expect(await service.validateMcpPatDispatch(dispatch)).toBe(true);
      for (const mutation of [
        "jsonb_set(combined_snapshot, '{version}', '99')",
        "jsonb_set(combined_snapshot, '{version}', '1') - 'nickGrants'",
      ]) {
        await database.pool.query(`UPDATE mcp_access_tokens SET combined_snapshot=${mutation} WHERE id=$1`, [token.id]);
        expect(await service.authenticateMcpPat(secret)).toMatchObject({ denied: 'mcp_access_denied' });
        expect(await service.validateMcpPatDispatch(dispatch)).toBe(false);
      }
      await service.revokeMcpToken(actor, 'mine', token.id);
    } finally {
      vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'false');
    }
  });

  it('keeps restricted delegation limited to eligible nick tools in Full and refuses a mixed custom delegation', async () => {
    vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'true');
    const actor = { orgId, id: member };
    const target = randomUUID();
    const grants = { ...workspaceGrants, mcp_workspace: { access: true, edit: true }, mcp_token: { create: true },
      contact: { access: true }, conversation: { access: true } };
    await database.pool.query('UPDATE permission_groups SET grants=$2 WHERE id=$1', [memberGroup, JSON.stringify(grants)]);
    await database.pool.query(`INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,password_changed_at,updated_at)
      VALUES ($1,$2,'test',$1,'member',$3,now(),now())`, [target, orgId, memberGroup]);
    await database.pool.query(`INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission)
      VALUES ($1,$3,$4,'read'),($2,$3,$5,'read')`, [randomUUID(), randomUUID(), firstNick, member, target]);
    const payload = { label: 'Restricted delegation', principalType: 'service', userId: target,
      nickSelection: { mode: 'selected', accountIds: [firstNick] } } as const;
    try {
      const full = await service.previewCombinedMcpToken(actor, { ...payload, selection: { mode: 'full' } }, () => true);
      expect(full.scopeMode).toBe('nick');
      expect(full.tools.map(item => item.name)).toContain('get_conversation');
      expect(full.excluded).toEqual(expect.arrayContaining([
        expect.objectContaining({ tool: 'search_contacts', code: 'missing_permission' }),
        expect.objectContaining({ tool: 'get_my_crm_profile', code: 'personal_only' }),
      ]));
      await expect(service.previewCombinedMcpToken(actor, { ...payload, selection: { mode: 'custom',
        groupIds: [], includeTools: ['get_conversation', 'search_contacts'], excludeTools: [],
      } }, () => true)).rejects.toMatchObject({ statusCode: 403, code: 'RBAC_FORBIDDEN' });
    } finally {
      await database.pool.query('DELETE FROM zalo_account_access WHERE user_id=ANY($1) AND zalo_account_id=$2', [[member, target], firstNick]);
      await database.pool.query('DELETE FROM users WHERE id=$1', [target]);
      await database.pool.query('UPDATE permission_groups SET grants=$2 WHERE id=$1', [memberGroup, JSON.stringify(workspaceGrants)]);
      vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'false');
    }
  });

  it('previews the remaining rights of a saved template after tools and groups leave the catalog', async () => {
    vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'true');
    const actor = { orgId, id: owner };
    const templateId = randomUUID();
    await database.pool.query(`INSERT INTO mcp_token_templates (id,org_id,name,normalized_name,description,
      group_ids,include_tools,exclude_tools,required_tools,created_by,updated_by,updated_at)
      VALUES ($1,$2,'Older support','older support','',ARRAY['retired_group'],
        ARRAY['search_contacts','retired_tool'],ARRAY['retired_exclusion'],ARRAY['retired_tool','retired_required'],$3,$3,now())`,
    [templateId, orgId, owner]);
    const payload = { label: 'Older support PAT', principalType: 'personal',
      selection: { mode: 'template', templateId, templateVersion: 1 }, nickSelection: { mode: 'none' } } as const;
    try {
      const preview = await service.previewCombinedMcpToken(actor, payload, () => true);
      expect(preview.tools.map(tool => tool.name)).toEqual(['search_contacts']);
      expect(preview.missingRequiredTools).toEqual(['retired_tool', 'retired_required']);
      expect(preview.excluded).toEqual(expect.arrayContaining([
        { groupId: 'retired_group', code: 'tool_unavailable' },
        { tool: 'retired_tool', code: 'tool_unavailable' },
        { tool: 'retired_required', code: 'tool_unavailable' },
      ]));
      expect(preview.requiresPartialConfirmation).toBe(true);
      await expect(service.previewCombinedMcpToken(actor, { ...payload, selection: {
        mode: 'custom', groupIds: ['retired_group'], includeTools: ['search_contacts'], excludeTools: [],
      } }, () => true)).rejects.toMatchObject({ statusCode: 400, code: 'MCP_TOKEN_SCOPE_UNAVAILABLE' });
      const issued = await service.issueCombinedMcpToken(actor, {
        ...payload, selectionVersion: preview.selectionVersion, acceptPartial: true,
      }, () => true);
      expect((await service.authenticateMcpPat(issued.secret))?.tools).toEqual(['search_contacts']);
      await service.revokeMcpToken(actor, 'mine', issued.token.id);
    } finally {
      vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'false');
      await database.pool.query('DELETE FROM mcp_token_templates WHERE id=$1', [templateId]);
    }
  });

  it('previews and issues only explicit tools, preserving the selection when catalog or token state changes', async () => {
    const selection = { ...input, toolNames: [report.tool] };
    expect((await request(ownerJwt, '/tokens', 'POST', selection)).statusCode).toBe(400);
    const preview = await request(ownerJwt, '/tokens/preview', 'POST', selection);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ tools: [report.tool], scopes: ['crm:read'], toolGroups: ['reports_read'],
      zaloAccountIds: [], selectionVersion: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(preview.json()).not.toHaveProperty('secret');
    const selectionVersion = preview.json().selectionVersion;
    const changed = await request(ownerJwt, '/tokens', 'POST', {
      ...selection, selectionVersion, toolNames: ['get_crm_dashboard'],
    });
    expect(changed.statusCode).toBe(409);
    const issued = await create({ ...selection, selectionVersion });
    expect(issued.token.tools).toEqual([report.tool]);
    expect((await service.authenticateMcpPat(issued.secret))?.tools).toEqual([report.tool]);
    expect((await request(ownerJwt, '/tokens/' + issued.token.id + '/revoke', 'POST')).statusCode).toBe(200);
  });

  it('shows tool-level eligibility and keeps the rollout flag independent from existing tokens', async () => {
    const catalog = await request(ownerJwt, '/token-catalog');
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json().accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: firstNick, permissions: ['read', 'chat', 'admin'] }),
    ]));
    expect(catalog.json().accounts.map((nick: { id: string }) => nick.id)).not.toContain(outsiderNick);
    expect(catalog.json().groups.flatMap((group: { tools: unknown[] }) => group.tools)).toContainEqual(
      expect.objectContaining({ name: 'forward_message', available: false, reason: 'web_only' }),
    );
    expect((await request(ownerJwt, '/token-catalog?userId=' + outsider)).statusCode).toBe(403);
    const original = await create();
    const inboxInput = { label: 'Read one inbox', scopes: ['crm:read'], toolGroups: ['inbox_read'], zaloAccountIds: [firstNick] };
    expect((await request(ownerJwt, '/tokens', 'POST', inboxInput)).json()).toMatchObject({ code: 'MCP_TOKEN_PREVIEW_REQUIRED' });
    const inboxPreview = await request(ownerJwt, '/tokens/preview', 'POST', inboxInput);
    expect(inboxPreview.statusCode, inboxPreview.body).toBe(200);
    const inbox = await create({ ...inboxInput, selectionVersion: inboxPreview.json().selectionVersion });
    expect((await service.authenticateMcpPat(inbox.secret))?.tools).toContain('list_conversation_messages');
    vi.stubEnv('MCP_PAT_INBOX_ENABLED', 'false');
    try {
      expect(await service.authenticateMcpPat(inbox.secret)).toMatchObject({ denied: 'mcp_access_denied' });
      expect(await service.authenticateMcpPat(original.secret)).toMatchObject({ tools: expect.arrayContaining([report.tool]) });
    } finally {
      vi.stubEnv('MCP_PAT_INBOX_ENABLED', 'true');
      await request(ownerJwt, '/tokens/' + original.token.id + '/revoke', 'POST');
      await request(ownerJwt, '/tokens/' + inbox.token.id + '/revoke', 'POST');
    }
  });

  it('reads pre-expansion rows and leaves new rights unusable to an old replica', async () => {
    const { token, secret } = await create(input);
    const stored = (await database.pool.query(
      'SELECT operation_grants, operations FROM mcp_access_tokens WHERE id=$1', [token.id])).rows[0];
    expect(stored.operations).toEqual([]);
    expect(stored.operation_grants).toContain(report.tool + ' ' + report.operation);
    await database.pool.query(`UPDATE mcp_access_tokens SET
      tools=ARRAY[$2,'delete_saved_report'], scopes=ARRAY['crm:read','crm:write'],
      operation_grants=ARRAY[]::text[], operations=ARRAY[$3,'DELETE /api/v1/saved-reports/:id'] WHERE id=$1`,
      [token.id, report.tool, report.operation]);
    expect((await service.authenticateMcpPat(secret))?.tools).toEqual([report.tool]);
    const dispatch = { orgId, actorId: owner, connectionId: token.id, generation: token.generation };
    expect(await service.validateMcpPatDispatch({ ...dispatch, ...report })).toBe(true);
    expect(await service.validateMcpPatDispatch({ ...dispatch, tool: 'delete_saved_report',
      operation: 'DELETE /api/v1/saved-reports/:id', url: '/api/v1/saved-reports/test-report' })).toBe(false);
    await request(ownerJwt, '/tokens/' + token.id + '/revoke', 'POST');
  });

  it('stores only a verifier, lists with tenant and owner predicates, and rejects PAT management access', async () => {
    expect((await request(memberJwt, '/tokens', 'POST', input)).json()).toMatchObject({ code: 'RBAC_FORBIDDEN' });
    const before = Date.now();
    const { token, secret } = await create();
    expect(secret).toMatch(/^zcrm_mcp_[0-9a-f]{64}$/);
    expect(token).toMatchObject({ userId: owner, createdBy: owner, principalType: 'personal', status: 'active', generation: 0 });
    expect(Date.parse(token.expiresAt)).toBeGreaterThanOrEqual(before + 30 * day);
    expect(Date.parse(token.expiresAt) - Date.parse(token.issuedAt)).toBe(30 * day);
    const row = (await database.pool.query('SELECT * FROM mcp_access_tokens WHERE id=$1', [token.id])).rows[0];
    const hash = createHash('sha256').update(secret).digest('hex');
    expect(row.key_hash).toBe(hash);
    expect(row.fingerprint).toBe(hash.slice(0, 16));
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(JSON.stringify(token)).not.toContain(hash);
    expect((await request(secret, '/tokens')).statusCode).toBe(401);
    expect((await request(memberJwt, '/tokens/' + token.id)).statusCode).toBe(404);
    expect((await request(memberJwt, '/tokens?scope=workspace')).statusCode).toBe(403);
    expect((await request(outsiderJwt, '/tokens/' + token.id + '?scope=workspace')).statusCode).toBe(404);
    expect((await request(outsiderJwt, '/tokens?scope=workspace&cursor=' + token.id)).json()).toEqual({ items: [], nextCursor: null });
    const second = await create({ ...input, label: 'Second token' });
    const firstPage = (await request(ownerJwt, '/tokens?limit=1')).json();
    const followingPage = (await request(ownerJwt, '/tokens?limit=1&cursor=' + firstPage.nextCursor)).json();
    expect(firstPage.items.map((item: { id: string }) => item.id)).toEqual([second.token.id]);
    expect(followingPage.items.map((item: { id: string }) => item.id)).toEqual([token.id]);
    const audits = (await database.pool.query('SELECT * FROM mcp_audit_events WHERE org_id=$1 AND connection_id=$2', [orgId, token.id])).rows;
    expect(audits).toEqual([expect.objectContaining({ operation: 'token_issue', actor_id: owner, outcome: 'success' })]);
    expect(JSON.stringify(audits)).not.toContain(secret);
  });

  it('binds a workflow to its delegate and forbids tool, scope, account and cross-workspace expansion', async () => {
    for (const payload of [
      { ...input, userId: outsider }, { ...input, principalType: 'service' },
      { ...input, scopes: ['crm:read', 'crm:write'] }, { ...input, zaloAccountIds: [firstNick] },
      { ...input, toolGroups: ['zalo_health'], zaloAccountIds: [outsiderNick] },
    ]) expect((await request(ownerJwt, '/tokens', 'POST', payload)).statusCode).toBeGreaterThanOrEqual(400);

    const issued = await create({ ...input, userId: member, principalType: 'service' });
    const verified = await service.authenticateMcpPat(issued.secret);
    expect(verified).toMatchObject({ identity: { id: member, orgId }, scopes: ['crm:read'], connectionId: issued.token.id, generation: 0 });
    expect(verified?.tools).toContain(report.tool);
    expect(verified?.tools).not.toContain('create_saved_report');
    const dispatch = { orgId, actorId: member, connectionId: issued.token.id, generation: issued.token.generation };
    expect(await service.validateMcpPatDispatch({ ...dispatch, ...report })).toBe(true);
    await database.pool.query('UPDATE users SET is_active=false WHERE id=$1', [owner]);
    try {
      expect(await service.validateMcpPatDispatch({ ...dispatch, ...report })).toBe(false);
      expect(await service.authenticateMcpPat(issued.secret)).toMatchObject({ denied: 'mcp_access_denied' });
    } finally {
      await database.pool.query('UPDATE users SET is_active=true WHERE id=$1', [owner]);
    }
    expect(await service.validateMcpPatDispatch({ ...dispatch, operation: 'POST /api/v1/saved-reports', url: '/api/v1/saved-reports', tool: 'create_saved_report' })).toBe(false);
    expect(await service.validateMcpPatDispatch({ ...dispatch, operation: 'GET /api/v1/contacts/:id', url: '/api/v1/contacts/fixture', tool: 'get_contact' })).toBe(false);
    expect(await service.validateMcpPatDispatch({ ...dispatch, ...report, orgId: outsiderOrg })).toBe(false);
    expect(await service.validateMcpPatDispatch({ ...dispatch, ...report, actorId: owner })).toBe(false);

    const scoped = await create({ ...input, toolGroups: ['zalo_health'], zaloAccountIds: [firstNick] });
    const nickPath = { orgId, actorId: owner, connectionId: scoped.token.id, generation: scoped.token.generation,
      tool: 'get_zalo_account_health', operation: 'GET /api/v1/zalo-accounts/health/:id' };
    expect(await service.validateMcpPatDispatch({ ...nickPath, url: '/api/v1/zalo-accounts/health/' + firstNick })).toBe(true);
    expect(await service.validateMcpPatDispatch({ ...nickPath, url: '/api/v1/zalo-accounts/health/' + secondNick })).toBe(false);
    expect(await service.validateMcpPatDispatch({ ...nickPath, url: '/api/v1/zalo-accounts/health/' + outsiderNick })).toBe(false);
    expect(await service.validateMcpPatDispatch({ ...nickPath, url: '/api/v1/zalo-accounts/health/' + firstNick + '/sdk-limits' })).toBe(false);
  });

  it('keeps actor-owned data out of tokens issued by someone else at preview and dispatch', async () => {
    const name = 'get_my_crm_profile';
    const profile = { tool: name, operation: 'GET /api/v1/profile', url: '/api/v1/profile' };
    const payload = { ...input, toolGroups: ['profile-read'], toolNames: [name] };
    expect((await request(ownerJwt, '/tokens/preview', 'POST', payload)).statusCode).toBe(200);
    expect((await request(ownerJwt, '/tokens/preview', 'POST', { ...payload, userId: member, principalType: 'service' })).statusCode).toBe(403);
    const listing = await request(ownerJwt, '/token-catalog?userId=' + member + '&principalType=service');
    expect(listing.json().groups.flatMap((group: { tools: unknown[] }) => group.tools)).toContainEqual(
      expect.objectContaining({ name, available: false, reason: 'personal_only' }));

    const delegated = await create({ ...input, userId: member, principalType: 'service' });
    await database.pool.query(`UPDATE mcp_access_tokens SET tools=ARRAY[$1], operation_grants=ARRAY[$2] WHERE id=$3`,
      [name, name + ' ' + profile.operation, delegated.token.id]);
    expect(await service.authenticateMcpPat(delegated.secret)).toMatchObject({ denied: 'mcp_access_denied' });
    expect(await service.validateMcpPatDispatch({ orgId, actorId: member, connectionId: delegated.token.id,
      generation: delegated.token.generation, ...profile })).toBe(false);

    await database.pool.query(`UPDATE permission_groups SET grants=$1 WHERE id=$2`,
      [JSON.stringify({ ...workspaceGrants, mcp_token: { create: true } }), memberGroup]);
    try {
      const preview = (await request(memberJwt, '/tokens/preview', 'POST', payload)).json();
      const personal = await create({ ...payload, selectionVersion: preview.selectionVersion }, memberJwt);
      const rotate = await request(ownerJwt, '/tokens/' + personal.token.id + '/rotate?scope=workspace', 'POST', { expectedGeneration: 0 });
      expect(rotate.statusCode).toBe(403);
      expect(await service.authenticateMcpPat(personal.secret)).toMatchObject({ tools: [name], generation: 0 });
    } finally {
      await database.pool.query(`UPDATE permission_groups SET grants=$1 WHERE id=$2`, [JSON.stringify(workspaceGrants), memberGroup]);
    }
  });

  it('rechecks passwords, account state, current grants and workspace policy at dispatch', async () => {
    const { token, secret } = await create({ ...input, userId: member });
    const dispatch = { orgId, actorId: member, connectionId: token.id, generation: token.generation, ...report };
    const current = await policy.readMcpWorkspacePolicy(orgId);
    const paused = await policy.updateMcpWorkspacePolicy({ orgId, id: owner }, false, current.version);
    expect((await request(ownerJwt, '/tokens/' + token.id + '?scope=workspace')).json()).toMatchObject({ status: 'paused' });
    expect((await request(ownerJwt, '/tokens', 'POST', input)).statusCode).toBe(403);
    expect(await service.authenticateMcpPat(secret)).toMatchObject({ denied: 'workspace_paused' });
    expect(await service.validateMcpPatDispatch(dispatch)).toBe(false);
    await policy.updateMcpWorkspacePolicy({ orgId, id: owner }, true, paused!.version);
    await database.pool.query('UPDATE users SET is_active=false WHERE id=$1', [member]);
    expect(await service.validateMcpPatDispatch(dispatch)).toBe(false);
    await database.pool.query('UPDATE users SET is_active=true WHERE id=$1', [member]);
    await database.pool.query("UPDATE permission_groups SET grants='{}' WHERE id=$1", [memberGroup]);
    expect(await service.validateMcpPatDispatch(dispatch)).toBe(false);
    await database.pool.query('UPDATE permission_groups SET grants=$2 WHERE id=$1', [memberGroup, JSON.stringify(workspaceGrants)]);
    expect(await service.validateMcpPatDispatch(dispatch)).toBe(true);
    await database.pool.query('UPDATE users SET jwt_token_version=jwt_token_version+1 WHERE id=$1', [member]);
    expect(await service.authenticateMcpPat(secret)).toBeNull();
    expect(await service.validateMcpPatDispatch(dispatch)).toBe(false);
    memberJwt = await signFixtureAccess(app, database.pool, member, orgId);
    expect((await request(memberJwt, '/tokens/' + token.id)).json()).toMatchObject({ status: 'access_lost' });
    expect((await request(memberJwt, '/tokens/' + token.id + '/revoke', 'POST')).statusCode).toBe(200);
  });

  it('keeps delegated report availability consistent with the issuer nick ceiling', async () => {
    const memberNick = randomUUID();
    await database.pool.query('INSERT INTO zalo_accounts(id, org_id, owner_user_id) VALUES ($1,$2,$3)', [memberNick, orgId, member]);
    try {
      const catalog = await request(ownerJwt, '/token-catalog?userId=' + member);
      expect(catalog.statusCode, catalog.body).toBe(200);
      const reports = catalog.json().groups.find((group: { id: string }) => group.id === 'reports_read');
      expect(reports.toolCount).toBe(0);
      expect(reports.tools).toContainEqual(expect.objectContaining({ name: report.tool, available: false, reason: 'missing_permission' }));
      expect((await request(ownerJwt, '/tokens/preview', 'POST', { ...input, userId: member })).statusCode).toBe(403);
    } finally {
      await database.pool.query('DELETE FROM zalo_accounts WHERE id=$1', [memberNick]);
    }
  });

  it('rotates using generation CAS and revokes idempotently even when issuance is off', async () => {
    const issued = await create();
    const path = '/tokens/' + issued.token.id;
    const actions = await Promise.all([1, 2].map(() => request(ownerJwt, path + '/rotate', 'POST', { expectedGeneration: 0 })));
    expect(actions.map(action => action.statusCode).sort()).toEqual([200, 409]);
    const { token, secret } = actions.find(action => action.statusCode === 200)!.json();
    const dispatch = { orgId, actorId: owner, connectionId: token.id, generation: 0, ...report };
    expect(token.generation).toBe(1);
    expect(await service.authenticateMcpPat(issued.secret)).toBeNull();
    expect(await service.validateMcpPatDispatch(dispatch)).toBe(false);
    expect(await service.authenticateMcpPat(secret)).toMatchObject({ generation: 1 });
    issuanceEnabled = false;
    expect((await request(ownerJwt, path + '/rotate', 'POST', { expectedGeneration: 1 })).statusCode).toBe(403);
    expect(await service.authenticateMcpPat(secret)).toMatchObject({ generation: 1 });
    enabled = false;
    const revocations = await Promise.all([1, 2].map(() => request(ownerJwt, path + '/revoke', 'POST')));
    expect(revocations.map(action => action.json().status)).toEqual(['revoked', 'revoked']);
    expect(new Set(revocations.map(action => action.json().generation))).toEqual(new Set([2]));
    expect(await service.authenticateMcpPat(secret)).toBeNull();
    enabled = issuanceEnabled = true;
  });

  it('previews policy impact and applies shortening and irrevocable invalidation atomically', async () => {
    const initial = (await request(ownerJwt, '/token-policy')).json();
    expect(initial).toMatchObject({ maxTokenAgeDays: 30, allowNonExpiringTokens: false });
    expect((await request(ownerJwt, '/tokens', 'POST', { ...input, expiresAt: null })).statusCode).toBe(400);
    const permit = (await request(ownerJwt, '/token-policy', 'PATCH', {
      expectedVersion: initial.version, maxTokenAgeDays: 60, allowNonExpiringTokens: true,
    })).json();
    const unlimited = await create({ ...input, expiresAt: null });
    const fixed = await create({ ...input, expiresAt: new Date(Date.now() + 50 * day).toISOString() });
    const elapsed = await create();
    await database.pool.query("UPDATE mcp_access_tokens SET issued_at=now()-interval '20 days' WHERE id=$1", [elapsed.token.id]);
    const tighten = { expectedVersion: permit.version, maxTokenAgeDays: 10, allowNonExpiringTokens: false };
    const preview = (await request(ownerJwt, '/token-policy/preview', 'POST', tighten)).json();
    expect(preview).toMatchObject({ revokedCount: 2 });
    expect(preview.shortenedCount).toBeGreaterThanOrEqual(1);
    expect((await request(ownerJwt, '/tokens/' + unlimited.token.id)).json()).toMatchObject({ status: 'active', expiresAt: null });
    const updated = await request(ownerJwt, '/token-policy', 'PATCH', tighten);
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json()).toMatchObject(preview);
    expect((await request(ownerJwt, '/token-policy', 'PATCH', tighten)).statusCode).toBe(409);
    for (const issued of [unlimited, elapsed]) {
      expect(await service.authenticateMcpPat(issued.secret)).toBeNull();
      expect((await request(ownerJwt, '/tokens/' + issued.token.id)).json()).toMatchObject({ status: 'revoked', revokedReason: 'token_expiry_policy' });
    }
    const shortened = (await request(ownerJwt, '/tokens/' + fixed.token.id)).json();
    expect(Date.parse(shortened.expiresAt) - Date.parse(shortened.issuedAt)).toBe(10 * day);
    expect((await request(ownerJwt, '/token-policy', 'PATCH', { ...tighten, expectedVersion: updated.json().version, allowNonExpiringTokens: true, maxTokenAgeDays: 60 })).statusCode).toBe(200);
    expect(await service.authenticateMcpPat(unlimited.secret)).toBeNull();
    expect((await request(ownerJwt, '/tokens/' + fixed.token.id)).json()).toMatchObject({ expiresAt: shortened.expiresAt });
    await database.pool.query("UPDATE mcp_access_tokens SET expires_at=date_trunc('milliseconds', now()) WHERE id=$1", [fixed.token.id]);
    expect(await service.authenticateMcpPat(fixed.secret)).toBeNull();
    expect((await request(ownerJwt, '/tokens/' + fixed.token.id)).json()).toMatchObject({ status: 'expired' });
  });

  it('rechecks minting grants under the administration lock and keeps current role and nick authority within the snapshot', async () => {
    const grantsWithIssuance = { ...workspaceGrants, mcp_token: { create: true, edit: true }, zalo_account: { access: true } };
    await database.pool.query('UPDATE permission_groups SET grants=$2 WHERE id=$1', [memberGroup, JSON.stringify(grantsWithIssuance)]);
    const issued = await create(input, memberJwt);
    const operation = { orgId, actorId: member, connectionId: issued.token.id, generation: issued.token.generation, ...report };
    expect(await service.validateMcpPatDispatch(operation)).toBe(true);
    await database.pool.query("UPDATE users SET role='admin' WHERE id=$1", [member]);
    expect(await service.validateMcpPatDispatch(operation)).toBe(false);
    expect(await service.authenticateMcpPat(issued.secret)).toMatchObject({ denied: 'mcp_access_denied' });
    await database.pool.query("UPDATE users SET role='member' WHERE id=$1", [member]);

    await database.pool.query("INSERT INTO zalo_account_access (id, zalo_account_id, user_id, permission) VALUES ($1,$2,$3,'read')",
      [randomUUID(), firstNick, member]);
    const scoped = await create({ ...input, toolGroups: ['zalo_health'], zaloAccountIds: [firstNick] }, memberJwt);
    const health = { orgId, actorId: member, connectionId: scoped.token.id, generation: scoped.token.generation,
      tool: 'get_zalo_account_health', operation: 'GET /api/v1/zalo-accounts/health/:id', url: '/api/v1/zalo-accounts/health/' + firstNick };
    expect(await service.validateMcpPatDispatch(health)).toBe(true);
    await database.pool.query('DELETE FROM zalo_account_access WHERE zalo_account_id=$1 AND user_id=$2', [firstNick, member]);
    expect(await service.validateMcpPatDispatch(health)).toBe(false);
    expect((await request(memberJwt, '/tokens/' + scoped.token.id)).json()).toMatchObject({ status: 'access_lost' });

    const locked = await database.pool.connect();
    try {
      await locked.query('BEGIN');
      await locked.query('SELECT id FROM organizations WHERE id=$1 FOR NO KEY UPDATE', [orgId]);
      await locked.query('UPDATE permission_groups SET grants=$2 WHERE id=$1', [memberGroup, JSON.stringify(workspaceGrants)]);
      const { rows: [connection] } = await locked.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const pending = request(memberJwt, '/tokens', 'POST', { ...input, label: 'Waiting on revoked grant' });
      await vi.waitFor(async () => {
        const blocked = await database.pool.query(
          'SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [connection!.pid]);
        expect(blocked.rowCount).toBeGreaterThan(0);
      }, { timeout: 3000 });
      await locked.query('COMMIT');
      expect((await pending).json()).toMatchObject({ code: 'RBAC_FORBIDDEN' });
      expect((await database.pool.query('SELECT id FROM mcp_access_tokens WHERE org_id=$1 AND label=$2',
        [orgId, 'Waiting on revoked grant'])).rowCount).toBe(0);
    } finally {
      await locked.query('ROLLBACK');
      locked.release();
    }
  });

  it('tightens across a multi-page workspace and serializes issuance while leaving another workspace intact', async () => {
    const outside = await create(input, outsiderJwt);
    const sample = await create({ ...input, expiresAt: null });
    const count = 128;
    await database.pool.query(`INSERT INTO mcp_access_tokens(id,org_id,user_id,created_by,label,key_hash,fingerprint,
        scopes,tool_groups,tools,operations,zalo_account_ids,principal_type,principal_version,principal_scope_hash,issued_at,updated_at)
      SELECT gen_random_uuid()::text, org_id,user_id,created_by,label,md5(sequence::text),fingerprint,
        scopes,tool_groups,tools,operations,zalo_account_ids,principal_type,principal_version,principal_scope_hash,issued_at,now()
      FROM mcp_access_tokens CROSS JOIN generate_series(1,$2::int) AS sequence WHERE id=$1`, [sample.token.id, count]);
    const initial = (await request(ownerJwt, '/token-policy')).json();
    const next = { expectedVersion: initial.version, maxTokenAgeDays: 1, allowNonExpiringTokens: false };
    const [issue, tightened] = await Promise.all([
      request(ownerJwt, '/tokens', 'POST', { ...input, expiresAt: new Date(Date.now() + 20 * day).toISOString() }),
      request(ownerJwt, '/token-policy', 'PATCH', next),
    ]);
    expect(tightened.statusCode, tightened.body).toBe(200);
    expect(tightened.json().revokedCount).toBe(count + 1);
    expect([201, 400]).toContain(issue.statusCode);
    if (issue.statusCode === 201) {
      const result = (await request(ownerJwt, '/tokens/' + issue.json().token.id)).json();
      expect(Date.parse(result.expiresAt) - Date.parse(result.issuedAt)).toBe(day);
    }
    const audits = await database.pool.query(`SELECT count(*)::int AS count FROM mcp_audit_events
      WHERE org_id=$1 AND operation='token_revoke' AND reason='token_expiry_policy' AND created_at >= $2`,
      [orgId, sample.token.issuedAt]);
    expect(audits.rows).toEqual([{ count: count + 1 }]);
    expect((await request(outsiderJwt, '/tokens/' + outside.token.id)).json()).toMatchObject({ expiresAt: outside.token.expiresAt, status: 'active' });
    expect(await service.authenticateMcpPat(sample.secret)).toBeNull();
  });
});
