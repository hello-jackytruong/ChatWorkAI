import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { createChatbotDb } from '../../backend/tests/chatbot-db-fixture.js';
import { signFixtureAccess } from '../../backend/tests/auth-session-fixture.js';
import type { OAuthGrantObservation } from '../../backend/src/modules/mcp-auth/workspace-connections.js';

const backend = createRequire(new URL('../../backend/package.json', import.meta.url));
const dist = fileURLToPath(new URL('../dist', import.meta.url));
const settingsPath = '/settings/dev/mcp';
const crmPublicOrigin = 'https://crm.fixture.invalid';
const apiPath = '/api/v1/settings/mcp';
const date = new Date();
const org = randomUUID();
const otherOrg = randomUUID();
const memberGroup = randomUUID();
const owner = { id: randomUUID(), orgId: org, email: 'owner@example.invalid', role: 'owner', tv: 0 };
const member = { id: randomUUID(), orgId: org, email: 'member@example.invalid', role: 'member', tv: 0 };
const outsider = { id: randomUUID(), orgId: otherOrg, email: 'outside@example.invalid', role: 'owner', tv: 0 };
const users = [owner, member, outsider];
const importedIssuer = 'https://imported-fixture.example.invalid';
const liveClient = 'previous-client';
const searchText = 'Isolated MCP fixture contact';
const accountId = randomUUID();
const omittedAccountId = randomUUID();
const conversationId = randomUUID();
const omittedConversationId = randomUUID();
const fixtureRecipient = 'Nhóm thử nghiệm MCP';
const fixtureMessage = 'Gửi bằng OAuth qua SDK cục bộ';
const patMessage = 'Gửi bằng token MCP qua SDK cục bộ';
const timeoutMessage = 'Thử theo dõi sau khi SDK mất phản hồi';
const assistantMessage = 'Yêu cầu từ cuộc trò chuyện riêng';

async function startRedis() {
  const dir = await mkdtemp('/tmp/zcrm-mcp-browser-');
  const socket = join(dir, 'redis.sock');
  const server = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no', '--dir', dir]);
  async function close() {
    try {
      if (server.pid && server.exitCode === null && server.signalCode === null) {
        const exit = once(server, 'exit');
        server.kill('SIGTERM');
        await exit;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.once('exit', code => reject(new Error(`Fixture Redis exited (${code}).`)));
      server.stdout.on('data', data => {
        if (String(data).includes('accept connections')) resolve();
      });
    });
    return { socket, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function issueOAuth(browser: Browser, issuer: string, password: string) {
  const context = await browser.newContext();
  try {
    await context.route('**/*', route => route.request().url().startsWith(issuer + '/') ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const redirect = issuer + '/callback';
    const verifier = randomBytes(32).toString('base64url');
    const state = randomUUID();
    await page.goto(issuer + '/auth?' + new URLSearchParams({
      client_id: liveClient, redirect_uri: redirect, response_type: 'code', resource: issuer + '/mcp',
      scope: 'openid offline_access crm:read crm:write', prompt: 'consent', state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }));
    await page.getByLabel('Email hoặc số điện thoại').fill(owner.email);
    await page.getByLabel('Mật khẩu').fill(password);
    await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
    await page.getByRole('button', { name: 'Cho phép', exact: true }).click();
    await page.waitForURL(url => url.href.startsWith(redirect + '?'));
    const callback = new URL(page.url());
    assert.equal(callback.searchParams.get('state'), state);
    const code = callback.searchParams.get('code');
    assert.ok(code);
    const token = await fetch(issuer + '/token', {
      method: 'POST', body: new URLSearchParams({
        client_id: liveClient, grant_type: 'authorization_code', redirect_uri: redirect, code_verifier: verifier, code,
      }),
    });
    assert.equal(token.status, 200);
    const { access_token, refresh_token } = await token.json() as { access_token: string; refresh_token: string };
    assert.ok(access_token && refresh_token);
    return { access_token, refresh_token };
  } finally {
    await context.close();
  }
}

function callMcp(issuer: string, token: string, name = 'search_contacts', args: Record<string, unknown> = { search: searchText }) {
  return fetch(issuer + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name, arguments: args,
    } }),
  });
}

async function confirm(page: Page, name: string) {
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name, exact: true }).click();
}

