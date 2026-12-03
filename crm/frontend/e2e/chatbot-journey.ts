import { signFixtureAccess } from '../../backend/tests/auth-session-fixture.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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
const goodbye = 'Hẹn gặp lại!';
const thanks = 'Cảm ơn, mình đã nhận đủ.';
const complaint = 'Cảm ơn nhưng mình chưa nhận được tài liệu, kiểm tra giúp mình?';
const followup = 'Mình hỏi thêm về khóa học nhé?';
const ideas = ['Chọn cấp độ.', 'Xem lịch học.', 'Làm bài mẫu.', 'Đăng ký lớp.'];
const question = 'Cho tôi bốn ý về HSK3. Khách đang trích dẫn [SKIP].';
const pdfRequest = 'File PDF';
const pdfScope = 'HSK3';
const pdfClarification = 'Anh muốn xin PDF của khóa nào ạ?';
const pdfFollowup = 'Trong PDF có phần giới thiệu khóa HSK3.';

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
    const { evidence, triggers, reactionTargets, mediaContext } = JSON.parse(last.content);
    const text = evidence.find((hit: { text: string }) => hit.text.includes('HSK3'))?.text || 'Thiếu căn cứ';
    const trigger = triggers?.at(-1)?.content;
    if (trigger === question) {
      const system = req.body.messages[0].content;
      assert.ok(system.includes('Khi khách kết lời, có thể [SKIP].'));
      assert.ok(!system.includes('{{reply.silent}}'));
    }
    const reaction = reactionTargets?.length ? { kind: 'heart', target: reactionTargets[0] } : null;
    const scripted: Record<
      string,
      { decision: string; reason: string; messages: string[]; reaction: typeof reaction }
    > = {
      [question]: { decision: 'reply', reason: 'answer', messages: ideas, reaction },
      [goodbye]: { decision: 'silent', reason: 'closing_ack', messages: [], reaction: null },
      [thanks]: { decision: 'reply', reason: 'closing_ack', messages: [], reaction },
      [complaint]: {
        decision: 'reply',
        reason: 'answer',
        messages: ['Mình sẽ kiểm tra tài liệu bạn chưa nhận.'],
        reaction: null,
      },
      [followup]: {
        decision: 'reply',
        reason: 'answer',
        messages: ['Bạn muốn hỏi thêm về nội dung nào?'],
        reaction: null,
      },
    };
    const content = trigger === pdfRequest ? {
      decision: 'reply', reason: 'clarify_course',
      mediaIntent: { kind: 'open', sourceRef: 'm1', purpose: 'file', mediaKind: 'file',
        missing: ['subjects'], questionRef: 'ask' },
      actions: [{ ref: 'ask', type: 'text', text: pdfClarification }],
    } : trigger === pdfScope && mediaContext?.pending?.ref === 'pending' ? {
      decision: 'reply', reason: 'requested_file',
      mediaIntent: { kind: 'continue', sourceRef: 'm1', contextRef: 'pending' },
      actions: [
        { ref: 'pdf', type: 'file', items: [{ id: mediaContext?.candidates[0]?.id ?? 'missing' }] },
        { ref: 'detail', type: 'text', text: pdfFollowup, relatedMedia: ['pdf'], afterDelivery: true },
      ],
    } : triggers
      ? (scripted[trigger] ?? { decision: 'reply', reason: 'answer', messages: [text], reaction: null })
      : { decision: 'reply', text };
    return {
      id: 'fixture-completion',
      model: 'gpt-4.1-mini',
      choices: [
        {
          finish_reason: 'stop',
          message: { role: 'assistant', content: JSON.stringify(content) },
        },
      ],
      usage: { total_tokens: 11 },
    };
  });
  const origin = await provider.listen({ host: '127.0.0.1', port: 0 });
  clean.push(() => provider.close());
  const uploadDir = await mkdtemp(join(tmpdir(), 'chatbot-browser-media-'));
  clean.push(() => rm(uploadDir, { recursive: true, force: true }));
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DOTENV_CONFIG_PATH: '/dev/null',
    DATABASE_URL: db.url,
    REDIS_URL: redis,
    CHATBOT_ENABLED: 'true',
    CHATBOT_LIVE_SEND_ENABLED: 'false',
    STORAGE_DRIVER: 'local',
    UPLOAD_DIR: uploadDir,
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
  await page.getByLabel('Chỉ dẫn', { exact: true }).fill('Trích dẫn thông tin học phí đã duyệt.\nKhi khách kết lời, có thể [IM_LANG].');
  await page.getByText('Mẫu chỉ dẫn tham khảo', { exact: true }).click();
  await page.getByLabel('Chọn mẫu').selectOption('missing-information');
  await page.getByRole('button', { name: 'Thêm mẫu vào cuối chỉ dẫn' }).click();
  assert.match(await page.getByLabel('Chỉ dẫn', { exact: true }).inputValue(), /Trích dẫn thông tin học phí[\s\S]*Thiếu dữ kiện và chuyển nhân viên/);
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
  assert.ok(publishedAgent.prompt.includes('{{reply.silent}}'));
  assert.ok(publishedAgent.prompt.includes('## Thiếu dữ kiện và chuyển nhân viên'));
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
  await page.locator('[name=alias-silent]').fill('[SKIP]');
  await page.locator('[name=reactionsEnabled]').check();
  await page.locator('[name=splitMode]').selectOption('contextual');
  assert.equal(await page.locator('[name=maxMessages]').inputValue(), '3');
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
  // Every outbound call in this local journey goes through the recording transport.
  const { dispatchNext } = await import('../../backend/src/modules/chatbot/delivery.js');
  const observed: string[] = [];
  let expectedMsgId = '';
  let reactionConfirmed = false;
  const transport = {
    session: () => adapter,
    allowed: async () => true,
    sent: () => {},
    send: async (_session: object, text: string, external: string) => {
      assert.equal(external, 'fixture-dm');
      observed.push(text);
      return String(400000 + observed.length);
    },
    react: async (_session: object, target: { msgId: string; kind: string }, external: string) => {
      assert.equal(external, 'fixture-dm');
      assert.equal(target.msgId, expectedMsgId);
      assert.equal(target.kind, 'heart');
      observed.push('❤️');
      return reactionConfirmed;
    },
  };
  process.env.CHATBOT_LIVE_SEND_ENABLED = 'true';
  const controlPath = '/threads/' + conv + '/control';
  await request('PATCH', controlPath, {
    mode: null,
    expectedEpoch: (await request('GET', controlPath)).epoch,
  });
  for (const limit of [3, 4, 1]) {
    const parts =
      limit === 1
        ? [ideas.join('\n')]
        : limit === 3
          ? [ideas[0], ideas[1], ideas.slice(2).join('\n')]
          : ideas;
    await page.goto(address + '/assistants/bots/' + configured.id);
    await page.getByRole('button', { name: 'Sửa bot', exact: true }).click();
    assert.equal(await page.locator('[name=alias-silent]').inputValue(), '[SKIP]');
    await page.locator('[name=splitMode]').selectOption(limit === 1 ? 'single' : 'contextual');
    if (limit > 1) await page.locator('[name=maxMessages]').fill(String(limit));
    await page.getByRole('button', { name: 'Lưu cấu hình' }).click();
    await page.getByText('Đã lưu cấu hình bot.').waitFor();
    await page.getByRole('button', { name: 'Thử bot', exact: true }).click();
    await page.getByLabel('Tin khách', { exact: true }).fill(question);
    await page.getByRole('button', { name: 'Chạy mô phỏng' }).click();
    const projected = page.locator('#bot-simulation [data-test=plan-preview]');
    await projected.waitFor();
    assert.deepEqual(
      (await projected.locator('.history-bubble').allTextContents()).map((text) => text.trim()),
      parts,
    );
    assert.ok((await projected.innerText()).includes(question));

    expectedMsgId = String(35672000 + limit);
    const incoming = await withTenant(org, () =>
      handleIncomingMessage({ ...event, msgId: expectedMsgId, content: question, timestamp: Date.now() }),
    );
    assert.equal(incoming?.conversationId, conv);
    assert.equal(await processNext(org, account), true);
    const draft = (await request('GET', '/threads/' + conv + '/drafts')).drafts.find(
      (d: { status: string }) => d.status === 'draft',
    );
    assert.deepEqual(draft.replyPlan.messages, parts);
    assert.equal(draft.replyPlan.reaction.targetMessageId, incoming!.message.id);
    await page.goto(address + '/chat/' + conv);
    const editor = page.locator('.tb-draft').filter({ has: page.locator('[data-test=approve]') });
    await editor.locator('[data-test=approve]').waitFor();
    assert.deepEqual(await editor.locator('textarea').evaluateAll((els) => els.map((el) => el.value)), parts);
    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/drafts/' + draft.id + '/approve') && r.ok()),
      editor.locator('[data-test=approve]').click(),
    ]);
    const start = observed.length;
    for (const [index, part] of parts.entries()) {
      const completed = await dispatchNext(org, account, transport);
      assert.ok(
        completed,
        'Could not dispatch message ' +
          (index + 1) +
          ': ' +
          JSON.stringify((await request('GET', '/runs/' + draft.runId)).deliveries),
      );
      assert.equal(observed.at(-1), part);
    }
    assert.equal(
      await dispatchNext(org, account, transport),
      false,
      'An ambiguous reaction must wait for reconciliation',
    );
    assert.deepEqual(observed.slice(start), [...parts, '❤️']);
    await page.reload();
    const reconcile = page.locator('.tb-reconcile');
    await reconcile.getByLabel('Bằng chứng đối soát').fill('Đã kiểm tra tim trên tin khách trong bài thử.');
    assert.equal(await reconcile.getByLabel('Tin gửi khớp trong CRM').count(), 0);
    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/reconcile') && r.ok()),
      reconcile.getByRole('button', { name: 'Lưu kết quả đối soát' }).click(),
    ]);
    await page.goto(address + '/assistants/history?runId=' + draft.runId);
    const receipts = page.locator('.history-turn.is-expanded .history-answer [data-test=delivery]');
    await receipts.last().waitFor();
    assert.equal(await receipts.count(), parts.length + 1);
    assert.deepEqual(
      (await receipts.locator('.history-bubble').allTextContents()).map((text) => text.trim()),
      parts,
    );
    assert.match(await receipts.last().innerText(), /❤️[\s\S]*Zalo đã nhận/);
    assert.equal(await dispatchNext(org, account, transport), false);
  }
  // A close, including a reaction-only close, must leave the next question eligible.
  reactionConfirmed = true;
  const scenarios = [
    { content: goodbye, decision: 'silent', ops: [] },
    { content: complaint, decision: 'reply', ops: ['Mình sẽ kiểm tra tài liệu bạn chưa nhận.'] },
    { content: thanks, decision: 'reply', ops: ['❤️'] },
    { content: followup, decision: 'reply', ops: ['Bạn muốn hỏi thêm về nội dung nào?'] },
  ];
  const runIds = new Map<string, string>();
  for (const [index, scenario] of scenarios.entries()) {
    expectedMsgId = String(35673000 + index);
    const input = await withTenant(org, () =>
      handleIncomingMessage({
        ...event,
        msgId: expectedMsgId,
        content: scenario.content,
        timestamp: Date.now(),
      }),
    );
    assert.equal(input?.conversationId, conv);
    assert.equal(await processNext(org, account), true);
    const { rows } = await db.pool.query(
      'SELECT id,decision FROM chatbot_runs WHERE org_id=$1 AND thread_id=$2 AND trigger_ids ? $3',
      [org, conv, input!.message.id],
    );
    assert.equal(rows[0]?.decision, scenario.decision);
    runIds.set(scenario.content, rows[0].id);
    const active = (await request('GET', '/threads/' + conv + '/drafts')).drafts.filter(
      (d: { status: string }) => d.status === 'draft',
    );
    if (!scenario.ops.length) {
      assert.equal(active.length, 0);
      assert.equal(await dispatchNext(org, account, transport), false);
      continue;
    }
    assert.equal(active.length, 1);
    assert.equal(active[0].runId, rows[0].id);
    await page.goto(address + '/chat/' + conv);
    const editor = page.locator('.tb-draft');
    if (scenario.content === thanks) {
      assert.equal(await editor.locator('textarea').count(), 0);
      await editor.getByText('Chỉ thả cảm xúc', { exact: true }).last().waitFor();
    }
    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/drafts/' + active[0].id + '/approve') && r.ok()),
      editor.locator('[data-test=approve]').click(),
    ]);
    const start = observed.length;
    assert.equal(await dispatchNext(org, account, transport), true);
    assert.deepEqual(observed.slice(start), scenario.ops);
  }
  const lastRun = await db.pool.query(
    "SELECT id FROM chatbot_runs WHERE org_id=$1 AND thread_id=$2 AND kind='customer' ORDER BY created_at DESC LIMIT 1",
    [org, conv],
  );
  await page.goto(address + '/assistants/history?runId=' + lastRun.rows[0].id);
  await page
    .locator('.history-turn.is-expanded .history-answer [data-test=delivery]')
    .getByText(scenarios.at(-1)!.ops[0], { exact: true })
    .waitFor();
  const deliveryCount = async () =>
    (await db.pool.query('SELECT count(*)::int AS count FROM chatbot_deliveries')).rows[0].count;
  const beforeReplay = await deliveryCount();
  for (const scenario of [
    { content: goodbye, count: '0', reaction: 'none' },
    { content: thanks, count: '0', reaction: 'heart', target: '1' },
    { content: complaint, count: '1', reaction: 'none' },
  ]) {
    await page.goto(address + '/assistants/history?runId=' + runIds.get(scenario.content));
    const detail = page.locator('.history-turn.is-expanded .history-detail');
    await detail.getByText('Ca hồi quy', { exact: true }).click();
    await detail.locator('[name=expectedMessageCount]').fill(scenario.count);
    await detail.locator('[name=expectedReaction]').selectOption(scenario.reaction);
    if (scenario.target) await detail.locator('[name=expectedReactionTarget]').fill(scenario.target);
    await detail.getByRole('button', { name: 'Lưu ca hồi quy' }).click();
    await detail.getByText('Đã lưu ca hồi quy.').waitFor();
    const [evaluationResponse] = await Promise.all([
      page.waitForResponse((response) => /\/cases\/[^/]+\/run$/.test(response.url())),
      detail.getByRole('button', { name: 'Chạy ca hồi quy' }).click(),
    ]);
    const evaluation = await evaluationResponse.json();
    assert.equal(evaluationResponse.status(), 200, JSON.stringify({ input: scenario.content, evaluation }));
    assert.equal(evaluation.status, 'pass', JSON.stringify({ input: scenario.content, evaluation }));
    await detail.getByText('Kết quả · Đạt', { exact: true }).waitFor();
    await detail.getByText('Số tin nhắn · Đạt', { exact: true }).waitFor();
    await detail.getByText('Cảm xúc · Đạt', { exact: true }).waitFor();
    if (scenario.target)
      await detail.getByText('Thứ tự tin khách nhận cảm xúc · Đạt', { exact: true }).waitFor();
  }
  assert.equal(await deliveryCount(), beforeReplay);
  const currentAgent = await request('GET', '/assistants/' + agent.id);
  await page.goto(address + '/assistants/profiles/' + agent.id);
  const promptField = page.getByLabel('Chỉ dẫn', { exact: true });
  await promptField.fill((await promptField.inputValue()) + '\nThử lại lời kết trên bản nháp.');
  await page.getByRole('button', { name: 'Lưu nháp', exact: true }).click();
  await page.getByText('Đã lưu bản nháp.', { exact: true }).waitFor();
  const savedAgent = await request('GET', '/assistants/' + agent.id);
  assert.equal(savedAgent.publishedRevisionId, currentAgent.publishedRevisionId);
  await page.goto(address + '/assistants/history?runId=' + runIds.get(thanks));
  const tried = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().endsWith('/draft-replay-operations'),
  );
  await page.getByRole('button', { name: 'Thử bản nháp đã lưu' }).click();
  const enqueued = await tried;
  assert.equal(enqueued.status(), 202, await enqueued.text());
  const { processReplayOperation } = await import('../../backend/src/modules/chatbot/engine/replay-operations.js');
  assert.equal(await processReplayOperation(org), true);
  const preview = page.locator('[data-test=saved-draft-preview]');
  await preview.getByRole('heading', { name: 'Thử bản nháp v' + savedAgent.revision }).waitFor();
  await preview.getByText('Chỉ thả cảm xúc', { exact: true }).waitFor();
  assert.equal(await deliveryCount(), beforeReplay);

  const asset = randomUUID(), blob = randomUUID();
  const bytes = Buffer.from('%PDF-1.4\nE2E media fixture\n');
  const key = 'media/' + org + '/shared/2026/12/' + blob + '.pdf';
  await mkdir(dirname(join(uploadDir, key)), { recursive: true });
  await writeFile(join(uploadDir, key), bytes);
  await db.pool.query(`INSERT INTO media_assets(id,org_id,kind,name,visibility,source,updated_at)
    VALUES($1,$2,'file','gioi-thieu-hsk3.pdf','public','upload',now())`, [asset, org]);
  await db.pool.query(`INSERT INTO media_blobs(id,org_id,asset_id,content_hash,minio_key,public_url,mime_type,size_bytes)
    VALUES($1,$2,$3,$4,$5,'https://invalid.test/e2e','application/pdf',$6)`,
    [blob, org, asset, createHash('sha256').update(bytes).digest('hex'), key, bytes.length]);
  const mediaPath = '/assistants/' + agent.id + '/media-publications';
  const pdfPublication = await request('POST', mediaPath, {
    name: 'PDF giới thiệu HSK3', subject: 'HSK3', description: 'Giới thiệu khóa HSK3',
    situation: 'Khi khách xin file giới thiệu', purpose: 'file', audience: 'direct', accountId: account,
    verified: true, items: [{ assetId: asset }],
  });
  const { bot: currentBot } = await request('GET', '/bots/' + configured.id);
  await request('PATCH', '/bots/' + configured.id, {
    expectedRevision: currentBot.revision, config: { actionPlanning: 'ordered' },
  });
  await withTenant(org, () => handleIncomingMessage({ ...event, msgId: '35679999', content: pdfRequest, timestamp: Date.now() }));
  assert.equal(await processNext(org, account), true);
  const opened = (await request('GET', '/threads/' + conv + '/drafts')).drafts.find(
    (value: { status: string }) => value.status === 'draft',
  );
  assert.deepEqual(opened?.replyPlan.messages, [pdfClarification]);
  await request('POST', '/drafts/' + opened.id + '/approve', {
    expectedEpoch: opened.epoch, expectedRevision: opened.revision, replyPlan: { version: 3, actions: [{ ref: 'ask' }] },
  });
  assert.equal(await dispatchNext(org, account, transport), true);
  assert.equal(observed.at(-1), pdfClarification);
  await delay(20);
  await withTenant(org, () => handleIncomingMessage({ ...event, msgId: '35680000', content: pdfScope, timestamp: Date.now() }));
  assert.equal(await processNext(org, account), true);
  const orderedDraft = (await request('GET', '/threads/' + conv + '/drafts')).drafts.find(
    (value: { status: string }) => value.status === 'draft',
  );
  const recentRuns = async () => (await db.pool.query(`SELECT r.decision,r.reason,s.name,s.detail FROM chatbot_runs r
    JOIN chatbot_steps s ON s.run_id=r.id WHERE r.kind='customer' AND s.name IN ('media_catalog','media_intent','reply_contract')
    ORDER BY s.id DESC LIMIT 6`)).rows;
  assert.deepEqual(orderedDraft?.replyPlan?.actions?.map((action: { type: string }) => action.type), ['file', 'text'],
    orderedDraft?.replyPlan ? JSON.stringify(orderedDraft.replyPlan) : JSON.stringify(await recentRuns()));
  await page.goto(address + '/chat/' + conv);
  const orderedEditor = page.locator('.tb-draft').filter({ has: page.locator('[data-test=approve]') });
  const visiblePlan = orderedEditor.getByRole('list', { name: 'Thứ tự gửi' });
  await visiblePlan.waitFor();
  assert.match(await visiblePlan.locator('[data-step-ref=pdf]').innerText(), /gioi-thieu-hsk3\.pdf/);
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/drafts/' + orderedDraft.id + '/approve') && r.ok()),
    orderedEditor.locator('[data-test=approve]').click(),
  ]);
  const orderedTransport = {
    ...transport,
    sendMedia: async (_session: object, paths: string[], external: string) => {
      assert.equal(external, 'fixture-dm');
      assert.equal(paths.length, 1);
      assert.equal(paths[0].split('/').at(-1), 'gioi-thieu-hsk3.pdf');
      observed.push('pdf');
      return { attachment: [{ msgId: '499999' }] };
    },
  };
  const orderedStart = observed.length;
  assert.equal(await dispatchNext(org, account, orderedTransport), true);
  assert.equal(await dispatchNext(org, account, orderedTransport), true);
  assert.deepEqual(observed.slice(orderedStart), ['pdf', pdfFollowup]);
  const orderedRun = await request('GET', '/runs/' + orderedDraft.runId);
  assert.deepEqual(orderedRun.deliveries.map((part: { actionType: string }) => part.actionType), ['file', 'text']);
  await page.goto(address + '/assistants/history?runId=' + orderedDraft.runId);
  await page.locator('.history-turn.is-expanded .history-answer [data-test=delivery]').last().waitFor();
  await request('POST', mediaPath + '/' + pdfPublication.id + '/revoke', { expectedRevision: pdfPublication.revision });
  const revokedRun = await request('GET', '/runs/' + orderedDraft.runId);
  assert.equal(revokedRun.replyPlan, null);
  assert.equal(revokedRun.deliveries[0].status, 'accepted');
  assert.doesNotMatch(JSON.stringify(revokedRun), /gioi-thieu-hsk3\.pdf/);
  const revokedTrace = await request('GET', '/runs/' + orderedDraft.runId + '/trace?includeContent=true');
  assert.doesNotMatch(JSON.stringify(revokedTrace), /gioi-thieu-hsk3\.pdf/);
  await context.close();
  assert.equal(sends, 0);
  console.log(
    `Passed the wizard, replay, regression, clarification, ordered PDF approval, revocation and reconciliation journeys. ${generations} local provider calls, ${observed.length} recorded delivery actions, ${sends} external sends.`,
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
