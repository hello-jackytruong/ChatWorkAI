import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { startCustomerProfilesFixture } from '../../backend/tests/customer-profiles-fixture.js';

const profilesPath = '/contacts/customer-profiles';
const fullName = 'Khách thử hồ sơ mobile';
const phone = '0900000231';
const dist = process.env.CRM_TEST_WEB_ROOT ?? fileURLToPath(new URL('../dist', import.meta.url));
const fixture = await startCustomerProfilesFixture(dist);
const { app, db, origin, ownerToken } = fixture;
let browser: Browser | undefined;
try {
  const headers = { authorization: 'Bearer ' + ownerToken };
  async function product(name: string) {
    const result = await app.inject({
      method: 'POST', url: '/api/v1/card-products', headers,
      payload: { name, active: true },
    });
    assert.equal(result.statusCode, 201, result.body);
    return result.json<{ id: string }>();
  }
  const first = await product('Thẻ Visa thử');
  const second = await product('Thẻ Mastercard thử');
  const issued = await fixture.issue(ownerToken,
    ['customer-card-profiles-read', 'customer-card-profiles-write'], ['crm:read', 'crm:write']);
  const client = await fixture.connect(issued.secret);
  async function call(name: string, args: object) {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return result.structuredContent;
  }

  browser = await chromium.launch();
  async function openPage(viewport: { width: number; height: number }) {
    const context = await browser!.newContext({ viewport });
    await context.addInitScript(token => localStorage.setItem('token', token), ownerToken);
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    return page;
  }
  async function createOnMobile(page: Page) {
    await page.goto(origin + '/contacts');
    await page.getByRole('link', { name: 'Hồ sơ khách hàng', exact: true }).click();
    await page.waitForURL('**' + profilesPath);
    await page.getByRole('button', { name: 'Tạo hồ sơ', exact: true }).click();
    await page.getByLabel('Họ và tên', { exact: true }).fill(fullName);
    await page.getByLabel('Số điện thoại', { exact: true }).fill(phone);
    const submitted = page.waitForResponse(response => response.url().endsWith('/api/v1/customer-profiles') &&
      response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Lưu hồ sơ', exact: true }).click();
    const response = await submitted;
    assert.equal(response.status(), 201, await response.text());
    const result = await response.json() as { id: string; contact: { id: string } };
    await page.getByRole('button', { name: 'Sửa hồ sơ', exact: true }).waitFor();
    const layout = await page.evaluate(() => ({ width: window.innerWidth, rendered: document.documentElement.scrollWidth }));
    assert.ok(layout.rendered <= layout.width, JSON.stringify(layout));
    return result;
  }

  const contactForDialog = await fixture.prisma.contact.create({ data: {
    orgId: fixture.orgId, fullName: 'Khách tạo hồ sơ từ chi tiết', phone: '0900000233',
  } });
  const compactMobile = await openPage({ width: 360, height: 740 });
  await compactMobile.goto(origin + '/contacts?focus=' + contactForDialog.id);
  const dialog = compactMobile.getByRole('dialog', { name: 'Chi tiết khách hàng', exact: true });
  const cardTab = dialog.getByRole('tab', { name: 'Mở thẻ', exact: true });
  await cardTab.waitFor();
  const tabLayout = await cardTab.evaluate(el => {
    const bar = el.closest('.v-tabs')!.getBoundingClientRect();
    const body = el.closest('.v-card')!.querySelector('.v-card-text')!.getBoundingClientRect();
    const tab = el.getBoundingClientRect();
    return { barHeight: bar.height, tabHeight: tab.height, tabBottom: tab.bottom, bodyTop: body.top };
  });
  assert.ok(tabLayout.barHeight >= tabLayout.tabHeight - 1 && tabLayout.bodyTop >= tabLayout.tabBottom - 1,
    'Tab Mở thẻ bị che hoặc bị cắt trên mobile: ' + JSON.stringify(tabLayout));
  await cardTab.click();
  await dialog.getByRole('button', { name: 'Tạo hồ sơ', exact: true }).click();
  await dialog.getByRole('combobox', { name: 'Dòng thẻ', exact: true }).selectOption(first.id);
  await dialog.getByRole('button', { name: 'Lưu hồ sơ', exact: true }).click();
  await dialog.getByRole('button', { name: 'Sửa hồ sơ', exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Đóng chi tiết khách hàng', exact: true }).click();
  const bottomNav = compactMobile.locator('.mobile-bottom-nav');
  const directEntry = bottomNav.getByRole('button', { name: 'Hồ sơ khách hàng', exact: true });
  assert.equal(await bottomNav.getByRole('button').last().getAttribute('aria-label'), 'Hồ sơ khách hàng');
  const entryBounds = await directEntry.boundingBox();
  assert.ok(entryBounds && entryBounds.width >= 44 && entryBounds.x + entryBounds.width <= 360);
  await directEntry.click();
  await compactMobile.waitForURL('**' + profilesPath);
  assert.equal(await directEntry.getAttribute('aria-current'), 'page');

  const mobile = await openPage({ width: 390, height: 844 });
  const profile = await createOnMobile(mobile);
  const note = await app.inject({
    method: 'POST', url: '/api/v1/contacts/' + profile.contact.id + '/notes', headers,
    payload: { body: 'Ghi chú CRM từ bài kiểm thử' },
  });
  assert.equal(note.statusCode, 201, note.body);
  const updated = await call('update_customer_profile', {
    profileId: profile.id, cardProductId: first.id, issuedOn: '2026-08-31', note: 'Nhắc trước 3 ngày',
  });
  assert.equal(updated.spendDueOn, '2026-09-28');
  assert.equal(updated.cancelDueOn, '2027-02-28');
  assert.equal(updated.cardStatus, 'ISSUED');

  const found = await call('list_customer_profiles', {
    q: phone, dateField: 'cancelDueOn', from: '2027-02-01', to: '2027-02-28',
  });
  assert.deepEqual(found.items.map((item: { id: string }) => item.id), [profile.id]);
  const other = await call('create_customer_profile', { fullName, phone, cardProductId: second.id });
  assert.equal(other.contact.id, profile.contact.id);
  assert.equal(other.cancelDueOn, null);

  const spent = await call('update_customer_profile', { profileId: profile.id, cardStatus: 'SPENT' });
  assert.equal(spent.cardStatus, 'SPENT');

  const desktop = await openPage({ width: 1440, height: 900 });
  await desktop.goto(origin + profilesPath);
  await desktop.getByLabel('Tìm hồ sơ', { exact: true }).fill(phone);
  await desktop.locator('select[name=cardStatus]').selectOption('SPENT');
  await desktop.getByRole('button', { name: 'Tìm kiếm', exact: true }).click();
  await desktop.getByRole('link', { name: fullName, exact: true }).click();
  await desktop.getByText('Đã chi tiêu', { exact: true }).first().waitFor();
  await desktop.getByText('Nhắc trước 3 ngày', { exact: true }).waitFor();
  await desktop.getByRole('link', { name: 'Mở chi tiết khách hàng', exact: true }).click();
  await desktop.getByRole('button', { name: 'Mở thẻ', exact: true }).waitFor();
  await desktop.getByText('Đã chi tiêu', { exact: true }).first().waitFor();
  await desktop.getByText('Thẻ Mastercard thử', { exact: true }).waitFor();
  await desktop.getByRole('button', { name: /Ghi chú(?:\s+\d+)?$/ }).click();
  await desktop.getByText('Ghi chú CRM từ bài kiểm thử', { exact: true }).waitFor();

  for (let n = 1; n <= 12; n++) await product('Thẻ cuộn ' + String(n).padStart(2, '0'));
  const wheel = await openPage({ width: 1280, height: 560 });
  await wheel.goto(origin + profilesPath);
  await wheel.getByRole('button', { name: 'Cấu hình dòng thẻ', exact: true }).click();
  await wheel.getByText('Thẻ cuộn 12', { exact: true }).waitFor();
  const beforeWheel = await wheel.getByText('Thẻ cuộn 12', { exact: true }).boundingBox();
  assert.ok(beforeWheel && beforeWheel.y > 560, 'fixture must extend beyond the viewport');
  await wheel.mouse.move(400, 300);
  await wheel.mouse.wheel(0, 850);
  await wheel.waitForFunction(() => {
    const main = document.querySelector('.smax-main');
    return !!main && main.scrollTop > 0;
  }, undefined, { timeout: 3000 }).catch(async cause => {
    const layout = await wheel.evaluate(() => Array.from(document.querySelectorAll('.smax-app,.v-application__wrap,.smax-main,.dossiers-page')).map(el => {
      const bounds = el.getBoundingClientRect();
      return { cls: el.className, scrollTop: el.scrollTop, height: el.clientHeight, content: el.scrollHeight,
        top: bounds.top, bottom: bounds.bottom, overflowY: getComputedStyle(el).overflowY };
    }));
    throw new Error('Hồ sơ không cuộn bằng chuột: ' + JSON.stringify(layout), { cause });
  });
  const afterWheel = await wheel.getByText('Thẻ cuộn 12', { exact: true }).boundingBox();
  assert.ok(afterWheel && afterWheel.y < beforeWheel.y, 'wheel must move the product list');

  const audit = await db.pool.query('SELECT action FROM activity_logs WHERE entity_id = $1', [profile.contact.id]);
  const actions = audit.rows.map((entry: { action: string }) => entry.action);
  assert.equal(actions.filter(action => action === 'customer_card_profile_created').length, 2);
  assert.equal(actions.filter(action => action === 'customer_card_profile_updated').length, 2);
  const history = await app.inject({
    url: '/api/v1/customers/' + profile.contact.id + '/activity-log?categories=customer_info', headers,
  });
  assert.equal(history.statusCode, 200, history.body);
  assert.equal(history.json().items.filter((item: { action: string }) => item.action.startsWith('customer_card_profile_')).length, 4);
  assert.ok(!history.body.includes('Nhắc trước 3 ngày'));
  console.log('Customer profiles journey passed across a 390px mobile viewport, desktop, REST, MCP and PostgreSQL audit.');
} finally {
  try { await browser?.close(); } finally { await fixture.close(); }
}
