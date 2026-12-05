import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

const run = promisify(execFile);

it.runIf(process.env.CHATBOT_DB_TEST === '1')('upgrades old cards and bot bindings without losing their data', async () => {
  const temp = await mkdtemp('/tmp/zcrm-card-upgrade-');
  const cutoff = '20261205000100_customer_card_lifecycle';
  let db: Awaited<ReturnType<typeof createChatbotDb>> | undefined;
  try {
    const originals = resolve('prisma/migrations');
    const migrations = join(temp, 'migrations');
    await mkdir(migrations);
    for (const entry of await readdir(originals, { withFileTypes: true })) {
      if (entry.name === 'migration_lock.toml' || (entry.isDirectory() && entry.name < cutoff)) {
        await cp(join(originals, entry.name), join(migrations, entry.name), { recursive: true });
      }
    }
    const config = join(temp, 'prisma.config.ts');
    await writeFile(config, `export default {schema:${JSON.stringify(resolve('prisma/schema.prisma'))},
      migrations:{path:${JSON.stringify(migrations)}},datasource:{url:process.env.DATABASE_URL}};`);
    db = await createChatbotDb(config);
    await db.pool.query(`
      INSERT INTO organizations(id,name,updated_at) VALUES ('legacy','CRM',now());
      INSERT INTO users(id,org_id,full_name,password_hash,updated_at) VALUES ('owner','legacy','Chủ','fixture',now());
      INSERT INTO contacts(id,org_id,full_name,phone,phone_normalized,updated_at)
        VALUES ('one','legacy','Liên hệ một','0901111222','84901111222',now()), ('two','legacy','Liên hệ hai','0901111333','84901111333',now());
      INSERT INTO customer_card_profiles(id,org_id,contact_id,company,cccd_last6,status,approved_on,issued_on,spending_status,spending_confirmed_at,updated_at)
        VALUES ('issued','legacy','one','Công ty cũ','001234','APPROVED','2026-08-28','2026-08-31','SPENT',now(),now()),
          ('pending','legacy','two',null,null,'SUBMITTED',null,null,'UNKNOWN',null,now());
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id) VALUES ('nick','legacy','zalo_personal','nick');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES ('assistant','legacy','{}');
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,config,principal_id)
        VALUES ('bot','legacy','assistant','Trực','{}','owner');
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES ('legacy','nick','bot');
    `);
    const previous = (await db.pool.query('SELECT * FROM customer_card_profiles ORDER BY id')).rows;
    const backup = join(temp, 'legacy.dump');
    await run('pg_dump', ['--dbname', db.url, '--format=custom', '--file', backup]);
    await run('pg_restore', ['--list', backup]);
    await db.migrate();
    const upgraded = (await db.pool.query(`SELECT *,spend_due_on::text AS spend, cancel_due_on::text AS cancel
      FROM customer_card_profiles ORDER BY id`)).rows;
    expect(upgraded).toMatchObject([
      { ...previous[0], card_status_override: 'SPENT', spend: '2026-09-28', cancel: '2027-02-28' },
      { ...previous[1], card_status_override: null, spend: null, cancel: null },
    ]);
    expect((await db.pool.query('SELECT * FROM chatbot_bindings')).rows)
      .toEqual([{ org_id: 'legacy', account_id: 'nick', bot_id: 'bot' }]);
    await db.pool.query(`INSERT INTO customer_card_profiles(id,org_id,contact_id,updated_at)
      VALUES ('another','legacy','one',now())`);
    expect((await db.pool.query("SELECT id FROM customer_card_profiles WHERE contact_id='one' ORDER BY id")).rows)
      .toEqual([{ id: 'another' }, { id: 'issued' }]);
  } finally {
    try { await db?.close(); } finally { await rm(temp, { recursive: true, force: true }); }
  }
}, 120_000);