async function run() {
  const db = await createChatbotDb();
  const clean: (() => Promise<unknown>)[] = [db.close];
  try {
    const redisFixture = await startRedis();
    clean.push(redisFixture.close);
    const password = randomUUID();
    const passwordHash = await backend('bcryptjs').hash(password, 4);
    const model = backend('fastify')();
    model.get('/v1/models', async () => ({ data: [{ id: 'gpt-4.1-mini' }] }));
    model.post('/v1/chat/completions', async (request: { body: {
      messages: { role: string }[]; tools?: { function: { name: string } }[];
    } }) => {
      const { messages, tools } = request.body;
      const call = !messages.some(message => message.role === 'tool') && tools?.some(tool => tool.function.name === 'send_message');
      return {
        id: 'fixture-completion', model: 'gpt-4.1-mini', usage: { total_tokens: 11 }, choices: [{
          finish_reason: call ? 'tool_calls' : 'stop',
          message: call ? { role: 'assistant', content: null, tool_calls: [{ id: 'fixture-send', type: 'function', function: {
            name: 'send_message', arguments: JSON.stringify({ conversationId, content: assistantMessage }),
          } }] } : { role: 'assistant', content: JSON.stringify({ decision: 'reply', text: 'Đã xử lý yêu cầu gửi.' }) },
        }],
      };
    });
    const modelOrigin = await model.listen({ host: '127.0.0.1', port: 0 });
    clean.push(() => model.close());
    Object.assign(process.env, {
      NODE_ENV: 'test', DOTENV_CONFIG_PATH: '/dev/null', DATABASE_URL: db.url,
      APP_URL: crmPublicOrigin,
      REDIS_URL: redisFixture.socket, JWT_SECRET: randomUUID(), MCP_OAUTH_ENABLED: 'true',
      MCP_PAT_ENABLED: 'true', MCP_PAT_ISSUE_ENABLED: 'true',
      MCP_PAT_INBOX_ENABLED: 'true', MCP_PAT_COMBINED_ENABLED: 'false',
      MCP_INTERNAL_ENABLED: 'true', CHATBOT_ENABLED: 'true', CHATBOT_LIVE_SEND_ENABLED: 'true',
      OPENAI_BASE_URL: modelOrigin, OPENAI_AUTH_TOKEN: 'local-fixture',
      ANTHROPIC_AUTH_TOKEN: '', GEMINI_AUTH_TOKEN: '', QWEN_AUTH_TOKEN: '', KIMI_AUTH_TOKEN: '',
    });
    const { getRedis, closeRedis } = await import('../../backend/src/shared/redis-client.js');
    clean.push(closeRedis);
    const redis = await getRedis();
    assert.ok(redis);
    const { prisma } = await import('../../backend/src/shared/database/prisma-client.js');
    try {
      await prisma.organization.createMany({ data: [
        { id: org, name: 'MCP fixture' }, { id: otherOrg, name: 'Outside fixture' },
      ] });
      await prisma.permissionGroup.create({ data: {
        id: memberGroup, orgId: org, name: 'MCP member', grants: { mcp: { access: true }, mcp_audit: { access: true } },
      } });
      await prisma.user.createMany({ data: users.map(({ id, orgId, role, email }) => ({
        id, orgId, role, email, fullName: email, passwordHash, passwordChangedAt: date,
        permissionGroupId: id === member.id ? memberGroup : null,
      })) });
      await prisma.contact.create({ data: { orgId: org, fullName: searchText } });
      await prisma.zaloAccount.createMany({ data: [
        { id: accountId, orgId: org, ownerUserId: owner.id, displayName: 'Nick giả lập', status: 'connected', zaloUid: 'fixture-nick' },
        { id: omittedAccountId, orgId: org, ownerUserId: owner.id, displayName: 'Nick ngoài token', status: 'connected', zaloUid: 'omitted-nick' },
      ] });
      await prisma.conversation.createMany({ data: [
        { id: conversationId, orgId: org, zaloAccountId: accountId, externalThreadId: 'fixture-group', groupName: fixtureRecipient, threadType: 'group' },
        { id: omittedConversationId, orgId: org, zaloAccountId: omittedAccountId, externalThreadId: 'omitted-group', groupName: 'Nhóm ngoài token', threadType: 'group' },
      ] });

      const { createWorkspaceConnections } = await import('../../backend/src/modules/mcp-auth/workspace-connections.js');
      const { authorizeMcpDispatch, readMcpWorkspacePolicy } = await import('../../backend/src/modules/mcp-auth/workspace-policy.js');
      const { writeWorkspaceMcpAudit } = await import('../../backend/src/modules/mcp-auth/workspace-audit.js');
      const { mountMcpWorkspaceSettings } = await import('../../backend/src/modules/mcp-auth/workspace-settings-routes.js');
      const { userHasGrant } = await import('../../backend/src/modules/rbac/permission-group-service.js');
      const { createRestExchange } = await import('../../backend/src/modules/mcp-auth/routes.js');
      const { authenticateMcpPat, isMcpPatBearer } = await import('../../backend/src/modules/mcp-auth/workspace-tokens.js');
      const { mountMcpWorkspaceTokens } = await import('../../backend/src/modules/mcp-auth/workspace-token-routes.js');
      const { mountWorkspaceWriteRuntime } = await import('../../backend/src/modules/mcp-auth/write-runtime.js');
      const { zaloPool } = await import('../../backend/src/modules/zalo/zalo-pool.js');
      const effects: { text: string; thread: string }[] = [];
      const fakeInstance = { api: { async sendMessage(input: { msg: string }, thread: string) {
        effects.push({ text: input.msg, thread });
        if (input.msg === timeoutMessage) throw new Error('Fixture transport lost its acknowledgment');
        return { message: { msgId: 'fixture-' + effects.length } };
      } } };
      zaloPool.getInstance = ((id: string) => id === accountId ? fakeInstance : undefined) as unknown as typeof zaloPool.getInstance;
      const { createOAuthProvider } = await import('../../backend/src/modules/mcp-auth/provider.js');
      const { mcpTraceId, restSecrets } = await import('../../backend/src/modules/mcp-auth/credential.js');
      const { createMcpHttpHandler } = await import('../../mcp/src/http.ts');
      let provider: ReturnType<typeof createOAuthProvider>;
      let mcp: RequestListener;
      const server = createServer((request, response) => {
        const path = request.url?.split('?')[0];
        if (path === '/mcp') return mcp(request, response);
        if (path === '/callback') return response.end('OAuth callback received.');
        provider.handle(request, response);
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      clean.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
      const issuer = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const resource = issuer + '/mcp';
      const findIdentity = async (id: string) => users.find(user => user.id === id) ?? null;
      const source = new Map<string, OAuthGrantObservation>();
      const connections = createWorkspaceConnections({
        findIdentity,
        isEnabled: async orgId => (await readMcpWorkspacePolicy(orgId)).enabled,
        canUseMcp: identity => userHasGrant(identity.id, 'mcp', 'access', { orgId: identity.orgId }),
        getSource: id => id === issuer ? provider.oauthStore : id === importedIssuer ? {
          inspectGrant: async grantId => {
            const observation = source.get(grantId);
            return observation ? { status: 'active', observation } : { status: 'access_lost' };
          },
          revokeGrant: async grantId => { source.delete(grantId); },
        } : undefined,
      });
      provider = createOAuthProvider({
        issuer, resource, redis, prefix: 'mcp-browser:' + randomUUID() + ':',
        cookieKey: randomBytes(32).toString('hex'),
        jwks: { keys: [{ ...generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' }), kid: 'fixture' }] },
        findIdentity, connections,
        async authenticate(email, givenPassword) {
          assert.equal(email, owner.email);
          assert.equal(givenPassword, password);
          return owner;
        },
        clients: [{
          client_id: liveClient, application_type: 'native', token_endpoint_auth_method: 'none',
          redirect_uris: [issuer + '/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        }],
      });
      async function importConnection(user: typeof owner | typeof member, clientId: string) {
        const grantId = randomUUID();
        const observation: OAuthGrantObservation = {
          issuer: importedIssuer, grantId, orgId: user.orgId, userId: user.id, clientId, stage: 'backfill',
          status: 'active', scopes: ['crm:read'], expiresAt: new Date(Date.now() + 10 * 60_000),
        };
        source.set(grantId, observation);
        const connection = await connections.observe(observation);
        assert.ok(connection);
        return { ...connection, grantId };
      }
      const own = await importConnection(member, 'personal-client');
      const foreign = await importConnection(outsider, 'outside-client');
      const foreignTraceId = randomUUID();
      await writeWorkspaceMcpAudit({
        orgId: otherOrg, actorId: outsider.id, source: 'oauth', tool: 'outside_operation',
        clientId: 'outside-client', connectionId: foreign.connectionId, traceId: foreignTraceId, outcome: 'success',
      });

      const app: Parameters<typeof signFixtureAccess>[0] = backend('fastify')();
      try {
        await app.register(backend('@fastify/jwt'), { secret: process.env.JWT_SECRET });
        await app.register(backend('@fastify/multipart'));
        const { authRoutes } = await import('../../backend/src/modules/auth/auth-routes.js');
        const { contactRoutes } = await import('../../backend/src/modules/contacts/contact-routes.js');
        const { chatRoutes } = await import('../../backend/src/modules/chat/chat-routes.js');
        const { registerCatalogRoutes } = await import('../../backend/src/modules/chatbot/catalog/routes.js');
        const { registerEngineRoutes } = await import('../../backend/src/modules/chatbot/engine/routes.js');
        mountWorkspaceWriteRuntime(app);
        await app.register(authRoutes);
        await app.register(contactRoutes);
        await app.register(chatRoutes);
        await app.register(registerCatalogRoutes);
        await app.register(registerEngineRoutes);
        mountMcpWorkspaceSettings(app, connections, () => 'available', resource);
        mountMcpWorkspaceTokens(app, { patEnabled: () => true, issuanceEnabled: () => true });
        await app.register(backend('@fastify/static'), { root: dist });
        app.setNotFoundHandler((request, reply) => request.url.startsWith('/api/') || request.url.startsWith('/socket.io')
          ? reply.code(404).send()
          : reply.sendFile('index.html'));
        const origin = await app.listen({ host: '127.0.0.1', port: 0 });
        mcp = createMcpHttpHandler({
          resource, issuer, crmUrl: origin, bridgeSecret: restSecrets.peer,
          exchange: createRestExchange(token => isMcpPatBearer(token) ? authenticateMcpPat(token) : provider.exchange(token)),
          workspaceAudit: writeWorkspaceMcpAudit,
        });
        const [ownerToken, memberToken] = await Promise.all([owner, member].map(user => signFixtureAccess(app, db.pool, user.id, user.orgId)));
        const browser = await chromium.launch();
        try {
          const tokens = await issueOAuth(browser, issuer, password);
          const live = await provider.exchange(tokens.access_token);
          assert.ok(live?.connectionId);
          const firstCall = await callMcp(issuer, tokens.access_token);
          assert.equal(firstCall.status, 200);
          const result = (await firstCall.json()).result;
          assert.equal(result.isError, undefined);
          assert.ok(JSON.stringify(result.content).includes(searchText));
          const traceId = result._meta['zalocrm/traceId'];
          assert.match(traceId, mcpTraceId);
          async function visit(token?: string, query = '', mobile = false) {
            const context = await browser.newContext({
              serviceWorkers: 'block', ...(mobile && { viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true }),
            });
            await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
            if (token) await context.addInitScript(jwt => localStorage.setItem('token', jwt), token);
            const page = await context.newPage();
            page.setDefaultTimeout(10_000);
            await page.goto(origin + settingsPath + query);
            return { page, context };
          }
          const anonymous = await visit();
          await anonymous.page.waitForURL('**/login');
          await anonymous.context.close();

          const staff = await visit(memberToken, '?tab=audit&scope=workspace&traceId=' + traceId, true);
          const staffMain = staff.page.locator('.mcp-settings');
          await staffMain.getByRole('alert').filter({ hasText: 'Bạn không có quyền xem dữ liệu toàn workspace' }).waitFor();
          assert.equal(await staffMain.getByRole('list', { name: 'Chi tiết truy vết' }).count(), 0);
          await staffMain.getByRole('tab', { name: 'Kết nối' }).click();
          const staffList = staffMain.getByRole('list', { name: 'Danh sách kết nối' });
          await staffList.getByText('personal-client').waitFor();
          assert.equal(await staffList.getByText('previous-client').count(), 0);
          assert.equal(await staffMain.getByRole('tab', { name: 'Quyền & chính sách' }).count(), 0);
          assert.equal(await staffList.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          const memberHeaders = { authorization: 'Bearer ' + memberToken };
          const mine = await staff.page.request.get(origin + apiPath + '/connections?scope=mine', {
            headers: memberHeaders,
          });
          assert.equal(mine.status(), 200);
          const serialized = await mine.text();
          for (const privateValue of [importedIssuer, 'grantId', own.grantId, 'generation', liveClient, 'outside-client']) {
            assert.equal(serialized.includes(privateValue), false);
          }
          const deniedAudit = await staff.page.request.get(origin + apiPath + '/audit/' + traceId + '?scope=workspace', { headers: memberHeaders });
          assert.equal(deniedAudit.status(), 403);

          const legacyLink = await visit(ownerToken, '?tab=approvals&approvalId=' + randomUUID());
          await legacyLink.page.waitForURL(origin + settingsPath);
          const legacyMain = legacyLink.page.locator('.mcp-settings');
          await legacyMain.getByRole('tab', { name: 'Kết nối', selected: true }).waitFor();
          assert.equal(await legacyMain.getByRole('tab', { name: 'Phê duyệt', exact: true }).count(), 0);
          await legacyLink.context.close();

          const admin = await visit(ownerToken, '?scope=workspace');
          const adminMain = admin.page.locator('.mcp-settings');
          const adminList = adminMain.getByRole('list', { name: 'Danh sách kết nối' });
          await adminList.getByText(liveClient).waitFor();
          await adminList.getByText('personal-client').waitFor();
          assert.equal(await adminList.getByText('outside-client').count(), 0);
          const provenance = { source: 'oauth' as const, orgId: org, actorId: owner.id,
            connectionId: live.connectionId, generation: live.generation };
          assert.equal(await authorizeMcpDispatch(provenance), null);

          await adminMain.getByRole('tab', { name: 'Kết nối' }).press('End');
          await adminMain.getByRole('button', { name: 'Tạm dừng MCP', exact: true }).click();
          assert.equal((await readMcpWorkspacePolicy(org)).enabled, true);
          await confirm(admin.page, 'Tạm dừng MCP');
          await adminMain.getByText('Đã tạm dừng MCP.', { exact: true }).waitFor();
          assert.equal(await authorizeMcpDispatch(provenance), 'MCP_WORKSPACE_PAUSED');
          const paused = await callMcp(issuer, tokens.access_token);
          assert.equal(paused.status, 403);
          assert.equal((await paused.json()).code, 'MCP_WORKSPACE_PAUSED');
          assert.match(paused.headers.get('x-zalocrm-trace-id') ?? '', mcpTraceId);
          assert.equal((await readMcpWorkspacePolicy(otherOrg)).enabled, true);
          await adminMain.getByRole('button', { name: 'Mở lại MCP', exact: true }).click();
          await confirm(admin.page, 'Mở lại MCP');
          await adminMain.getByText('Đã mở lại MCP.', { exact: true }).waitFor();
          assert.equal(await authorizeMcpDispatch(provenance), null);
          const resumed = await callMcp(issuer, tokens.access_token);
          assert.equal(resumed.status, 200);
          assert.equal((await resumed.json()).result.isError, undefined);

          await admin.page.setViewportSize({ width: 360, height: 780 });
          await adminMain.getByRole('tab', { name: 'Token', exact: true }).click();
          await adminMain.getByRole('button', { name: 'Tạo token', exact: true }).click();
          await adminMain.getByLabel('Tên token').fill('Codex fixture');
          const toolSearch = adminMain.getByLabel('Tìm công cụ hoặc nhóm');
          for (const name of ['get_ai_usage', 'get_my_crm_profile']) {
            await toolSearch.fill(name);
            assert.equal(await adminMain.getByRole('checkbox', { name, exact: true }).isEnabled(), true);
            assert.equal(await adminMain.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          }
          await adminMain.getByLabel('Loại phạm vi').selectOption('nick');
          await adminMain.getByRole('checkbox', { name: /Nick giả lập/ }).check();
          await toolSearch.fill('get_zalo_sync_operation');
          await adminMain.getByRole('checkbox', { name: 'get_zalo_sync_operation', exact: true }).waitFor();
          await toolSearch.fill('pin_conversation');
          const pin = adminMain.getByRole('checkbox', { name: 'pin_conversation', exact: true });
          assert.equal(await pin.isDisabled(), true);
          assert.equal(await adminMain.locator('#mcp-token-tool-help-pin_conversation').getByRole('link').getAttribute('href'), '/chat');
          await toolSearch.fill('');
          const inboxGroup = adminMain.locator('#mcp-token-group-inbox_read');
          assert.equal(await inboxGroup.getAttribute('open'), null);
          await inboxGroup.locator('summary').press('Enter');
          await inboxGroup.getByRole('checkbox', { name: 'list_conversations', exact: true }).check();
          await inboxGroup.getByRole('checkbox', { name: 'list_conversation_messages', exact: true }).check();
          const previewResponse = admin.page.waitForResponse(response => response.url() === origin + apiPath + '/tokens/preview'
            && response.request().method() === 'POST');
          await adminMain.getByRole('button', { name: 'Xem trước quyền cấp', exact: true }).click();
          const selection = await previewResponse;
          assert.equal(selection.status(), 200);
          assert.match(selection.headers()['cache-control'] ?? '', /no-store/);
          const selectionBody = await selection.json();
          assert.deepEqual(selectionBody.tools, ['list_conversations', 'list_conversation_messages']);
          assert.deepEqual(selectionBody.zaloAccountIds, [accountId]);
          assert.equal('secret' in selectionBody, false);
          const review = adminMain.locator('#mcp-token-review');
          await review.getByText('Nick giả lập', { exact: true }).waitFor();
          assert.equal(await review.getByText('Nick ngoài token', { exact: true }).count(), 0);
          assert.equal(await review.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          const createdResponse = admin.page.waitForResponse(response => response.url() === origin + apiPath + '/tokens'
            && response.request().method() === 'POST');
          await review.getByRole('button', { name: 'Cấp token', exact: true }).click();
          const created = await createdResponse;
          assert.equal(created.status(), 201);
          assert.match(created.headers()['cache-control'] ?? '', /no-store/);
          const secretBox = adminMain.locator('#mcp-token-secret');
          const personalToken = await secretBox.innerText();
          assert.ok(personalToken.startsWith('zcrm_mcp_'));
          assert.equal(await adminMain.evaluate(element => element.scrollWidth <= element.clientWidth), true);
          assert.equal(admin.page.url().includes(personalToken), false);
          assert.equal(await admin.page.evaluate(token => [localStorage, sessionStorage].some(storage =>
            Object.values(storage).some((value: string) => value.includes(token))), personalToken), false);
          const readArgs = { threadType: 'group' };
          const patRead = await callMcp(issuer, personalToken, 'list_conversations', readArgs);
          assert.equal(patRead.status, 200);
          const listed = (await patRead.json()).result.structuredContent;
          assert.deepEqual(listed.conversations.map((row: { id: string }) => row.id), [conversationId]);
          assert.equal(listed.total, 1);
          const omittedHistory = await callMcp(issuer, personalToken, 'list_conversation_messages', { conversationId: omittedConversationId });
          assert.equal((await omittedHistory.json()).result.isError, true);
          const unselectedTool = await callMcp(issuer, personalToken, 'get_conversation', { conversationId });
          assert.equal(unselectedTool.status, 403);
          assert.equal((await unselectedTool.json()).code, 'MCP_TOOL_NOT_ALLOWED');
          const writeWithReadOnlyPat = await callMcp(issuer, personalToken, 'send_message', {
            conversationId, content: patMessage, echoId: randomUUID(),
          });
          assert.equal(writeWithReadOnlyPat.status, 403);
          assert.equal(effects.length, 0);
          await adminMain.getByRole('button', { name: 'Đóng', exact: true }).click();
          await secretBox.waitFor({ state: 'detached' });
          await admin.page.setViewportSize({ width: 1280, height: 720 });
          const tokenList = adminMain.getByRole('list', { name: 'Danh sách token MCP' });
          assert.equal((await tokenList.innerText()).includes(personalToken), false);
          await adminMain.getByRole('button', { name: 'Xoay token Codex fixture' }).click();
          await confirm(admin.page, 'Xoay token');
          const replacement = await secretBox.innerText();
          assert.ok(replacement.startsWith('zcrm_mcp_') && replacement !== personalToken);
          assert.equal((await callMcp(issuer, personalToken, 'list_conversations', readArgs)).status, 401);
          assert.equal((await callMcp(issuer, replacement, 'list_conversations', readArgs)).status, 200);
          await adminMain.getByRole('button', { name: 'Đóng', exact: true }).click();
          await adminMain.getByRole('tab', { name: 'Quyền & chính sách' }).click();
          await adminMain.getByLabel('Thời hạn tối đa (ngày)').fill('10');
          await adminMain.getByRole('button', { name: 'Xem trước ảnh hưởng', exact: true }).click();
          await adminMain.getByText('1 token sẽ rút ngắn thời hạn').waitFor();
          await adminMain.getByRole('button', { name: 'Xác nhận cập nhật', exact: true }).click();
          await adminMain.getByRole('status').filter({ hasText: 'Đã cập nhật thời hạn' }).waitFor();
          await adminMain.getByRole('tab', { name: 'Token', exact: true }).click();
          await adminMain.getByRole('button', { name: 'Thu hồi token Codex fixture' }).click();
          await confirm(admin.page, 'Thu hồi token');
          await tokenList.getByText('Đã thu hồi', { exact: true }).waitFor();
          assert.equal((await callMcp(issuer, replacement, 'list_conversations', readArgs)).status, 401);
          assert.equal((await callMcp(issuer, tokens.access_token)).status, 200);

          delete process.env.MCP_PAT_COMBINED_ENABLED;
          const combinedBrowser = await visit(ownerToken, '?tab=tokens');
          try {
            const main = combinedBrowser.page.locator('.mcp-settings');
            await main.getByRole('tab', { name: 'Token', exact: true }).click();
            await main.getByRole('button', { name: 'Tạo token', exact: true }).click();
            await main.locator('#mcp-token-issuance-mode').selectOption('template');
            await main.locator('#mcp-token-template').selectOption('customer-support-read');
            await main.getByLabel('Tên token').fill('CSKH kết hợp');
            await main.locator('#mcp-token-nick-mode').selectOption('selected');
            await main.getByRole('checkbox', { name: /Nick giả lập/ }).check();
            const combinedPreview = combinedBrowser.page.waitForResponse(response =>
              response.url() === origin + apiPath + '/tokens/preview' && response.request().method() === 'POST');
            await main.getByRole('button', { name: 'Xem trước quyền cấp', exact: true }).click();
            const preview = await combinedPreview;
            assert.equal(preview.status(), 200);
            const selection = await preview.json();
            assert.equal(selection.scopeMode, 'mixed');
            assert.deepEqual(selection.nickGrants.read, [accountId]);
            assert.ok(selection.tools.some((tool: { name: string }) => tool.name === 'search_contacts'));
            assert.ok(selection.tools.some((tool: { name: string }) => tool.name === 'list_conversations'));
            const previewPanel = main.locator('#mcp-token-review');
            await previewPanel.getByRole('button', { name: 'Cấp token', exact: true }).click();
            const revealed = main.locator('#mcp-token-secret');
            const combinedSecret = await revealed.innerText();
            assert.match(combinedSecret, /^zcrm_mcp_/);
            assert.ok(JSON.stringify((await (await callMcp(issuer, combinedSecret)).json()).result).includes(searchText));
            const inbox = await callMcp(issuer, combinedSecret, 'list_conversations', readArgs);
            assert.deepEqual((await inbox.json()).result.structuredContent.conversations.map((row: { id: string }) => row.id), [conversationId]);
            await main.getByRole('button', { name: 'Đóng', exact: true }).click();

            await main.getByRole('button', { name: /Tạo token thay thế.*CSKH kết hợp/ }).click();
            await main.getByLabel('Tên token').fill('CSKH thay thế');
            await main.getByRole('button', { name: 'Xem trước quyền cấp', exact: true }).click();
            await previewPanel.getByRole('button', { name: 'Cấp token', exact: true }).click();
            const successor = await revealed.innerText();
            assert.match(successor, /^zcrm_mcp_/);
            assert.notEqual(successor, combinedSecret);
            assert.equal((await callMcp(issuer, combinedSecret, 'list_conversations', readArgs)).status, 200);
            assert.equal((await callMcp(issuer, successor, 'list_conversations', readArgs)).status, 200);
            await main.getByRole('button', { name: 'Đóng', exact: true }).click();
            await main.getByRole('button', { name: 'Thu hồi token CSKH kết hợp', exact: true }).click();
            await confirm(combinedBrowser.page, 'Thu hồi token');
            await main.getByRole('status').filter({ hasText: 'Đã thu hồi' }).waitFor();
            assert.equal((await callMcp(issuer, combinedSecret, 'list_conversations', readArgs)).status, 401);
            assert.equal((await callMcp(issuer, successor, 'list_conversations', readArgs)).status, 200);

            const templates = main.locator('#mcp-token-templates');
            const templateDetails = templates.locator('details').first();
            const expandTemplates = async () => {
              if (await templateDetails.getAttribute('open') === null) await templateDetails.locator('summary').click();
            };
            await expandTemplates();
            await templates.getByRole('button', { name: 'Tạo bản sao CSKH chỉ đọc', exact: true }).click();
            await templates.getByLabel('Tên mẫu').fill('Mẫu Inbox fixture');
            await templates.getByRole('button', { name: 'Lưu mẫu', exact: true }).click();
            await templates.getByRole('status').filter({ hasText: 'Đã lưu mẫu quyền' }).waitFor();
            const savedTemplate = templates.getByText('Mẫu Inbox fixture', { exact: true });
            await savedTemplate.waitFor({ state: 'attached' });
            await expandTemplates();
            await templates.getByRole('button', { name: 'Chỉnh sửa Mẫu Inbox fixture', exact: true }).click();
            await templates.getByLabel('Mô tả').fill('Chỉ đọc cho fixture');
            await templates.getByRole('button', { name: 'Lưu mẫu', exact: true }).click();
            await templates.getByText('Chỉ đọc cho fixture', { exact: true }).waitFor({ state: 'attached' });
            await expandTemplates();
            await templates.getByRole('button', { name: 'Lưu trữ Mẫu Inbox fixture', exact: true }).click();
            await confirm(combinedBrowser.page, 'Lưu trữ mẫu');
            await savedTemplate.waitFor({ state: 'detached' });
          } finally {
            process.env.MCP_PAT_COMBINED_ENABLED = 'false';
            await combinedBrowser.context.close();
          }

          const ownerHeaders = { authorization: 'Bearer ' + ownerToken };
          const retiredApprovalApi = apiPath + '/approvals/' + randomUUID();
          const retiredPreview = await app.inject({ method: 'GET', url: retiredApprovalApi, headers: ownerHeaders });
          assert.equal(retiredPreview.statusCode, 404);
          const retiredDecision = await app.inject({ method: 'POST', url: retiredApprovalApi + '/approve', headers: ownerHeaders, payload: {} });
          assert.equal(retiredDecision.statusCode, 404);

          const sendMessage = async (token: string, args: { conversationId: string; content: string; echoId: string }) => {
            const response = await callMcp(issuer, token, 'send_message', args);
            assert.equal(response.status, 200);
            const { result } = await response.json();
            assert.ok(result);
            return result;
          };
          const firstSend = { conversationId, content: fixtureMessage, echoId: randomUUID() };
          const sent = await sendMessage(tokens.access_token, firstSend);
          assert.equal(sent.isError, undefined);
          assert.equal(sent.structuredContent.content, fixtureMessage);
          assert.match(sent.structuredContent.echoId, mcpTraceId);
          assert.deepEqual(effects, [{ text: fixtureMessage, thread: 'fixture-group' }]);
          const replay = await sendMessage(tokens.access_token, firstSend);
          assert.equal(replay.isError, undefined);
          assert.equal(replay.structuredContent.duplicate, true);
          assert.equal(replay.structuredContent.operationId, sent.structuredContent.echoId);
          assert.equal(effects.length, 1);

          const uncertainSend = { conversationId, content: timeoutMessage, echoId: randomUUID() };
          assert.equal((await sendMessage(tokens.access_token, uncertainSend)).isError, true);
          const uncertainReplay = await sendMessage(tokens.access_token, uncertainSend);
          assert.equal(uncertainReplay.isError, true);
          assert.match(uncertainReplay.content[0].text, /MCP_WRITE_OUTCOME_UNKNOWN/);
          assert.deepEqual(effects.at(-1), { text: timeoutMessage, thread: 'fixture-group' });
          assert.equal(effects.length, 2);

          const writeSelection = {
            label: 'Tin nhắn cục bộ', toolGroups: ['chat_send'], toolNames: ['send_message'],
            scopes: ['crm:write'], zaloAccountIds: [accountId],
          };
          const writePreview = await app.inject({ method: 'POST', url: apiPath + '/tokens/preview',
            headers: ownerHeaders, payload: writeSelection });
          assert.equal(writePreview.statusCode, 200, writePreview.json().code);
          const writePat = await app.inject({ method: 'POST', url: apiPath + '/tokens', headers: ownerHeaders,
            payload: { ...writeSelection, selectionVersion: writePreview.json().selectionVersion } });
          assert.equal(writePat.statusCode, 201, writePat.json().code);
          const { secret: writeToken } = writePat.json();
          const patSend = { conversationId, content: patMessage, echoId: randomUUID() };
          const outOfScope = await sendMessage(writeToken, { ...patSend, conversationId: omittedConversationId });
          assert.equal(outOfScope.isError, true);
          assert.equal(effects.length, 2);
          const sentWithPat = await sendMessage(writeToken, patSend);
          assert.equal(sentWithPat.isError, undefined);
          assert.equal(sentWithPat.structuredContent.content, patMessage);
          assert.match(sentWithPat.structuredContent.echoId, mcpTraceId);
          const patReplay = await sendMessage(writeToken, patSend);
          assert.equal(patReplay.isError, undefined);
          assert.equal(patReplay.structuredContent.duplicate, true);
          assert.equal(patReplay.structuredContent.operationId, sentWithPat.structuredContent.echoId);
          assert.deepEqual(effects.at(-1), { text: patMessage, thread: 'fixture-group' });
          assert.equal(effects.length, 3);

          const assistantPage = admin.page;
          await assistantPage.goto(origin + '/assistants/profiles');
          await assistantPage.locator('header').filter({ hasText: 'Trợ lý của tổ chức' })
            .getByRole('button', { name: '+ Tạo trợ lý', exact: true }).click();
          await assistantPage.getByLabel('Tên trợ lý').fill('Trợ lý MCP thử nghiệm');
          await assistantPage.getByLabel('Vai trò').fill('Trợ lý nội bộ');
          await assistantPage.getByLabel('Chỉ dẫn', { exact: true }).fill('Gửi tin nhắn theo yêu cầu trong CRM.');
          await assistantPage.getByLabel('Nhà cung cấp').selectOption('openai');
          await assistantPage.getByLabel('Mô hình').selectOption('gpt-4.1-mini');
          await assistantPage.getByLabel('Mức quyền').selectOption('write');
          await assistantPage.getByRole('checkbox', { name: 'Gửi tin nhắn Zalo qua MCP CRM', exact: true }).check();
          await assistantPage.getByRole('button', { name: 'Lưu và xuất bản' }).click();
          await assistantPage.getByText('Đã xuất bản trợ lý.').waitFor();
          await assistantPage.goto(origin + '/assistants/sessions');
          await assistantPage.getByRole('textbox', { name: 'Nhập tin nhắn cho trợ lý' }).fill('Gửi tin nhắn cho nhóm thử nghiệm.');
          await assistantPage.getByRole('button', { name: 'Gửi tin nhắn', exact: true }).click();
          await assistantPage.getByRole('link', { name: 'Xem chi tiết lượt AI', exact: true }).waitFor();
          assert.deepEqual(effects.at(-1), { text: assistantMessage, thread: 'fixture-group' });
          assert.equal(effects.length, 4);
          await assistantPage.reload();
          await assistantPage.getByRole('link', { name: 'Xem chi tiết lượt AI', exact: true }).waitFor();
          assert.equal(await assistantPage.getByRole('link', { name: 'Xem yêu cầu phê duyệt MCP', exact: true }).count(), 0);
          assert.equal(effects.length, 4);

          process.env.CHATBOT_LIVE_SEND_ENABLED = 'false';
          try {
            await assistantPage.getByRole('textbox', { name: 'Nhập tin nhắn cho trợ lý' }).fill('Thử gửi khi đã tắt gửi tự động.');
            await assistantPage.getByRole('button', { name: 'Gửi tin nhắn', exact: true }).click();
            await assistantPage.getByText('Đã xử lý yêu cầu gửi.', { exact: true }).waitFor();
            assert.equal(effects.length, 4);
          } finally {
            process.env.CHATBOT_LIVE_SEND_ENABLED = 'true';
          }

          await admin.page.goto(origin + settingsPath + '?tab=audit&scope=workspace&traceId=' + traceId);
          const traceList = adminMain.getByRole('list', { name: 'Chi tiết truy vết' });
          await traceList.getByRole('heading', { name: 'search_contacts' }).waitFor();
          await traceList.getByText('Thành công', { exact: true }).waitFor();
          await traceList.getByText('GET /api/v1/contacts', { exact: true }).waitFor();
          const visibleTrace = await traceList.innerText();
          assert.match(visibleTrace, new RegExp(live.connectionId));
          for (const privateValue of [searchText, tokens.access_token, tokens.refresh_token]) {
            assert.equal(visibleTrace.includes(privateValue), false);
          }
          assert.equal(await adminMain.getByText(foreignTraceId).count(), 0);
          await admin.page.goto(origin + settingsPath + '?scope=workspace');
          await adminMain.getByRole('button', { name: 'Thu hồi kết nối ' + liveClient }).click();
          assert.ok(await provider.exchange(tokens.access_token));
          await confirm(admin.page, 'Thu hồi');
          await adminList.getByRole('listitem').filter({ hasText: liveClient }).getByText('Đã thu hồi', { exact: true }).waitFor();
          assert.equal(await authorizeMcpDispatch(provenance), 'MCP_CONNECTION_REVOKED');
          const revoked = await callMcp(issuer, tokens.access_token);
          assert.equal(revoked.status, 401);
          assert.equal((await revoked.json()).error, 'invalid_token');
          await adminMain.getByRole('tab', { name: 'Nhật ký' }).click();
          const adminAudit = adminMain.getByRole('list', { name: 'Nhật ký MCP' });
          await adminMain.getByText('Bộ lọc nâng cao', { exact: true }).click();
          for (const operation of ['workspace_pause', 'workspace_resume', 'oauth_revoke', 'token_issue', 'token_rotate', 'token_revoke',
            'token_replace', 'token_template_create', 'token_template_update', 'token_template_archive']) {
            await adminMain.getByLabel('Thao tác backend').fill(operation);
            await adminMain.getByRole('button', { name: 'Lọc nhật ký' }).click();
            await adminAudit.getByRole('heading', { name: operation, exact: true }).first().waitFor();
          }
          await admin.context.close();

          await prisma.permissionGroup.update({ where: { id: memberGroup }, data: { grants: {} } });
          await staff.page.goto(origin + settingsPath + '?tab=policy');
          await staffMain.getByRole('alert').filter({ hasText: 'Bạn không có quyền mở mục này' }).waitFor();
          await staffList.getByText('Đã mất quyền truy cập', { exact: true }).waitFor();
          await staff.page.getByRole('button', { name: /Danh mục cài đặt/ }).click();
          await staff.page.getByRole('link', { name: 'MCP', exact: true }).waitFor();
          await staffMain.getByRole('button', { name: 'Thu hồi kết nối personal-client' }).click();
          await confirm(staff.page, 'Thu hồi');
          await staffList.getByText('Đã thu hồi', { exact: true }).waitFor();
          assert.equal(await connections.isRevoked(importedIssuer, own.grantId), true);
          assert.equal(await connections.isRevoked(importedIssuer, foreign.grantId), false);
          await staff.context.close();
        } finally {
          await browser.close();
        }
      } finally {
        await app.close();
      }
    } finally {
      await prisma.$disconnect();
    }
  } finally {
    const errors: unknown[] = [];
    for (const close of clean.reverse()) {
      try { await close(); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Could not clean up the MCP journey fixtures.');
  }
}

await run();
console.log('MCP workspace browser journey passed.');
