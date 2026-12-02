import { signFixtureAccess } from '../../backend/tests/auth-session-fixture.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createChatbotDb } from '../../backend/tests/chatbot-db-fixture.js';

const backend = createRequire(new URL('../../backend/package.json', import.meta.url));
const fastify = backend('fastify');
const dist = fileURLToPath(new URL('../dist', import.meta.url));
const clean: Array<() => Promise<unknown>> = [];
const account = randomUUID(),
  org = randomUUID(),
  owner = randomUUID(),
  conv = randomUUID(),
  contact = randomUUID();
let sends = 0,
  generations = 0;
const answer = 'Học phí HSK3 là 3 triệu.',
  updated = 'Học phí HSK3 là 4 triệu.';
const exec = promisify(execFile);

async function startRedis() {
  const directory = await mkdtemp(join(tmpdir(), 'chatbot-browser-'));
  const socket = join(directory, 'redis.sock');
  const server = spawn(
    'redis-server',
    ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no', '--dir', directory],
    { stdio: 'ignore' },
  );
  const stopped = once(server, 'exit');
  clean.push(async () => {
    try {
      if (server.exitCode === null) {
        server.kill('SIGTERM');
        await stopped;
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await exec('redis-cli', ['-s', socket, 'ping'])).stdout.trim() === 'PONG') return socket;
    } catch {}
    await delay(100);
  }
  throw Error('Máy chủ Redis thử nghiệm không sẵn sàng.');
}
async function main() {
  const db = await createChatbotDb();
  clean.push(db.close);
  const redis = await startRedis();
  const provider = fastify();
  provider.post('/v1/chat/completions', async (req) => {
    generations++;
    const last = req.body.messages.at(-1);
    const evidence = JSON.parse(last.content).evidence;
    const text = evidence.find((hit: { text: string }) => hit.text.includes('HSK3'))?.text || 'Thiếu căn cứ';
    return {
      id: 'fixture-completion',
      model: 'gpt-4.1-mini',
      choices: [
        {
          finish_reason: 'stop',
          message: { role: 'assistant', content: JSON.stringify({ decision: 'reply', text }) },
        },
      ],
      usage: { total_tokens: 11 },
    };
  });
  const origin = await provider.listen({ host: '127.0.0.1', port: 0 });
  clean.push(() => provider.close());
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DOTENV_CONFIG_PATH: '/dev/null',
    DATABASE_URL: db.url,
    REDIS_URL: redis,
    CHATBOT_ENABLED: 'true',
    CHATBOT_LIVE_SEND_ENABLED: 'false',
    JWT_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32),
    OPENAI_BASE_URL: origin,
    OPENAI_AUTH_TOKEN: 'local-test',
    ANTHROPIC_AUTH_TOKEN: '',
    GEMINI_AUTH_TOKEN: '',
    QWEN_AUTH_TOKEN: '',
    KIMI_AUTH_TOKEN: '',
  });
  const { prisma } = await import('../../backend/src/shared/database/prisma-client.js');
  clean.push(() => prisma.$disconnect());
  const { closeRedis, getRedis } = await import('../../backend/src/shared/redis-client.js');
  clean.push(closeRedis);
  assert.equal(await (await getRedis())?.ping(), 'PONG');
  await db.pool.query("INSERT INTO organizations(id,name,updated_at) VALUES($1,'Lớp thử',now())", [org]);
  await db.pool.query(
    "INSERT INTO users(id,org_id,email,password_hash,full_name,role,password_changed_at,updated_at) VALUES($1,$2,'teacher@example.invalid','no-login','Giáo viên','owner',now(),now())",
    [owner, org],
  );
  await db.pool.query(
    "INSERT INTO zalo_accounts(id,org_id,owner_user_id,display_name,status,zalo_uid) VALUES($1,$2,$3,'Nick nội bộ','connected','fixture-school')",
    [account, org, owner],
  );
  await db.pool.query(
    "INSERT INTO contacts(id,org_id,full_name,updated_at) VALUES($1,$2,'Khách thử',now())",
    [contact, org],
  );
  await db.pool.query(
    "INSERT INTO conversations(id,org_id,zalo_account_id,contact_id,external_thread_id,last_message_at) VALUES($1,$2,$3,$4,'fixture-dm',now())",
    [conv, org, account, contact],
  );
  const { zaloPool } = await import('../../backend/src/modules/zalo/zalo-pool.js');
  const adapter = {
    sendMessage: async () => {
      sends++;
      throw Error('Không được gửi Zalo từ bài thử');
    },
  };
  zaloPool.getApi = ((id: string) => (id === account ? adapter : null)) as typeof zaloPool.getApi;
  const app = fastify();
  await app.register(backend('@fastify/jwt'), { secret: process.env.JWT_SECRET });
  await app.register(backend('@fastify/multipart'));
  const routeModules = await Promise.all([
    import('../../backend/src/modules/auth/auth-routes.js').then((m) => m.authRoutes),
    import('../../backend/src/modules/chat/chat-routes.js').then((m) => m.chatRoutes),
    import('../../backend/src/modules/zalo/zalo-routes.js').then((m) => m.zaloRoutes),
    import('../../backend/src/modules/chatbot/catalog/routes.js').then((m) => m.registerCatalogRoutes),
    import('../../backend/src/modules/chatbot/engine/routes.js').then((m) => m.registerEngineRoutes),
    import('../../backend/src/modules/chatbot/routes.js').then((m) => m.registerBotRoutes),
  ]);
  for (const routes of routeModules) await app.register(routes);
  await app.register(backend('@fastify/static'), { root: dist });
  app.setNotFoundHandler((req, reply) =>
    req.url.startsWith('/api/') || req.url.startsWith('/socket.io')
      ? reply.code(404).send()
      : reply.sendFile('index.html'),
  );
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  clean.push(() => app.close());
  const token = await signFixtureAccess(app, db.pool, owner, org);
  async function request(method: string, url: string, body?: unknown) {
    const r = await app.inject({
      method,
      url: '/api/v1/chatbot' + url,
      headers: { authorization: 'Bearer ' + token },
      payload: body,
    });
    assert.ok(r.statusCode < 300, r.body);
    return r.json();
  }
  const browser = await chromium.launch({ headless: true });
  clean.push(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  await context.route('**/*', (route) =>
    route
      .request()
      .url()
      .startsWith(address + '/')
      ? route.continue()
      : route.abort(),
  );
  await context.addInitScript((value) => localStorage.setItem('token', value), token);
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => console.error('Browser', e.message));
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().includes('/chatbot/'))
      console.error('API', r.status(), new URL(r.url()).pathname);
  });
  const navigation = page.getByRole('navigation', { name: 'Quản lý trợ lý' });
  const toolbar = page.locator('.cb-page-toolbar');
  await page.goto(address + '/assistants/connections');
  await page.getByLabel('URL máy chủ MCP').fill('https://example.org/mcp');
  const tokenInput = page.getByLabel('Mã truy cập Bearer');
  await tokenInput.fill('fixture.secret-for-browser-test');
  await page.getByRole('button', { name: 'Lưu thông tin xác thực' }).click();
  await page.getByText('Đã lưu thông tin xác thực MCP.').waitFor();
  assert.match(await page.getByLabel('Mã tham chiếu mới').inputValue(), /^[a-f0-9-]{36}$/);
  assert.equal(await tokenInput.inputValue(), '');
  await page.getByRole('button', { name: 'Thu hồi mã' }).click();
  await page.getByRole('button', { name: 'Thu hồi', exact: true }).click();
  await page.getByText('Đã thu hồi thông tin xác thực MCP.').waitFor();
  assert.equal(await page.getByLabel('Mã tham chiếu mới').count(), 0);
  await page.goto(address + '/assistants/skills');
  await toolbar.getByRole('button', { name: '+ Thêm mới', exact: true }).click();
  await page.getByLabel('Tên kỹ năng').fill('Tư vấn lớp học');
  await page.getByLabel('Hướng dẫn thực hiện').fill('Báo học phí từ bảng giá đã duyệt.');
  await page.getByRole('button', { name: 'Lưu kỹ năng' }).click();
  await page.getByText('Đã lưu kỹ năng.').waitFor();
  await navigation.getByRole('link', { name: 'Trợ lý', exact: true }).click();
  await toolbar.getByRole('button', { name: '+ Tạo trợ lý', exact: true }).click();
  await page.getByLabel('Tên trợ lý').fill('Trợ giảng');
  await page.getByLabel('Vai trò').fill('Tư vấn học viên');
  await page.getByLabel('Chỉ dẫn', { exact: true }).fill('Trích dẫn thông tin học phí đã duyệt.');
  await page.getByLabel('Nhà cung cấp').selectOption('openai');
  await page.getByLabel('Mô hình').selectOption('gpt-4.1-mini');
  await page.getByLabel(/Tư vấn lớp học/).check();
  await page.getByRole('button', { name: 'Lưu và xuất bản' }).click();
  await page.getByText('Đã xuất bản trợ lý.').waitFor();
  const agent = (await request('GET', '/assistants')).items[0];
  await navigation.getByRole('link', { name: 'Tài liệu', exact: true }).click();
  await toolbar.getByRole('button', { name: '+ Thêm tài liệu', exact: true }).click();
  await page.getByLabel('Tên tài liệu').fill('Học phí HSK3');
  await page.getByLabel('Nội dung', { exact: true }).fill(answer);
  await page.getByRole('button', { name: 'Lưu và xem trước' }).click();
  await page.getByRole('button', { name: 'Xuất bản phiên bản này' }).click();
  await page.getByText('Đã xuất bản.', { exact: true }).waitFor();
  await page.goto(address + '/assistants/profiles/' + agent.id);
  await page.getByRole('checkbox', { name: /Học phí HSK3/ }).check();
  await page.getByRole('button', { name: 'Lưu và xuất bản' }).click();
  await page.getByText('Đã xuất bản trợ lý.').waitFor();
  const publishedAgent = await request('GET', '/assistants/' + agent.id);
  assert.equal(publishedAgent.documentIds.length, 1);
  assert.equal(publishedAgent.permission, 'read_docs');
  await page.getByRole('link', { name: 'Bot trực', exact: true }).click();
  await toolbar.getByRole('button', { name: 'Tạo bot', exact: true }).click();
  await page.getByLabel(/Nick nội bộ/).check();
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  const controls = page.locator('.cb-page');
  await controls.hover({ position: { x: 7, y: 20 } });
  await page.mouse.wheel(0, 450);
  await page.waitForFunction(() => (document.querySelector('.cb-page')?.scrollTop ?? 0) > 0);
  await page.getByLabel('Tên bot', { exact: true }).fill('Bot lớp thử');
  await page.getByLabel('Trợ lý phụ trách').selectOption(agent.id);
  await page.getByLabel('Chế độ mặc định trong Inbox').selectOption('draft');
  assert.equal(await page.locator('input[name=permission]').count(), 0);
  if (process.env.CHATBOT_SCREENSHOTS) {
    const dir = process.env.CHATBOT_SCREENSHOTS;
    await page.locator('.cb-page').evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.screenshot({ path: join(dir, 'bot-audience-1440.png') });
  }
  await page.getByLabel('Chờ gom tin riêng (giây)').fill('0');
  await page.getByRole('button', { name: 'Tạo bot ở trạng thái tắt' }).click();
  await page.getByRole('button', { name: 'Bật bot', exact: true }).waitFor();
  const configured = (await request('GET', '/bots')).bots[0];
  await page.getByRole('button', { name: 'Sửa bot', exact: true }).click();
  await page.getByRole('heading', { name: 'Sửa bot trực' }).waitFor();
  assert.equal(await page.getByRole('checkbox', { name: /Học phí HSK3/ }).count(), 0);
  await page.getByRole('button', { name: 'Lưu cấu hình' }).click();
  await page.getByText('Đã lưu cấu hình bot.').waitFor();
  const edited = (await request('GET', '/bots')).bots[0];
  assert.deepEqual(edited.config, configured.config);
  assert.ok(edited.revision > configured.revision);
  await page.getByRole('link', { name: 'Mở cấu hình trợ lý' }).click();
  await page.getByRole('heading', { name: 'Tài liệu của trợ lý' }).waitFor();
  assert.equal(await page.getByRole('checkbox', { name: /Học phí HSK3/ }).isChecked(), true);
  await page.getByRole('link', { name: 'Bot trực', exact: true }).click();
  await page.getByRole('button', { name: /Bot lớp thử/ }).click();
  if (process.env.CHATBOT_SCREENSHOTS) {
    const dir = process.env.CHATBOT_SCREENSHOTS;
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: 800 });
      const layout = page.locator(width === 375 ? '.mobile-main' : '.smax-main');
      const assistantLink = layout.getByRole('link', { name: 'Mở cấu hình trợ lý' });
      await assistantLink.waitFor();
      assert.ok(await layout.locator('.cb-page').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await assistantLink.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(dir, 'bot-console-' + width + '.png') });
    }
  }
  await page.setViewportSize({ width: 1440, height: 950 });
  await page.getByRole('button', { name: 'Bật bot', exact: true }).click();
  await page.getByRole('button', { name: 'Tắt bot', exact: true }).waitFor();
  const { handleIncomingMessage } = await import('../../backend/src/modules/chat/message-handler.js');
  const { processNext } = await import('../../backend/src/modules/chatbot/worker.js');
  const { withTenant } = await import('../../backend/src/shared/tenant/tenant-context.js');
  const text = 'Cho hỏi học phí HSK3 bao nhiêu tiền?';
  const event = {
    accountId: account,
    threadId: 'fixture-dm',
    threadType: 'user' as const,
    msgId: '35671888',
    senderUid: 'fixture-dm',
    senderName: 'Khách thử',
    content: text,
    contentType: 'text',
    timestamp: Date.now(),
    isSelf: false,
  };
  const stored = await withTenant(org, () => handleIncomingMessage(event));
  assert.equal(
    stored?.conversationId,
    conv,
    'Real listener must persist the customer message and its work together',
  );
  await withTenant(org, () => handleIncomingMessage(event));
  assert.equal(await processNext(org, account), true);
  const drafts = await request('GET', '/threads/' + conv + '/drafts');
  assert.equal(
    drafts.drafts[0]?.text,
    answer,
    'Expected generated draft. Decisions ' + JSON.stringify(await request('GET', '/runs')),
  );
  await page.goto(address + '/chat/' + conv);
  await page.getByRole('textbox', { name: 'Nội dung nháp cần duyệt' }).waitFor();
  await page.getByRole('button', { name: 'Tiếp quản', exact: true }).click();
  await page.getByRole('button', { name: 'Giao lại', exact: true }).waitFor();
  assert.equal((await request('GET', '/threads/' + conv + '/control')).override, 'human');
  await db.pool.query(
    `
    INSERT INTO chatbot_runs(id,org_id,kind,principal_id,assistant_id,bot_id,account_id,thread_id,mode,permission,trigger_ids,decision,reason,created_at)
    SELECT gen_random_uuid(),org_id,kind,principal_id,assistant_id,bot_id,account_id,thread_id,mode,permission,'[]','silent','outside_shift',
      created_at - (n || ' minutes')::interval
    FROM chatbot_runs CROSS JOIN generate_series(1,16) n WHERE thread_id=$1 AND decision='reply'
  `,
    [conv],
  );
  await page.getByRole('link', { name: 'Xem lượt AI', exact: true }).click();
  await page.getByRole('heading', { name: 'Khách thử', exact: true }).waitFor();
  const turn = page.locator('.history-turn').filter({ hasText: answer });
  await turn.locator('.history-input .history-bubble').waitFor();
  await turn.getByRole('button', { name: 'Chi tiết lượt AI', exact: true }).click();
  await turn.getByText('gpt-4.1-mini', { exact: false }).first().waitFor();
  for (const width of [1440, 768, 375]) {
    await page.setViewportSize({ width, height: 800 });
    if (width === 375) {
      await page.getByRole('button', { name: 'Hội thoại', exact: true }).click();
      await page.locator('.history-thread').first().click();
      await page.getByRole('button', { name: 'Hội thoại', exact: true }).waitFor();
    }
    assert.ok(
      await page
        .locator('.history-transcript')
        .evaluate((el) => el.clientHeight > 100 && el.scrollWidth <= el.clientWidth + 1),
    );
    const pane = page.locator('.history-transcript');
    await pane.evaluate((el) => {
      el.scrollTop = 0;
    });
    await pane.hover({ position: { x: 7, y: 14 } });
    await page.mouse.wheel(0, 600);
    await page.waitForFunction(() => {
      const el = document.querySelector('.history-transcript');
      return el && el.scrollTop > 0;
    });
    if (process.env.CHATBOT_SCREENSHOTS) {
      await turn.locator('.history-answer').scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.CHATBOT_SCREENSHOTS, 'history-' + width + '.png') });
    }
  }
  await page.setViewportSize({ width: 1440, height: 950 });
  await page.getByRole('button', { name: 'Xem lượt cũ hơn' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.history-turn').length === 17);
  await page.getByText(answer, { exact: true }).first().waitFor();
  const detailButton = turn.getByRole('button', { name: 'Chi tiết lượt AI', exact: true });
  if ((await detailButton.getAttribute('aria-expanded')) !== 'true') await detailButton.click();
  assert.equal((await db.pool.query('SELECT count(*)::int n FROM chatbot_deliveries')).rows[0].n, 0);
  assert.equal(generations, 1);
  assert.equal(sends, 0);
  await page
    .getByRole('link', { name: /Xem trích đoạn/ })
    .first()
    .click();
  await page.getByRole('button', { name: 'Thêm phiên bản' }).click();
  await page.getByLabel('Nội dung', { exact: true }).fill(updated);
  await page.getByRole('button', { name: 'Lưu và xem trước' }).click();
  await page.getByRole('button', { name: 'Xuất bản phiên bản này' }).click();
  await page.getByText('Đã xuất bản.', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Trở lại lượt AI' }).click();
  await page.getByRole('button', { name: 'So sánh bản gốc và hiện tại' }).click();
  const historical = page
    .locator('section.cb-card')
    .filter({ has: page.getByRole('heading', { name: 'Mô phỏng · phiên bản gốc', exact: true }) })
    .last();
  const current = page
    .locator('section.cb-card')
    .filter({ has: page.getByRole('heading', { name: 'Mô phỏng · phiên bản hiện tại', exact: true }) })
    .last();
  await historical.getByText(answer, { exact: true }).first().waitFor();
  await current.getByText(updated, { exact: true }).first().waitFor();
  await page.getByLabel('Ý bắt buộc').fill('4 triệu');
  await page.getByRole('button', { name: 'Lưu ca hồi quy' }).click();
  await page.getByText('Đã lưu ca hồi quy.').waitFor();
  await page.getByRole('button', { name: 'Chạy ca hồi quy' }).click();
  await page.getByText('Kết quả · Đạt', { exact: true }).waitFor();
  await page.getByLabel('Ý cần tránh').fill('4 triệu');
  await page.getByRole('button', { name: 'Lưu ca hồi quy' }).click();
  await page.getByText('Ý cần tránh: 4 triệu', { exact: true }).waitFor();
  const failedCase = page.locator('section.cb-card').filter({ hasText: 'Ý cần tránh: 4 triệu' }).last();
  await failedCase.getByRole('button', { name: 'Chạy ca hồi quy' }).click();
  await page.getByText('Kết quả · Trượt', { exact: true }).waitFor();
  assert.equal((await db.pool.query('SELECT count(*)::int n FROM chatbot_cases')).rows[0].n, 2);
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM chatbot_steps WHERE kind='regression'")).rows[0].n, 2);
  assert.equal((await db.pool.query('SELECT count(*)::int n FROM chatbot_deliveries')).rows[0].n, 0);
  await page.getByRole('link', { name: 'Soạn đính chính trong Inbox' }).click();
  await page.locator('[contenteditable=true]').filter({ hasText: updated }).waitFor();
  assert.equal(new URL(page.url()).search, '');
  assert.equal(generations, 5);
  assert.equal(sends, 0);
  console.log(
    'Published skill/assistant + HSK3 V1 → bot wizard → DM → draft → takeover → history → publish V2 → replay pair → regression pass and failure. Provider calls: 5. Zalo sends: 0.',
  );
}
try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const close of clean.reverse())
    try {
      await close();
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
}
