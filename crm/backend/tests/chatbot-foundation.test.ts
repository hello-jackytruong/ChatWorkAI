import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('durable channel identities on PostgreSQL', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  beforeAll(async () => {
    db = await createChatbotDb();
  }, 180000);
  afterAll(async () => {
    await db?.close();
  });
  it('separates the same external ids on two channels and rejects an account from another org', async () => {
    const { pool } = db;
    await pool.query(
      "INSERT INTO organizations(id,name,updated_at) VALUES ('t1','T1',now()),('t2','T2',now())",
    );
    await pool.query(
      "INSERT INTO chatbot_accounts(id,org_id,kind,external_id) VALUES ('a1','t1','zalo_personal','same'),('a2','t1','zalo_oa','same')",
    );
    const insert = (id: string, org: string, account: string) =>
      pool.query('INSERT INTO chatbot_threads(id,org_id,account_id,external_id) VALUES ($1,$2,$3,$4)', [
        id,
        org,
        account,
        '42',
      ]);
    await insert('h1', 't1', 'a1');
    await insert('h2', 't1', 'a2');
    await expect(insert('cross', 't2', 'a1')).rejects.toMatchObject({ code: '23503' });
    await expect(insert('dup', 't1', 'a1')).rejects.toMatchObject({ code: '23505' });
  });
});
