import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { expect, it } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

const run = promisify(execFile);

it.runIf(process.env.CHATBOT_DB_TEST === '1')(
  'preserves the legacy chatbot queue and access through upgrade and backup restore',
  async () => {
    const temp = await mkdtemp('/tmp/zcrm-chatbot-action-upgrade-');
    const migrations = join(temp, 'migrations');
    const backend = fileURLToPath(new URL('../', import.meta.url));
    const originals = join(backend, 'prisma/migrations');
    let restored: pg.Pool | undefined;
    let db: Awaited<ReturnType<typeof createChatbotDb>> | undefined;
    try {
      await mkdir(migrations);
      for (const entry of await readdir(originals, { withFileTypes: true })) {
        if (
          entry.name === 'migration_lock.toml' ||
          (entry.isDirectory() && entry.name < '20261203000100_chatbot_reply_actions')
        )
          await cp(join(originals, entry.name), join(migrations, entry.name), { recursive: true });
      }
      const config = join(temp, 'prisma.config.ts');
      await writeFile(
        config,
        `export default { schema: ${JSON.stringify(join(backend, 'prisma/schema.prisma'))},
      migrations:{path:${JSON.stringify(migrations)}},datasource:{url:process.env.DATABASE_URL}};`,
      );
      db = await createChatbotDb(config);
      await db.pool.query(`INSERT INTO organizations(id,name,updated_at) VALUES('o','CRM',now());
      INSERT INTO permission_groups(id,org_id,name,grants,updated_at)
      VALUES('g','o','Chatbot staff','{"chatbot":{"access":true},"chatbot_approval":{"access":true}}',now());
      INSERT INTO users(id,org_id,full_name,password_hash,permission_group_id,updated_at)
      VALUES('u','o','Owner','x','g',now());
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id) VALUES('a','o','zalo_personal','a');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('p','o','{}');
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,config,principal_id) VALUES('b','o','p','B','{}','u');
      INSERT INTO chatbot_threads(id,org_id,account_id,external_id) VALUES('t','o','a','customer');
      INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision,metadata,covered)
      VALUES('o','t','b','trigger','remote-trigger',1,'{"source":"fixture"}',true),
        ('o','t','b','pending','remote-pending',1,'{"source":"fixture"}',false);
      INSERT INTO chatbot_deliveries(id,org_id,thread_id,bot_id,run_id,account_id,chat_thread_id,epoch,bot_revision,text,trigger_ids,status,kind,attempt_id,remote_id,message_id)
      SELECT n::text,'o','c','b',n::text,'a','t',0,1,'text',ARRAY['trigger'],status,CASE WHEN n=5 THEN 'staff_reply' ELSE 'reply' END,
        CASE WHEN n BETWEEN 2 AND 4 THEN 'attempt-'||n END,
        CASE WHEN n=4 THEN 'remote-accepted' END, CASE WHEN n=4 THEN 'message-accepted' END
      FROM unnest(ARRAY['queued','dispatching','unknown','accepted','queued']) WITH ORDINALITY rows(status,n)`);
      async function snapshot(pool: pg.Pool) {
        const deliveries = await pool.query(
          'SELECT id,status,attempt_id,kind,text,trigger_ids,remote_id,message_id,created_at,updated_at FROM chatbot_deliveries ORDER BY id',
        );
        const ingress = await pool.query('SELECT * FROM chatbot_ingress ORDER BY seq');
        const permissions = await pool.query(
          'SELECT u.id,g.id AS group_id,g.grants FROM users u JOIN permission_groups g ON g.id=u.permission_group_id ORDER BY u.id',
        );
        return { deliveries: deliveries.rows, ingress: ingress.rows, permissions: permissions.rows };
      }
      const deliveryKey = `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conrelid='chatbot_deliveries'::regclass AND contype='u' ORDER BY definition`;
      const legacyKey = [{ definition: 'UNIQUE (org_id, run_id, kind)' }];
      expect((await db.pool.query(deliveryKey)).rows).toEqual(legacyKey);
      const before = await snapshot(db.pool);
      expect(before.deliveries.map(({ id, status, kind }) => ({ id, status, kind }))).toEqual([
        { id: '1', status: 'queued', kind: 'reply' },
        { id: '2', status: 'dispatching', kind: 'reply' },
        { id: '3', status: 'unknown', kind: 'reply' },
        { id: '4', status: 'accepted', kind: 'reply' },
        { id: '5', status: 'queued', kind: 'staff_reply' },
      ]);
      expect(before.ingress).toMatchObject([
        { message_id: 'trigger', covered: true },
        { message_id: 'pending', covered: false },
      ]);
      expect(before.permissions).toEqual([
        { id: 'u', group_id: 'g', grants: { chatbot: { access: true }, chatbot_approval: { access: true } } },
      ]);

      const archive = join(temp, 'legacy.dump');
      await run('pg_dump', ['--dbname', db.url, '--format=custom', '--file', archive]);
      await run('pg_restore', ['--list', archive]);
      await db.migrate();
      await db.restart();
      expect(await snapshot(db.pool)).toEqual(before);
      expect((await db.pool.query(deliveryKey)).rows).toEqual([
        { definition: 'UNIQUE (org_id, recovery_of, recovery_index)' },
        { definition: 'UNIQUE (org_id, run_id, kind, "position")' },
      ]);
      expect(
        (await db.pool.query('SELECT DISTINCT position,action_type,reaction_receipt FROM chatbot_deliveries'))
          .rows,
      ).toEqual([{ position: 0, action_type: 'text', reaction_receipt: null }]);
      await expect(
        db.pool.query(
          `UPDATE chatbot_deliveries SET action_type='reaction',reaction_kind='invalid' WHERE id='1'`,
        ),
      ).rejects.toThrow();
      await expect(db.pool.query(`UPDATE chatbot_deliveries SET position=-1 WHERE id='1'`)).rejects.toThrow();
      await expect(db.pool.query(`UPDATE chatbot_deliveries SET action_type='image_album',text='' WHERE id='1'`)).rejects.toThrow();
      await db.pool.query('CREATE DATABASE chatbot_rollback TEMPLATE template0');
      const restoredUrl = new URL(db.url);
      restoredUrl.pathname = '/chatbot_rollback';
      await run('pg_restore', ['--dbname', restoredUrl.href, '--exit-on-error', archive]);
      restored = new pg.Pool({ connectionString: restoredUrl.href });
      expect(await snapshot(restored)).toEqual(before);
      expect((await restored.query(deliveryKey)).rows).toEqual(legacyKey);
      await expect(restored.query('SELECT action_type FROM chatbot_deliveries')).rejects.toMatchObject({
        code: '42703',
      });
    } finally {
      try {
        await restored?.end();
      } finally {
        try {
          await db?.close();
        } finally {
          await rm(temp, { recursive: true, force: true });
        }
      }
    }
  },
  180000,
);
