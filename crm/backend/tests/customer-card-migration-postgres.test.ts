import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

const run = promisify(execFile);
const backend = fileURLToPath(new URL('../', import.meta.url));
const priorVersion = '20261203000510_customer_card_contact_key';

it.runIf(process.env.CHATBOT_DB_TEST === '1')(
  'upgrades an existing CRM with forced RLS, preserves Contacts and validates the generated deadline',
  async () => {
    const temp = await mkdtemp('/tmp/zcrm-profile-upgrade-');
    const originalMigrations = join(backend, 'prisma/migrations');
    const priorMigrations = join(temp, 'migrations');
    const schema = join(backend, 'prisma/schema.prisma');
    let db: Awaited<ReturnType<typeof createChatbotDb>> | undefined;
    try {
      await mkdir(priorMigrations);
      for (const entry of await readdir(originalMigrations, { withFileTypes: true })) {
        if (entry.name === 'migration_lock.toml' || (entry.isDirectory() && entry.name < priorVersion)) {
          await cp(join(originalMigrations, entry.name), join(priorMigrations, entry.name), { recursive: true });
        }
      }
      const priorConfig = join(temp, 'prisma.config.ts');
      await writeFile(priorConfig, `export default {
        schema: ${JSON.stringify(schema)}, migrations: { path: ${JSON.stringify(priorMigrations)} },
        datasource: { url: process.env.DATABASE_URL }
      };`);
      db = await createChatbotDb(priorConfig);
      await db.pool.query(`
        INSERT INTO organizations (id, name, updated_at) VALUES ('a', 'Profile upgrade A', now()), ('b', 'Profile upgrade B', now());
        INSERT INTO contacts (id, org_id, full_name, phone, phone_normalized, updated_at)
        VALUES ('a-contact', 'a', 'Preexisting A', '0902220200', '84902220200', now()),
               ('b-contact', 'b', 'Preexisting B', '0902220200', '84902220200', now());
      `);
      const contactRows = 'SELECT id, org_id, full_name, phone, updated_at FROM contacts ORDER BY id';
      const previous = (await db.pool.query(contactRows)).rows;
      await db.pool.query(await readFile(join(backend, 'prisma/rls/tenant-rls.sql'), 'utf8'));

      for (const name of [priorVersion, '20261203000600_customer_card_profiles']) {
        await cp(join(originalMigrations, name), join(priorMigrations, name), { recursive: true });
      }
      await db.migrate(priorConfig);
      expect((await db.pool.query(contactRows)).rows).toEqual(previous);
      const flags = await db.pool.query(`
        SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relname IN ('customer_card_profiles', 'card_products') ORDER BY relname
      `);
      expect(flags.rows).toEqual([
        { relname: 'card_products', relrowsecurity: true, relforcerowsecurity: true },
        { relname: 'customer_card_profiles', relrowsecurity: true, relforcerowsecurity: true },
      ]);

      await db.pool.query(`
        INSERT INTO card_products (id, org_id, name, updated_at) VALUES ('a-card', 'a', 'A card', now()), ('b-card', 'b', 'B card', now());
        INSERT INTO customer_card_profiles (id, org_id, contact_id, card_product_id, approved_on, updated_at)
        VALUES ('a-profile', 'a', 'a-contact', 'a-card', '2024-01-31', now()), ('b-profile', 'b', 'b-contact', 'b-card', '2026-12-03', now());
        CREATE ROLE profile_fixture_actor;
        GRANT SELECT, INSERT, UPDATE, DELETE ON contacts, customer_card_profiles, card_products TO profile_fixture_actor;
      `);
      await db.migrate();
      expect((await db.pool.query('SELECT spending_status, spending_confirmed_at FROM customer_card_profiles ORDER BY id')).rows)
        .toEqual(Array.from({ length: 2 }, () => ({ spending_status: 'UNKNOWN', spending_confirmed_at: null })));
      const restricted = await db.pool.connect();
      try {
        await restricted.query("BEGIN; SET LOCAL ROLE profile_fixture_actor; SELECT set_config('app.current_org', 'a', true)");
        expect((await restricted.query('SELECT id, activation_due_on::text FROM customer_card_profiles')).rows)
          .toEqual([{ id: 'a-profile', activation_due_on: '2024-03-01' }]);
        expect((await restricted.query('SELECT id FROM card_products')).rows).toEqual([{ id: 'a-card' }]);
        expect((await restricted.query("UPDATE customer_card_profiles SET company='No' WHERE id='b-profile'")).rowCount).toBe(0);
        await restricted.query('SAVEPOINT invalid_fk');
        await expect(restricted.query("UPDATE customer_card_profiles SET card_product_id='b-card' WHERE id='a-profile'"))
          .rejects.toMatchObject({ code: '23503' });
        await restricted.query('ROLLBACK TO SAVEPOINT invalid_fk');
        const legacyWrite = await restricted.query(`
          UPDATE contacts SET full_name='Old image changed name', phone_normalized=NULL WHERE id='a-contact'
          RETURNING full_name, phone_normalized
        `);
        expect(legacyWrite.rows).toEqual([{ full_name: 'Old image changed name', phone_normalized: '84902220200' }]);
        await expect(restricted.query("UPDATE contacts SET phone=NULL, phone_normalized=NULL WHERE id='a-contact'"))
          .rejects.toMatchObject({ code: '23514' });
      } finally {
        await restricted.query('ROLLBACK');
        restricted.release();
      }

      const { stdout: drift } = await run('npm', [
        'exec', '--offline', '--', 'prisma', 'migrate', 'diff', '--from-config-datasource', '--to-schema', schema, '--script',
      ], {
        cwd: backend,
        env: { ...process.env, DATABASE_URL: db.url, MIGRATION_DATABASE_URL: db.url, DOTENV_CONFIG_PATH: '/dev/null' },
      });
      expect(drift).not.toMatch(/(?:customer_card_profiles|card_products|contacts_org_id_id_key|activation_due_on)/);

      await db.pool.query("DELETE FROM organizations WHERE id='a'");
      expect((await db.pool.query("SELECT id FROM customer_card_profiles ORDER BY id")).rows).toEqual([{ id: 'b-profile' }]);
    } finally {
      await db?.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
  120_000,
);
