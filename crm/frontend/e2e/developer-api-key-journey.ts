import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createChatbotDb } from '../../backend/tests/chatbot-db-fixture.js';
import { signFixtureAccess } from '../../backend/tests/auth-session-fixture.js';

const backend = createRequire(new URL('../../backend/package.json', import.meta.url));
const fastify = backend('fastify');
const dist = fileURLToPath(new URL('../dist', import.meta.url));
const db = await createChatbotDb();

try {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DOTENV_CONFIG_PATH: '/dev/null',
    // This journey also verifies the migration-only legacy adapter.
    MCP_LEGACY_STDIO_ENABLED: 'true',
    DATABASE_URL: db.url,
    JWT_SECRET: randomUUID(),
  });
  const { prisma } = await import('../../backend/src/shared/database/prisma-client.js');
  try {
    const org = randomUUID();
    const owner = randomUUID();
    const viewer = randomUUID();
    const group = randomUUID();
    const admin = randomUUID();
    const approvedContact = randomUUID();
    const otherContact = randomUUID();
    const oldKey = 'zcrm_' + 'a'.repeat(48);
    await db.pool.query("INSERT INTO organizations(id,name,updated_at) VALUES($1,'API fixture',now())", [org]);
    await db.pool.query(
      "INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES($1,$2,'API viewer',$3,now())",
      [group, org, JSON.stringify({ public_api: { access: true }, webhook: { access: true } })],
    );
    await db.pool.query(
      "INSERT INTO users(id,org_id,email,password_hash,full_name,role,password_changed_at,updated_at,permission_group_id) VALUES" +
      "($1,$2,'owner@example.invalid','fixture','Owner','owner',now(),now(),NULL)," +
      "($3,$2,'viewer@example.invalid','fixture','Viewer','member',now(),now(),$4)," +
      "($5,$2,'admin@example.invalid','fixture','Admin','admin',now(),now(),NULL)",
      [owner, org, viewer, group, admin],
    );
    await db.pool.query(
      "INSERT INTO app_settings(id,org_id,setting_key,value_plain,updated_at) VALUES($1,$2,'public_api_key',$3,now())",
      [randomUUID(), org, oldKey],
    );
    await db.pool.query('INSERT INTO contacts(id,org_id,full_name,updated_at) VALUES($1,$3,$1,now()),($2,$3,$2,now())',
      [approvedContact, otherContact, org]);
    const app = fastify();
    try {
      await app.register(backend('@fastify/jwt'), { secret: process.env.JWT_SECRET });
      const { authRoutes } = await import('../../backend/src/modules/auth/auth-routes.js');
      const { webhookSettingsRoutes } = await import('../../backend/src/modules/api/webhook-settings-routes.js');
      const { publicApiRoutes } = await import('../../backend/src/modules/api/public-api-routes.js');
      const { userPreferenceRoutes } = await import('../../backend/src/modules/auth/user-preference-routes.js');
      const { userRoutes } = await import('../../backend/src/modules/auth/user-routes.js');
      const { registerUserAssignmentRoutes } = await import('../../backend/src/modules/rbac/user-assignment-routes.js');
      const { registerDepartmentRoutes } = await import('../../backend/src/modules/rbac/department-routes.js');
      const { registerPermissionGroupRoutes } = await import('../../backend/src/modules/rbac/permission-group-routes.js');
      await app.register(authRoutes);
      await app.register(userRoutes);
      await app.register(registerUserAssignmentRoutes);
      await app.register(registerDepartmentRoutes);
      await app.register(registerPermissionGroupRoutes);
      await app.register(userPreferenceRoutes);
      await app.register(webhookSettingsRoutes);
      await app.register(publicApiRoutes);
      await app.register(backend('@fastify/static'), { root: dist });
      app.setNotFoundHandler((request, reply) =>
        request.url.startsWith('/api/') || request.url.startsWith('/socket.io')
          ? reply.code(404).send()
          : reply.sendFile('index.html'),
      );
      const origin = await app.listen({ host: '127.0.0.1', port: 0 });
      const ownerToken = await signFixtureAccess(app, db.pool, owner, org);
      const viewerToken = await signFixtureAccess(app, db.pool, viewer, org);
      const adminToken = await signFixtureAccess(app, db.pool, admin, org);
      const webHeaders = { authorization: 'Bearer ' + ownerToken };
      const stdioHeaders = { ...webHeaders, 'x-zalocrm-mcp-client': 'stdio' };
      const contacts = (key: string) => app.inject({ url: '/api/public/contacts', headers: { 'x-api-key': key } });

      const pref = await app.inject({
        method: 'PUT', url: '/api/v1/me/preferences/timeline.categories.visible', headers: stdioHeaders,
        payload: { value: null },
      });
      assert.equal(pref.statusCode, 200, pref.body);
      assert.equal(pref.json().value, null);
      const viewerPrefs = await app.inject({
        url: '/api/v1/me/preferences', headers: { authorization: 'Bearer ' + viewerToken },
      });
      assert.deepEqual(viewerPrefs.json(), { preferences: {} });
      assert.equal((await contacts(oldKey)).statusCode, 401);
      const handoff = await app.inject({ url: '/api/v1/settings/api-key/rotation-handoff', headers: stdioHeaders });
      assert.equal(handoff.statusCode, 200, 'Scoped Public API status requires the credential schema');
      assert.equal(handoff.json().status, 'requires_web');
      assert.equal(handoff.json().configured, false);
      assert.equal(handoff.body.includes(oldKey), false);

      const browser = await chromium.launch({ headless: true });
      try {
        async function visit(token: string) {
          const context = await browser.newContext();
          await context.route('**/*', (route) => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
          await context.addInitScript((jwt) => localStorage.setItem('token', jwt), token);
          const page = await context.newPage();
          await page.goto(origin + handoff.json().settingsPath);
          await page.getByText('Khóa Public API', { exact: true }).waitFor();
          return { context, page };
        }
        const denied = await visit(viewerToken);
        assert.equal(await denied.page.getByRole('button', { name: 'Cấp khóa', exact: true }).count(), 0);
        const invalidRotation = await app.inject({
          method: 'POST', url: '/api/v1/settings/api-key/generate', headers: { authorization: 'Bearer ' + viewerToken },
        });
        assert.equal(invalidRotation.statusCode, 403);
        await denied.context.close();

        const { context, page } = await visit(ownerToken);
        await page.getByLabel('Tên tích hợp', { exact: true }).fill('Khóa đọc danh bạ');
        await page.getByLabel('Thao tác được phép', { exact: true }).press('ArrowDown');
        await page.getByRole('option', { name: 'Đọc khách hàng', exact: true }).click();
        await page.keyboard.press('Escape');
        await page.getByLabel('ID khách hàng', { exact: true }).fill(approvedContact);
        await page.getByLabel('Thời điểm hết hạn', { exact: true }).fill('2099-01-01T00:00');
        const issuance = page.waitForResponse((response) => response.url().endsWith('/settings/api-key/generate'));
        await page.getByRole('button', { name: 'Cấp khóa', exact: true }).click();
        const result = await issuance;
        assert.equal(result.status(), 201);
        const { key, credential } = await result.json();
        assert.match(key, /^zcrm_[a-f0-9]{64}$/);
        const keyInput = page.getByLabel('Khóa API', { exact: true });
        await keyInput.waitFor();
        assert.equal(await keyInput.inputValue(), key);
        const visible = await contacts(key);
        assert.equal(visible.statusCode, 200);
        assert(visible.body.includes(approvedContact));
        assert.equal(visible.body.includes(otherContact), false);
        assert.equal((await contacts(oldKey)).statusCode, 401);
        const state = await app.inject({ url: '/api/v1/settings/api-key', headers: stdioHeaders });
        assert.equal(state.statusCode, 200, state.body);
        assert.equal(state.json().configured, true);
        assert.notEqual(state.json().updatedAt, handoff.json().updatedAt);
        assert.equal(state.body.includes(key), false);

        await page.getByRole('button', { name: 'Đóng', exact: true }).click();
        await page.getByRole('button', { name: 'Xoay khóa', exact: true }).click();
        const rotation = page.waitForResponse(response => response.url().endsWith(`/settings/api-key/${credential.id}/rotate`));
        await page.getByRole('dialog').getByRole('button', { name: 'Xoay khóa', exact: true }).click();
        const rotated = await rotation;
        assert.equal(rotated.status(), 200);
        const replacement = (await rotated.json()).key;
        assert.equal((await contacts(key)).statusCode, 401);
        assert.equal((await contacts(replacement)).statusCode, 200);
        await page.getByRole('button', { name: 'Đóng', exact: true }).click();

        await page.getByRole('button', { name: 'Thu hồi', exact: true }).click();
        const revocation = page.waitForResponse(response => response.request().method() === 'DELETE' &&
          response.url().endsWith(`/settings/api-key/${credential.id}`));
        await page.getByRole('dialog').getByRole('button', { name: 'Thu hồi', exact: true }).click();
        assert.equal((await revocation).status(), 204);
        assert.equal((await contacts(replacement)).statusCode, 401);
        const inactive = await app.inject({ url: '/api/v1/settings/api-key', headers: stdioHeaders });
        assert.equal(inactive.statusCode, 200);
        assert.deepEqual(inactive.json(), { configured: false, updatedAt: null });

        const copied = await app.inject({ url: '/api/v1/users/creation-handoff', headers: stdioHeaders });
        assert.equal(copied.statusCode, 200, copied.body);
        await page.goto(origin + copied.json().settingsPath);
        await page.getByLabel('Họ và tên', { exact: true }).fill('Nhân viên thử');
        await page.getByLabel('Email', { exact: true }).fill('new@example.invalid');
        await page.getByLabel('Mật khẩu ban đầu', { exact: true }).fill('Browser-fixture-password');
        const createdRest = page.waitForResponse((response) =>
          response.url().endsWith('/api/v1/users') && response.request().method() === 'POST',
        );
        await page.getByRole('button', { name: 'Tạo nhân viên', exact: true }).click();
        const created = await createdRest;
        assert.equal(created.status(), 200, (await created.text()));
        const employee = await created.json();
        assert.equal(employee.fullName, 'Nhân viên thử');
        assert.equal('passwordHash' in employee, false);

        await db.pool.query(
          "INSERT INTO contacts(id,org_id,full_name,assigned_user_id,updated_at) VALUES($1,$2,'Assigned fixture',$3,now())",
          [randomUUID(), org, employee.id],
        );
        const deactivate = await app.inject({
          method: 'DELETE', url: '/api/v1/users/' + employee.id, headers: stdioHeaders,
        });
        assert.equal(deactivate.statusCode, 409);
        assert.equal(deactivate.json().code, 'USER_HANDOFF_REQUIRED');

        const department = await app.inject({
          method: 'POST', url: '/api/v1/departments', headers: webHeaders, payload: { name: 'Phòng thử' },
        });
        assert.equal(department.statusCode, 200, department.body);
        const departmentId = department.json().department.id;
        const member = await app.inject({
          method: 'POST', url: '/api/v1/departments/' + departmentId + '/members',
          headers: stdioHeaders, payload: { userId: employee.id, deptRole: 'member' },
        });
        assert.equal(member.statusCode, 200, member.body);
        const archive = await app.inject({ method: 'DELETE', url: '/api/v1/departments/' + departmentId, headers: stdioHeaders });
        assert.equal(archive.statusCode, 400);
        assert.match(archive.json().message, /còn 1 thành viên/);
        const audit = await app.inject({
          url: '/api/v1/audit-logs?action=user.create&actorId=' + owner + '&limit=1',
          headers: stdioHeaders,
        });
        assert.equal(audit.statusCode, 200, audit.body);
        assert.equal(audit.json().logs[0].target.id, employee.id);
        assert.equal(audit.body.includes('Browser-fixture-password'), false);
        const changeRole = await app.inject({
          method: 'PUT', url: '/api/v1/users/' + admin, headers: stdioHeaders, payload: { role: 'member' },
        });
        assert.equal(changeRole.statusCode, 200, changeRole.body);
        const stale = await app.inject({
          url: '/api/v1/users/creation-handoff',
          headers: { authorization: 'Bearer ' + adminToken, 'x-zalocrm-mcp-client': 'stdio' },
        });
        assert.equal(stale.statusCode, 401);
        assert.equal(stale.json().code, 'token_revoked');
        await context.close();
        console.log('Browser verified Public API issuance, contact scope, rotation, revocation, and employee handoffs.');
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
  await db.close();
}
