import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import jwt from '@fastify/jwt';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { signFixtureAccess } from './auth-session-fixture.js';
import { createChatbotDb } from './chatbot-db-fixture.js';

const sdk = createRequire(new URL('../../mcp/package.json', import.meta.url));
const settings = '/api/v1/settings/mcp';

it.runIf(process.env.MCP_OAUTH_E2E === '1' && process.env.CHATBOT_DB_TEST === '1')(
  'uses a real Streamable HTTP client in PAT-only mode and enforces the same token at CRM dispatch', async () => {
    const database = await createChatbotDb();
    const tmp = await mkdtemp('/tmp/zcrm-mcp-pat-');
    const socket = join(tmp, 'redis.sock');
    const reservation = createServer();
    const app = Fastify();
    let redis: ChildProcess | undefined;
    let closeRedis: (() => Promise<void>) | undefined;
    let disconnectDb: (() => Promise<void>) | undefined;
    const clients: Array<{ close(): Promise<void> }> = [];
    try {
      reservation.listen({ host: '127.0.0.1', port: 0 });
      await once(reservation, 'listening');
      const { port } = reservation.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;
      vi.stubEnv('PORT', String(port));
      vi.stubEnv('APP_URL', base);
      vi.stubEnv('DATABASE_URL', database.url);
      vi.stubEnv('REDIS_URL', socket);
      vi.stubEnv('MCP_RESOURCE_URL', base + '/mcp');
      for (const key of ['MCP_OAUTH_ISSUER', 'MCP_OAUTH_COOKIE_KEY', 'MCP_OAUTH_JWKS_JSON', 'MCP_OAUTH_CLIENTS_JSON', 'MCP_OAUTH_CIMD_CLIENTS_JSON']) {
        vi.stubEnv(key, undefined);
      }
      vi.stubEnv('MCP_OAUTH_ENABLED', 'false');
      vi.stubEnv('MCP_PAT_ENABLED', 'true');
      vi.stubEnv('MCP_PAT_ISSUE_ENABLED', 'true');
      vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'false');
      vi.stubEnv('MCP_REPORTS_ENABLED', 'true');
      const redisChild = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no', '--dir', tmp]);
      redis = redisChild;
      await new Promise<void>((resolve, reject) => {
        redisChild.once('error', reject);
        redisChild.once('exit', code => reject(new Error(`Fixture Redis exited (${code})`)));
        redisChild.stdout.on('data', data => { if (String(data).includes('accept connections')) resolve(); });
      });
      const { prisma } = await import('../src/shared/database/prisma-client.js');
      disconnectDb = () => prisma.$disconnect();
      ({ closeRedis } = await import('../src/shared/redis-client.js'));
      const [{ registerMcpWorkspaceRuntime, createRestExchange }, { reportRoutes }, { authenticateMcpPat }, { restSecrets }, { chatRoutes }] = await Promise.all([
        import('../src/modules/mcp-auth/routes.js'), import('../src/modules/dashboard/report-routes.js'),
        import('../src/modules/mcp-auth/workspace-tokens.js'), import('../src/modules/mcp-auth/credential.js'),
        import('../src/modules/chat/chat-routes.js'),
      ]);
      await app.register(jwt, { secret: randomBytes(32).toString('hex') });
      await registerMcpWorkspaceRuntime(app);
      await app.register(reportRoutes);
      await app.register(chatRoutes);
      await app.register((await import('../src/modules/contacts/contact-routes.js')).contactRoutes);
      await app.register((await import('../src/modules/contacts/appointment-routes.js')).appointmentRoutes);
      await app.register((await import('../src/modules/auth/auth-routes.js')).authRoutes);
      await app.register((await import('../src/modules/auth/user-routes.js')).userRoutes);
      await app.register((await import('../src/modules/auth/org-routes.js')).orgRoutes);
      await app.register((await import('../src/modules/ai/ai-routes.js')).aiRoutes);
      await app.register((await import('../src/modules/lists/list-routes.js')).customerListRoutes);
      await app.register((await import('../src/modules/zalo/zalo-routes.js')).zaloRoutes);
      await app.ready();
      await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
      expect(await app.listen({ host: '127.0.0.1', port })).toBe(base);

      const orgId = randomUUID();
      const userId = randomUUID();
      const serviceUser = randomUUID();
      const nick = randomUUID();
      const otherNick = randomUUID();
      const conversation = randomUUID();
      const otherConversation = randomUUID();
      await database.pool.query('INSERT INTO organizations (id,name,updated_at) VALUES ($1,$1,now())', [orgId]);
      await database.pool.query(`INSERT INTO users (id,org_id,password_hash,full_name,role,password_changed_at,updated_at)
        VALUES ($1,$2,'fixture',$1,'owner',now(),now()), ($3,$2,'fixture',$3,'admin',now(),now())`, [userId, orgId, serviceUser]);
      await database.pool.query('INSERT INTO zalo_accounts (id,org_id,owner_user_id) VALUES ($1,$3,$4),($2,$3,$4)', [nick, otherNick, orgId, userId]);
      await database.pool.query(`INSERT INTO conversations (id, org_id, zalo_account_id, external_thread_id)
        VALUES ($1,$5,$3,'1234'),($2,$5,$4,'4567')`, [conversation, otherConversation, nick, otherNick, orgId]);
      const jwtToken = await signFixtureAccess(app, database.pool, userId, orgId);
      const headers = { authorization: 'Bearer ' + jwtToken };
      async function issueSelected(payload: object) {
        const preview = await app.inject({ method: 'POST', url: settings + '/tokens/preview', headers, payload });
        expect(preview.statusCode, preview.body).toBe(200);
        const issue = await app.inject({ method: 'POST', url: settings + '/tokens', headers,
          payload: { ...payload, selectionVersion: preview.json().selectionVersion } });
        expect(issue.statusCode, issue.body).toBe(201);
        return issue.json();
      }
      const issue = await app.inject({ method: 'POST', url: settings + '/tokens', headers,
        payload: { label: 'Streamable HTTP fixture', toolGroups: ['reports_read'], scopes: ['crm:read'] } });
      expect(issue.statusCode, issue.body).toBe(201);
      expect(issue.headers['cache-control']).toBe('no-store');
      const issued = issue.json();
      const path = '/api/v1/reports/messages';
      const operation = { method: 'GET', url: path, tool: 'get_crm_report', traceId: randomUUID() };
      const exchange = createRestExchange(authenticateMcpPat);
      const transport = (secret: string) => new (sdk('@modelcontextprotocol/sdk/client/streamableHttp.js').StreamableHTTPClientTransport)(
        new URL(base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + secret } } },
      );
      async function connect(secret: string) {
        const client = new (sdk('@modelcontextprotocol/sdk/client/index.js').Client)({ name: 'pat-fixture', version: '1.0.0' });
        clients.push(client);
        await client.connect(transport(secret));
        return client;
      }
      expect((await fetch(base + '/.well-known/oauth-authorization-server')).status).toBe(404);
      expect((await fetch(base + '/token', { method: 'POST' })).status).toBe(404);
      expect((await app.inject({ method: 'GET', url: path, headers: { authorization: 'Bearer ' + issued.secret } })).statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url: settings + '/tokens', headers: { authorization: 'Bearer ' + issued.secret } })).statusCode).toBe(401);

      const first = await connect(issued.secret);
      const listed = (await first.listTools()).tools.map((tool: { name: string }) => tool.name);
      expect(listed).toContain('get_crm_report');
      expect(listed).not.toContain('get_contact');
      expect(listed).not.toContain('create_saved_report');
      expect(listed).not.toContain('get_mcp_approval_status');
      const report = await first.callTool({ name: 'get_crm_report', arguments: { report: 'messages' } });
      expect(report.isError).not.toBe(true);
      expect(report.structuredContent).toMatchObject({ data: [] });
      const denied = await first.callTool({ name: 'create_saved_report', arguments: { name: 'Denied', type: 'conversion-funnel' } })
        .catch((error: Error) => ({ isError: true, content: [{ type: 'text', text: error.message }] }));
      expect(denied.isError).toBe(true);
      expect((await database.pool.query('SELECT count(*)::int AS count FROM saved_reports WHERE org_id=$1', [orgId])).rows).toEqual([{ count: 0 }]);

      const { zaloPool } = await import('../src/modules/zalo/zalo-pool.js');
      let nextMessageId = 100;
      const sendToZalo = vi.fn(async () => ({ message: { msgId: ++nextMessageId }, attachment: [] }));
      vi.spyOn(zaloPool, 'getInstance').mockImplementation(accountId => accountId === nick
        ? { api: { sendMessage: sendToZalo } } as NonNullable<ReturnType<typeof zaloPool.getInstance>> : undefined);
      const chatIssue = await app.inject({ method: 'POST', url: settings + '/tokens', headers, payload: {
        label: 'Account-bound send fixture', toolGroups: ['chat_send'], scopes: ['crm:write'], zaloAccountIds: [nick],
      } });
      expect(chatIssue.statusCode, chatIssue.body).toBe(201);
      const chatClient = await connect(chatIssue.json().secret);
      expect((await chatClient.listTools()).tools.map((tool: { name: string }) => tool.name)).not.toContain('get_mcp_approval_status');
      expect((await exchange(chatIssue.json().secret))?.scopes).toEqual(['crm:write']);
      expect((await app.inject({ url: settings + '/approvals/' + randomUUID(), headers })).statusCode).toBe(404);
      const send = (conversationId: string) => chatClient.callTool({ name: 'send_message', arguments: {
        conversationId, content: 'Fixture direct send content', echoId: randomUUID(),
      } });
      expect((await send(otherConversation)).isError).toBe(true);
      expect(sendToZalo).not.toHaveBeenCalled();
      const sent = await send(conversation);
      expect(sent.isError, JSON.stringify(sent.content)).not.toBe(true);
      expect(sendToZalo).toHaveBeenCalledExactlyOnceWith({ msg: 'Fixture direct send content' }, '1234', 0);
      expect((await database.pool.query('SELECT content FROM messages WHERE conversation_id=$1', [conversation])).rows)
        .toEqual([{ content: 'Fixture direct send content' }]);

      await database.pool.query(`INSERT INTO messages (id, conversation_id, sender_type, content, sent_at)
        VALUES ($1,$2,'contact','In scope',now()),($3,$4,'contact','Out of scope',now())`,
      [randomUUID(), conversation, randomUUID(), otherConversation]);
      const inboxInput = { label: 'Read Inbox', toolGroups: ['inbox_read'], toolNames: ['list_conversations', 'list_conversation_messages'],
        scopes: ['crm:read'], zaloAccountIds: [nick] };
      const inboxIssued = await issueSelected(inboxInput);
      const inbox = await connect(inboxIssued.secret);
      expect((await inbox.listTools()).tools.map((tool: { name: string }) => tool.name).sort()).toEqual(inboxInput.toolNames.sort());
      const listedInbox = await inbox.callTool({ name: 'list_conversations', arguments: { page: 1, limit: 1 } });
      expect(listedInbox.structuredContent).toMatchObject({ total: 1, conversations: [{ id: conversation }] });
      const outsideNick = await inbox.callTool({ name: 'list_conversations', arguments: { accountId: otherNick } });
      expect(JSON.stringify(outsideNick)).not.toContain(otherConversation);
      const history = await inbox.callTool({ name: 'list_conversation_messages', arguments: { conversationId: conversation } });
      expect(JSON.stringify(history.structuredContent)).toContain('In scope');
      expect(JSON.stringify(history)).not.toContain('Out of scope');
      const outsideHistory = await inbox.callTool({ name: 'list_conversation_messages', arguments: { conversationId: otherConversation } });
      expect(outsideHistory.isError).toBe(true);

      const contact = randomUUID();
      const appointment = randomUUID();
      await database.pool.query(`INSERT INTO contacts(id, org_id, full_name, updated_at)
        VALUES ($1,$2,'Inbox fixture customer',now())`, [contact, orgId]);
      await database.pool.query(`INSERT INTO appointments(id, org_id, contact_id, appointment_date)
        VALUES ($1,$2,$3,now())`, [appointment, orgId, contact]);
      const crm = await connect((await issueSelected({ label: 'Find customers and appointments',
        toolGroups: ['crm_search'], scopes: ['crm:read'], toolNames: ['search_contacts', 'list_appointments'] })).secret);
      expect((await crm.callTool({ name: 'search_contacts', arguments: { search: 'fixture customer' } })).structuredContent)
        .toMatchObject({ total: 1, contacts: [{ id: contact }] });
      expect((await crm.callTool({ name: 'list_appointments', arguments: { contactId: contact } })).structuredContent)
        .toMatchObject({ total: 1, appointments: [{ id: appointment }] });

      vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'true');
      const readNick = randomUUID();
      const readConversation = randomUUID();
      await prisma.zaloAccount.create({ data: { id: readNick, orgId, ownerUserId: serviceUser,
        access: { create: { userId, permission: 'read' } } } });
      await prisma.conversation.create({ data: { id: readConversation, orgId, zaloAccountId: readNick, externalThreadId: 'read-nick' } });
      const mixedInput = { label: 'Combined CRM and Inbox',
        selection: { mode: 'custom', groupIds: [], includeTools: ['search_contacts', 'list_conversations', 'send_message'], excludeTools: [] },
        nickSelection: { mode: 'selected', accountIds: [nick, readNick] }, acceptPartial: true };
      const ambiguous = await app.inject({ method: 'POST', url: settings + '/tokens/preview', headers,
        payload: { ...mixedInput, toolNames: ['search_contacts'] } });
      expect(ambiguous.statusCode).toBe(400);
      const mixedIssued = await issueSelected(mixedInput);
      const legacyReader = await prisma.mcpAccessToken.findUniqueOrThrow({
        where: { id: mixedIssued.token.id }, select: { tools: true, scopes: true, operationGrants: true, operations: true },
      });
      expect(legacyReader).toEqual({ tools: [], scopes: [], operationGrants: [], operations: [] });
      const mixed = await connect(mixedIssued.secret);
      expect((await mixed.listTools()).tools.map((tool: { name: string }) => tool.name).sort())
        .toEqual(['list_conversations', 'search_contacts', 'send_message']);
      expect((await mixed.callTool({ name: 'search_contacts', arguments: { search: 'fixture customer' } })).structuredContent)
        .toMatchObject({ total: 1, contacts: [{ id: contact }] });
      const mixedInbox = await mixed.callTool({ name: 'list_conversations', arguments: { limit: 20 } });
      expect(mixedInbox.structuredContent).toMatchObject({ total: 2, conversations: expect.arrayContaining([{ id: conversation }, { id: readConversation }].map(
        item => expect.objectContaining(item))) });
      const args = { content: 'Mixed token fixture', echoId: randomUUID() };
      const mixedSend = await mixed.callTool({ name: 'send_message', arguments: { conversationId: conversation, ...args } });
      expect(mixedSend.isError, JSON.stringify(mixedSend.content)).not.toBe(true);
      expect((await mixed.callTool({ name: 'send_message', arguments: { conversationId: readConversation, ...args } })).isError).toBe(true);
      await prisma.zaloAccountAccess.updateMany({ where: { zaloAccountId: readNick, userId }, data: { permission: 'chat' } });
      expect((await mixed.callTool({ name: 'send_message', arguments: { conversationId: readConversation, ...args } })).isError).toBe(true);

      const replacement = { sourceTokenId: mixedIssued.token.id, sourceGeneration: mixedIssued.token.generation,
        requestId: randomUUID(), mode: 'copy' };
      const copyInput = { ...mixedInput, label: 'Replacement fixture', replacement };
      const copyPreview = await app.inject({ method: 'POST', url: settings + '/tokens/preview', headers, payload: copyInput });
      expect(copyPreview.statusCode, copyPreview.body).toBe(200);
      expect(copyPreview.json().replacementDiff).toMatchObject({ added: { tools: [], operations: [], nicks: [] } });
      const copyPayload = { ...copyInput, selectionVersion: copyPreview.json().selectionVersion };
      const copy = await app.inject({ method: 'POST', url: settings + '/tokens', headers, payload: copyPayload });
      expect(copy.statusCode, copy.body).toBe(201);
      const duplicate = await app.inject({ method: 'POST', url: settings + '/tokens', headers, payload: copyPayload });
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json()).toMatchObject({ code: 'MCP_TOKEN_REPLACEMENT_EXISTS', tokenId: copy.json().token.id });
      expect(duplicate.json()).not.toHaveProperty('secret');
      const rotatedCopy = await connect(copy.json().secret);
      expect((await rotatedCopy.callTool({ name: 'send_message', arguments: { conversationId: readConversation, ...args } })).isError).toBe(true);
      const legacyCopy = await issueSelected({ ...mixedInput, label: 'Replacement of legacy Inbox', replacement: {
        sourceTokenId: inboxIssued.token.id, sourceGeneration: inboxIssued.token.generation, requestId: randomUUID(), mode: 'copy',
      } });
      const legacySuccessor = await connect(legacyCopy.secret);
      expect((await legacySuccessor.listTools()).tools.map((tool: { name: string }) => tool.name).sort()).toEqual(inboxInput.toolNames);
      expect((await legacySuccessor.callTool({ name: 'list_conversations', arguments: { limit: 20 } })).structuredContent)
        .toMatchObject({ total: 1, conversations: [{ id: conversation }] });
      await prisma.zaloAccount.delete({ where: { id: readNick } });
      const reduced = await app.inject({ method: 'POST', url: settings + '/tokens/preview', headers,
        payload: { ...copyInput, replacement: { ...replacement, requestId: randomUUID() } } });
      expect(reduced.statusCode, reduced.body).toBe(200);
      expect(reduced.json()).toMatchObject({ requiresPartialConfirmation: true, replacementDiff: {
        sourceRestricted: true, removed: { nicks: [{ accountId: readNick, permission: 'read' }] },
      } });
      vi.stubEnv('MCP_PAT_COMBINED_ENABLED', 'false');
      expect((await authenticateMcpPat(mixedIssued.secret))?.denied ?? true).toBeTruthy();
      expect((await crm.callTool({ name: 'search_contacts', arguments: { search: 'fixture customer' } })).isError).not.toBe(true);

      const catalog = (await app.inject({ url: settings + '/token-catalog', headers })).json();
      function selectTool(name: string) {
        const group = catalog.groups.find((item: { tools: { name: string }[] }) => item.tools.some(tool => tool.name === name));
        expect(group, name).toBeDefined();
        const definition = group.tools.find((tool: { name: string }) => tool.name === name);
        expect(definition, name).toMatchObject({ available: true });
        return { label: 'Single tool ' + name, toolGroups: [group.id], toolNames: [name], scopes: [definition.scope],
          zaloAccountIds: group.requiresAccountRestriction ? [nick] : [] };
      }
      for (const [name, family] of [
        ['get_ai_usage', 'ASSISTANT'],
        ['get_crm_organization', 'ORGANIZATION'],
        ['list_customer_lists', 'ZALO'],
      ]) {
        const selection = selectTool(name);
        const client = await connect((await issueSelected(selection)).secret);
        expect((await client.listTools()).tools.map((tool: { name: string }) => tool.name)).toEqual([name]);
        const result = await client.callTool({ name, arguments: {} });
        expect(result.isError, name + ' ' + JSON.stringify(result.content)).not.toBe(true);
        const flag = 'MCP_PAT_' + family + '_ENABLED';
        vi.stubEnv(flag, 'false');
        try {
          const blocked = await app.inject({ method: 'POST', url: settings + '/tokens/preview', headers, payload: selection });
          expect(blocked.statusCode, name).toBe(400);
          await expect(client.callTool({ name, arguments: {} })).rejects.toThrow();
        } finally {
          vi.stubEnv(flag, 'true');
        }
        const service = await issueSelected({ ...selection, userId: serviceUser, principalType: 'service' });
        const delegated = await connect(service.secret);
        expect((await delegated.listTools()).tools.map((tool: { name: string }) => tool.name)).toEqual([name]);
        const serviceResult = await delegated.callTool({ name, arguments: {} });
        expect(serviceResult.isError, name + ' via service token ' + JSON.stringify(serviceResult.content)).not.toBe(true);
      }
      for (const [name, args] of [
        ['update_ai_assistant_config', { aiAssistantSkipNoisePattern: '^fixture$' }],
        ['update_my_crm_profile', { fullName: 'Isolated CRM user' }],
        ['update_zalo_nick_name', { accountId: nick, displayName: 'Isolated fixture nick' }],
      ] as const) {
        const writer = await connect((await issueSelected(selectTool(name))).secret);
        const updated = await writer.callTool({ name, arguments: args });
        expect(updated.isError, name + ' ' + JSON.stringify(updated.content)).not.toBe(true);
        if (name === 'update_zalo_nick_name') {
          const denied = await writer.callTool({ name, arguments: { ...args, accountId: otherNick } });
          expect(denied.isError).toBe(true);
        }
      }
      expect((await database.pool.query('SELECT id,display_name FROM zalo_accounts WHERE id=ANY($1) ORDER BY display_name NULLS LAST',
        [[nick, otherNick]])).rows).toMatchObject([{ id: nick, display_name: 'Isolated fixture nick' }, { id: otherNick, display_name: null }]);

      const lineage = await exchange(issued.secret, operation);
      expect(lineage?.crmToken).toBeTruthy();
      const dispatch = (credential: string) => app.inject({ method: 'GET', url: path, headers: {
        'x-zalocrm-mcp-credential': credential, 'x-zalocrm-mcp-bridge': restSecrets.peer,
      } });

      const pause = await app.inject({ method: 'PATCH', url: settings + '/policy', headers, payload: { enabled: false, expectedVersion: 0 } });
      expect(pause.statusCode, pause.body).toBe(200);
      expect((await dispatch(lineage!.crmToken!)).statusCode).toBe(403);
      await expect(first.callTool({ name: 'get_crm_report', arguments: { report: 'messages' } })).rejects.toThrow();
      const resume = await app.inject({ method: 'PATCH', url: settings + '/policy', headers, payload: { enabled: true, expectedVersion: pause.json().version } });
      expect(resume.statusCode, resume.body).toBe(200);

      const beforeRotate = await exchange(issued.secret, operation);
      const anchor = settings + '/tokens/' + issued.token.id;
      const rotated = await app.inject({ method: 'POST', url: anchor + '/rotate', headers, payload: { expectedGeneration: 0 } });
      expect(rotated.statusCode, rotated.body).toBe(200);
      expect((await dispatch(beforeRotate!.crmToken!)).statusCode).toBe(403);
      await expect(connect(issued.secret)).rejects.toThrow();
      const second = await connect(rotated.json().secret);
      expect((await second.callTool({ name: 'get_crm_report', arguments: { report: 'messages' } })).isError).not.toBe(true);
      const beforeRevoke = await exchange(rotated.json().secret, operation);
      const revoked = await app.inject({ method: 'POST', url: anchor + '/revoke', headers });
      expect(revoked.statusCode, revoked.body).toBe(200);
      expect((await dispatch(beforeRevoke!.crmToken!)).statusCode).toBe(403);
      await expect(connect(rotated.json().secret)).rejects.toThrow();
      vi.stubEnv('MCP_PAT_ENABLED', 'false');
      expect((await app.inject({ method: 'GET', url: anchor, headers })).json()).toMatchObject({ status: 'revoked' });
      const events = (await database.pool.query(`SELECT source,tool,outcome FROM mcp_audit_events
        WHERE org_id=$1 AND connection_id=$2 AND tool IS NOT NULL`, [orgId, issued.token.id])).rows;
      expect(events).toContainEqual({ source: 'pat', tool: 'get_crm_report', outcome: 'success' });
      expect(JSON.stringify(events)).not.toContain(issued.secret);
    } finally {
      await Promise.allSettled(clients.map(client => client.close()));
      if (reservation.listening) await new Promise<void>(resolve => reservation.close(() => resolve()));
      await app.close();
      await closeRedis?.();
      if (redis?.pid && redis.exitCode === null && redis.signalCode === null) {
        const exited = once(redis, 'exit');
        redis.kill('SIGTERM');
        await exited;
      }
      await disconnectDb?.();
      await database.close();
      await rm(tmp, { recursive: true, force: true });
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 60_000,
);
