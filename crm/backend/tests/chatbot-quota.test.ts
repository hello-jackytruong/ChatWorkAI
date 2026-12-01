import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('chatbot daily quota reservations', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let quota: typeof import('../src/modules/chatbot/engine/quota.js');
  const orgId = randomUUID();
  beforeAll(async () => {
    db = await createChatbotDb();
    process.env.DATABASE_URL = db.url;
    await db.pool.query('INSERT INTO organizations(id,name,updated_at) VALUES ($1,$1,now())', [orgId]);
    await db.pool.query(
      "INSERT INTO ai_configs(id,org_id,provider,model,max_daily,updated_at) VALUES ('config',$1,'openai','gpt-4.1',5,now())",
      [orgId],
    );
    quota = await import('../src/modules/chatbot/engine/quota.js');
  }, 180000);
  afterAll(async () => {
    await db?.close();
  });
  it('concurrent bot reservations leave a share available to sales and settle once', async () => {
    const external = async () => {
      const code = `import {reserve} from './src/modules/chatbot/engine/quota.ts';
        import {prisma} from './src/shared/database/prisma-client.ts';
        try {console.log('ID='+await reserve(process.argv[1],'bot'))} finally {await prisma.$disconnect()}`;
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', code, orgId],
        { env: { ...process.env, DATABASE_URL: db.url, DOTENV_CONFIG_PATH: '/dev/null' }, timeout: 15000 },
      );
      const id = stdout.split('ID=')[1]?.trim();
      if (!id) throw Error('Missing reservation');
      return id;
    };
    const results = await Promise.allSettled([
      external(),
      external(),
      ...Array.from({ length: 6 }, () => quota.reserve(orgId, 'bot')),
    ]);
    const ok = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    expect(ok).toHaveLength(3);
    for (const result of results)
      if (result.status === 'rejected') expect(String(result.reason)).toContain('quota exceeded');
    await Promise.all(ok.map((id) => quota.settle(orgId, id, true)));
    await quota.settle(orgId, ok[0], true);
    await quota.reserve(orgId, 'sales');
    await quota.reserve(orgId, 'sales');
    await expect(quota.reserve(orgId, 'sales')).rejects.toThrow('quota');
    expect(await quota.readQuota(orgId)).toMatchObject({ usedToday: 5, botUsed: 3 });
  });
});
