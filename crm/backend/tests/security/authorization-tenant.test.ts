import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from '../chatbot-db-fixture.js';

describe.runIf(process.env.AUTHORIZATION_TENANT_DB_TEST === '1')('organization isolation with a restricted runtime role', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let prisma: typeof import('../../src/shared/database/prisma-client.js').prisma;
  let tenantTransaction: typeof import('../../src/shared/database/prisma-client.js').tenantTransaction;
  let config: typeof import('../../src/config/index.js').config;
  let withTenant: typeof import('../../src/shared/tenant/tenant-context.js').withTenant;
  let runSystemQuery: typeof import('../../src/shared/tenant/tenant-context.js').runSystemQuery;

  beforeAll(async () => {
    db = await createChatbotDb();
    await db.pool.query(`
      CREATE ROLE fixture_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      INSERT INTO organizations(id,name,updated_at) VALUES
        ('org-a','Fixture A',now()),('org-b','Fixture B',now());
    `);
    const grantScript = fileURLToPath(new URL('../../prisma/rls/tenant-runtime-role.sql', import.meta.url));
    await promisify(execFile)('psql', ['-v', 'ON_ERROR_STOP=1', '-v', 'runtime_role=fixture_runtime', '-f', grantScript, db.url]);
    const passwordHash = await bcrypt.hash('fixture-password', 4);
    await db.pool.query(`
      INSERT INTO users(id,org_id,password_hash,full_name,email,updated_at) VALUES
        ('user-a','org-a',$1,'Fixture User A','a@example.test',now()),
        ('user-b','org-b',$1,'Fixture User B','b@example.test',now());
    `, [passwordHash]);
    await db.pool.query(`
      INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES
        ('nick-a','org-a','user-a'),('nick-b','org-b','user-b');
      INSERT INTO contacts(id,org_id,full_name,updated_at) VALUES
        ('contact-a','org-a','Fixture A',now()),('contact-b','org-b','Fixture B',now());
      INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id,contact_id) VALUES
        ('thread-a','org-a','nick-a','fixture-a','contact-a'),
        ('thread-b','org-b','nick-b','fixture-b','contact-b');
      INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,sent_at) VALUES
        ('message-a','thread-a','contact','fixture','Fixture A',now()),
        ('message-b','thread-b','contact','fixture','Fixture B',now());
      INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission) VALUES
        ('access-a','nick-a','user-a','read'),('access-b','nick-b','user-b','read');
    `);
    await db.pool.query(await readFile(new URL('../../prisma/rls/tenant-rls.sql', import.meta.url), 'utf8'));
    vi.stubEnv('DATABASE_URL', db.url.replace('postgres@', 'fixture_runtime@'));
    vi.stubEnv('RLS_SET_CONFIG', 'true');
    vi.stubEnv('TENANT_GUARD_MODE', 'enforce');
    ({ prisma, tenantTransaction } = await import('../../src/shared/database/prisma-client.js'));
    ({ config } = await import('../../src/config/index.js'));
    ({ withTenant, runSystemQuery } = await import('../../src/shared/tenant/tenant-context.js'));
  }, 240_000);

  afterAll(async () => {
    try {
      await prisma?.$disconnect();
    } finally {
      await db?.close();
      vi.unstubAllEnvs();
    }
  });

  it('uses a runtime role with RLS enforced on direct and inherited tenant data', async () => {
    const rows = await withTenant('org-a', () => prisma.$queryRaw<
      Array<{ table: string; restricted: boolean; forced: boolean; separateOwner: boolean }>
    >`
      SELECT c.relname AS "table", NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole) AS restricted,
             c.relrowsecurity AND c.relforcerowsecurity AS forced, c.relowner <> r.oid AS "separateOwner"
        FROM pg_class c CROSS JOIN pg_roles r
       WHERE r.rolname=current_user AND c.relname IN ('contacts','messages','zalo_account_access')
       ORDER BY c.relname
    `);
    expect(rows).toEqual(['contacts', 'messages', 'zalo_account_access'].map(table => ({
      table, restricted: true, forced: true, separateOwner: true,
    })));
    expect(await withTenant('org-a', () => prisma.$queryRaw`
      SELECT has_table_privilege(current_user, 'public._prisma_migrations', 'SELECT') AS readable
    `)).toEqual([{ readable: false }]);
  });

  it('scopes ordinary ORM and parameterized SQL to their application organization', async () => {
    await Promise.all(['a', 'b'].map(suffix => withTenant(`org-${suffix}`, async () => {
      const [contacts, messages] = await Promise.all([
        prisma.contact.findMany({ select: { id: true } }),
        prisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM messages`,
      ]);
      expect(contacts).toEqual([{ id: `contact-${suffix}` }]);
      expect(messages).toEqual([{ id: `message-${suffix}` }]);
    })));
    await expect(withTenant('org-a', () => prisma.message.updateMany({
      where: { id: 'message-b' }, data: { content: 'No access' },
    }))).resolves.toEqual({ count: 0 });
    await expect(withTenant('org-a', () => prisma.contact.updateMany({
      where: { id: 'contact-a' }, data: { fullName: 'Fixture updated' },
    }))).resolves.toEqual({ count: 1 });
  });

  it('rejects a cross-organization reference in a scoped write', async () => {
    await expect(withTenant('org-a', () => prisma.conversation.create({
      data: { id: 'bad-reference', orgId: 'org-a', zaloAccountId: 'nick-b', externalThreadId: 'new', contactId: 'contact-a' },
    }))).rejects.toThrow();
    expect((await db.pool.query("SELECT id FROM conversations WHERE id='bad-reference'")).rowCount).toBe(0);
  });

  it('preserves Prisma JSON null sentinels in tenant-scoped writes', async () => {
    const { Prisma } = await import('@prisma/client');
    await withTenant('org-a', async () => {
      for (const [value, expected] of [[Prisma.JsonNull, 'null'], [Prisma.DbNull, null]] as const) {
        await prisma.zaloAccount.update({ where: { id: 'nick-a' }, data: { sessionData: value } });
        const rows = await prisma.$queryRaw`SELECT jsonb_typeof(session_data) AS kind FROM zalo_accounts WHERE id='nick-a'`;
        expect(rows).toEqual([{ kind: expected }]);
      }
    });
  });

  it('reuses the same transaction for nested helpers and leaves no context on a pooled connection', async () => {
    const readBinding = (client: Pick<typeof prisma, '$queryRaw'>) =>
      client.$queryRaw<Array<{ pid: number; org: string | null; system: string | null }>>`
        SELECT pg_backend_pid() AS pid, nullif(current_setting('app.current_org', true), '') AS org,
               nullif(current_setting('app.bypass_rls', true), '') AS system
      `;
    const usedPid = await withTenant('org-a', () => tenantTransaction(async tx => {
      const first = await readBinding(tx);
      expect(first[0].org).toBe('org-a');
      expect(await tenantTransaction(inner => readBinding(inner))).toEqual(first);
      await expect(withTenant('org-b', () => tenantTransaction(inner => readBinding(inner))))
        .rejects.toThrow(/tenant/i);
      await expect(withTenant('org-b', () => readBinding(tx))).rejects.toThrow(/tenant/i);
      return first[0].pid;
    }));
    await expect(prisma.contact.findMany()).rejects.toThrow(/tenant context/i);
    await expect(prisma.$queryRaw`SELECT id FROM contacts`).rejects.toThrow(/tenant context/i);
    config.tenantGuardMode = 'off';
    try {
      expect(await readBinding(prisma)).toEqual([{ pid: usedPid, org: null, system: null }]);
      expect(await prisma.$queryRaw`SELECT id FROM contacts`).toEqual([]);
      expect(await runSystemQuery(() => readBinding(prisma))).toEqual([{ pid: usedPid, org: null, system: 'on' }]);
      expect(await readBinding(prisma)).toEqual([{ pid: usedPid, org: null, system: null }]);
    } finally {
      config.tenantGuardMode = 'enforce';
    }
  });

  it('authenticates and rotates a session under the restricted runtime role', async () => {
    const { login } = await import('../../src/modules/auth/auth-service.js');
    const { issueRefreshToken, rotateRefreshToken, logoutByToken } = await import('../../src/modules/auth/refresh-token-service.js');
    await expect(login('a@example.test', 'fixture-password')).resolves.toMatchObject({ id: 'user-a', orgId: 'org-a' });
    const issued = await issueRefreshToken('user-a');
    const rotated = await rotateRefreshToken(issued.token);
    expect(rotated).toMatchObject({ userId: 'user-a', familyId: issued.familyId });
    await expect(logoutByToken(rotated.token)).resolves.toEqual({ userId: 'user-a' });
    const family = await withTenant('org-a', () => prisma.refreshToken.findMany({
      where: { familyId: issued.familyId }, select: { revokedAt: true },
    }));
    expect(family).toEqual([{ revokedAt: expect.any(Date) }, { revokedAt: expect.any(Date) }]);
    await expect(withTenant('org-b', () => prisma.refreshToken.count())).resolves.toBe(0);
  });

  it('returns to scoped access after cross-organization worker discovery', async () => {
    const triggers = await runSystemQuery(() => prisma.zaloAccount.findMany({ select: { id: true, orgId: true } }));
    expect(triggers).toHaveLength(2);
    for (const trigger of triggers) {
      const rows = await withTenant(trigger.orgId, () => prisma.zaloAccount.findMany({ select: { id: true } }));
      expect(rows).toEqual([{ id: trigger.id }]);
    }
  });
});
