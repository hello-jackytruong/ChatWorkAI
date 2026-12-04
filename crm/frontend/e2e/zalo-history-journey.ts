import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { startCustomerProfilesFixture } from '../../backend/tests/customer-profiles-fixture.js';

const fixture = await startCustomerProfilesFixture(fileURLToPath(new URL('../dist', import.meta.url)));
const { origin, ownerToken } = fixture;
let browser: Browser | undefined;
try {
  browser = await chromium.launch();
  const context = await browser.newContext();
  await context.addInitScript(token => localStorage.setItem('token', token), ownerToken);
  const accountId = 'history-browser-fixture';
  const operationId = '67121e68-c7bc-49ba-84fb-a3b46b27b507';
  const account = {
    id: accountId, zaloUid: '1234567', displayName: 'Nick kiểm thử', avatarUrl: null, phone: null,
    status: 'connected', liveStatus: 'connected', hasProxy: false, lastConnectedAt: null, disconnectedAt: null,
    avatar: null, owner: null, ownerDepartment: null, ownerDeptRole: null, crew: [], crewCount: 0,
    canManage: true, isOwnedByMe: true, privacyMode: 'sub', msgToday: 0, uptime7d: 100, quota: 100,
    createdAt: '2026-01-01T00:00:00.000Z', metricsToday: null, healthAlert: false, lastActivityAt: null,
  };
  type Operation = { accountId: string; operationId: string; target: 'history'; status: 'pending' | 'partial';
    code?: string; result?: Record<string, number> };
  let current: Operation | null = null;
  let posts = 0;
  let legacyPosts = 0;
  let resumeId: string | undefined;
  let phoneEnabled = false;
  let phoneStarted = false;
  let phoneDone = false;
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    if (!path.startsWith('/api/v1/zalo-accounts')) return route.continue();
    if (path === '/api/v1/zalo-accounts/enriched') return route.fulfill({ json: [account] });
    if (path.endsWith('/stats')) return route.fulfill({ json: {
      totalNick: 1, active: 1, idle: 0, error: 0, msgToday: 0, msgSentByBot: 0, phoneSearchTotal: 0,
      friendReqSent: 0, quota: 100, uptimeTeam: 100, needReloginIds: [],
    } });
    if (path.endsWith('/uptime')) return route.fulfill({ json: { buckets: [], uptimePct: 100 } });
    if (path.endsWith('/phone-history-probe')) {
      if (!phoneEnabled) return route.fulfill({ json: { enabled: false } });
      if (route.request().method() === 'POST') {
        assert.equal(route.request().postDataJSON().syncAll, true);
        phoneStarted = true;
        return route.fulfill({ status: 202, json: {
          operation: { operationId, status: 'pending', phase: 'awaiting_confirmation' },
        } });
      }
      return route.fulfill({ json: { enabled: true, operation: !phoneStarted ? null
        : phoneDone ? { operationId, status: 'partial', sources: {
          phone: { status: 'partial', code: 'ZALO_PHONE_SCHEMA_UNVERIFIED', result: { archiveEntries: 5, sqliteFiles: 2 } },
          history: { status: 'partial', code: 'ZALO_SYNC_INCOMPLETE', result: { messagesBackfilled: 3, groupsSynced: 2 } },
        } } : { operationId, status: 'pending', phase: 'awaiting_confirmation' } } });
    }
    if (path.endsWith('/sync-history')) {
      legacyPosts++;
      return route.fulfill({ status: 504, json: {} });
    }
    if (path.endsWith('/cancel')) {
      if (current) current = { ...current, status: 'partial', code: 'ZALO_SYNC_CANCELLED', result: { messagesBackfilled: 7 } };
      return route.fulfill({ json: { operation: current } });
    }
    if (path.includes('/sync-operations')) {
      if (route.request().method() === 'GET') return route.fulfill({ json: { operation: current } });
      const payload = route.request().postDataJSON();
      assert.equal(payload.target, 'history');
      assert.equal(payload.confirm, true);
      assert.ok(payload.idempotencyKey);
      resumeId = payload.resumeOperationId;
      posts++;
      current = { accountId, operationId, target: 'history', status: 'pending' };
      return route.fulfill({ status: 202, json: { requestStatus: 'accepted', operation: current } });
    }
    return route.fulfill({ json: {} });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  await page.goto(origin + '/settings/channels/zalo?account=' + accountId);
  const start = page.getByRole('button', { name: 'Đồng bộ lịch sử Zalo', exact: true });
  const cancel = page.getByRole('button', { name: 'Dừng đồng bộ', exact: true });
  await page.getByText('Cần quyền chủ nick', { exact: true }).waitFor();
  await start.click();
  await cancel.waitFor();
  assert.equal(await start.isDisabled(), true);
  await page.reload();
  await cancel.waitFor();
  await cancel.click();
  await page.getByText('Đã dừng', { exact: true }).waitFor();
  await page.getByText('7 tin mới', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Tiếp tục lịch sử từ Zalo', exact: true }).click();
  await cancel.waitFor();
  assert.equal(resumeId, operationId);
  assert.equal(posts, 2);
  assert.equal(legacyPosts, 0);
  phoneEnabled = true;
  current = null;
  await page.reload();
  const syncAll = page.getByRole('button', { name: 'Đồng bộ tất cả', exact: true });
  await syncAll.click();
  await page.getByText('Mở Zalo trên điện thoại để xác nhận.', { exact: true }).waitFor();
  assert.equal(await syncAll.isDisabled(), true);
  await page.getByText('Chờ điện thoại', { exact: true }).waitFor();
  phoneDone = true;
  await page.getByText('Đã giải mã gói', { exact: true }).waitFor();
  await page.getByText('3 tin mới', { exact: true }).waitFor();
  await page.getByText('Một phần', { exact: true }).waitFor();
  console.log('Zalo history browser journey passed for 202, reload, stop, resume and both source results.');
} finally {
  await browser?.close();
  await fixture.close();
}
