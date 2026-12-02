import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

const provider = vi.hoisted(() => vi.fn(async () => 'Fixture reply'));
vi.mock('../src/modules/ai/providers/openai-compat.js', () => ({ generateWithOpenaiCompat: provider }));

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('legacy AI during the quota migration', () => {
  const orgId = 'quota-upgrade';
  const sessionMigration = '20261202000900_bind_refresh_token_version';
  const engineMigration = '20261202000300_chatbot_engine';
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let pool: pg.Pool;
  let ai: typeof import('../src/modules/ai/ai-service.js');
  let virtual: typeof import('../src/modules/ai/ai-virtual-chat-service.js');
  let quota: typeof import('../src/modules/chatbot/engine/quota.js');
  let session: { id: string; orgId: string; sid: string; tv: number };
  let disconnect: (() => Promise<void>) | undefined;

  async function applyMigration(name: string) {
    await pool.query(await readFile(`prisma/migrations/${name}/migration.sql`, 'utf8'));
  }

  beforeAll(async () => {
    db = await createChatbotDb();
    await db.pool.query('CREATE DATABASE quota_upgrade');
    const url = new URL(db.url);
    url.pathname = '/quota_upgrade';
    pool = new pg.Pool({ connectionString: url.toString() });
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('OPENAI_AUTH_TOKEN', 'fixture');
    vi.stubEnv('REDIS_URL', '');
    const migrations = (await readdir('prisma/migrations', { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name < engineMigration)
      .map((entry) => entry.name)
      .sort();
    for (const migration of migrations) await applyMigration(migration);
    await applyMigration(sessionMigration);
    await pool.query("INSERT INTO organizations(id,name,timezone,updated_at) VALUES ($1,$1,'UTC',now())", [
      orgId,
    ]);
    await pool.query(
      "INSERT INTO ai_configs(id,org_id,provider,model,max_daily,updated_at) VALUES ('config',$1,'openai','fixture',2,now())",
      [orgId],
    );
    await pool.query(
      "INSERT INTO users(id,org_id,email,password_hash,full_name,role,updated_at) VALUES ('owner',$1,'owner@test.invalid','fixture','Owner','owner',now())",
      [orgId],
    );
    await pool.query("INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES ('account',$1,'owner')", [
      orgId,
    ]);
    await pool.query(
      "INSERT INTO conversations(id,org_id,zalo_account_id,is_virtual) VALUES ('thread',$1,'account',true),('other',$1,'account',true)",
      [orgId],
    );
    await pool.query(
      "INSERT INTO messages(id,conversation_id,sender_type,content,sent_at) VALUES ('one','thread','self','Customer needs a quote',now()),('two','other','self','Customer needs a quote',now())",
    );
    ai = await import('../src/modules/ai/ai-service.js');
    virtual = await import('../src/modules/ai/ai-virtual-chat-service.js');
    quota = await import('../src/modules/chatbot/engine/quota.js');
    const { prisma } = await import('../src/shared/database/prisma-client.js');
    disconnect = () => prisma.$disconnect();
    const { issueRefreshToken } = await import('../src/modules/auth/refresh-token-service.js');
    const refresh = await issueRefreshToken('owner');
    session = { id: 'owner', orgId, sid: refresh.familyId, tv: refresh.tokenVersion };
  }, 180_000);
  afterAll(async () => {
    try {
      await disconnect?.();
      await pool?.end();
    } finally {
      await db?.close();
      vi.unstubAllEnvs();
    }
  });

  it('uses suggestion history before migration and shares atomic reservations after migration', async () => {
    const suggest = () => ai.generateAiOutput({ orgId, conversationId: 'thread', type: 'reply_draft' });
    expect(await ai.getAiUsage(orgId)).toEqual({ usedToday: 0, remaining: 2, maxDaily: 2, enabled: true });
    await expect(suggest()).resolves.toMatchObject({ content: 'Fixture reply' });
    await virtual.triggerVirtualChatAiReply(
      { orgId, conversationId: 'thread', triggerMessageId: 'one', actor: session },
      null,
    );
    expect(await ai.getAiUsage(orgId)).toMatchObject({ usedToday: 2, remaining: 0 });
    await expect(suggest()).rejects.toThrow('AI daily quota exceeded');
    await pool.query('UPDATE ai_configs SET max_daily=1 WHERE org_id=$1', [orgId]);
    await virtual.triggerVirtualChatAiReply(
      { orgId, conversationId: 'other', triggerMessageId: 'two', actor: session },
      null,
    );
    expect(await ai.getAiUsage(orgId)).toMatchObject({ usedToday: 2, remaining: 0 });
    expect(provider).toHaveBeenCalledTimes(2);
    await expect(quota.reserve(orgId, 'bot')).rejects.toThrow();

    // One old request is still waiting on its provider when the engine tables appear.
    await pool.query('UPDATE ai_configs SET max_daily=9 WHERE org_id=$1', [orgId]);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    provider.mockImplementationOnce(() => {
      started.resolve();
      return release.promise;
    });
    const inFlight = suggest();
    await started.promise;
    await applyMigration(engineMigration);
    expect(await ai.getAiUsage(orgId)).toMatchObject({ usedToday: 2 });
    await suggest();

    // An older binary knows only the original ai_suggestions insert contract.
    async function oldBinaryWrite(id: string) {
      await pool.query(
        "INSERT INTO ai_suggestions(id,org_id,type,content,confidence) VALUES ($1,$2,'summary','previous binary',1)",
        [id, orgId],
      );
    }
    await oldBinaryWrite('during-rollout');
    for (const entry of (await readdir('prisma/migrations')).sort()) {
      if (entry > engineMigration && entry !== sessionMigration && entry.startsWith('20261202')) await applyMigration(entry);
    }
    release.resolve('Late fixture reply');
    await inFlight;
    await oldBinaryWrite('after-rollout');
    expect(await ai.getAiUsage(orgId)).toMatchObject({ usedToday: 6, remaining: 3 });
    const bot = await quota.reserve(orgId, 'bot');
    const attempts = await Promise.allSettled(Array.from({ length: 5 }, suggest));
    expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    for (const attempt of attempts)
      if (attempt.status === 'rejected') expect(String(attempt.reason)).toContain('quota exceeded');
    expect(provider).toHaveBeenCalledTimes(6);
    await quota.settle(orgId, bot, true);
    expect(await quota.readQuota(orgId)).toMatchObject({ usedToday: 9, botUsed: 1 });
    expect(
      (await pool.query('SELECT state, count(*)::int n FROM chatbot_quota GROUP BY state')).rows,
    ).toEqual([{ state: 'used', n: 9 }]);

    // The sales handoff template writes an audit suggestion without calling a provider.
    const handoff = ai.aiGenerateSalesHandoffMessage({
      orgId,
      fromSaleName: 'First',
      toSaleName: 'Second',
      contact: { displayName: 'Contact' },
    });
    expect(handoff.source).toBe('template');
    await vi.waitFor(async () => {
      expect(
        (await pool.query("SELECT count(*)::int n FROM ai_suggestions WHERE content LIKE '%sales_handoff%'"))
          .rows[0].n,
      ).toBe(1);
    });
    expect(await quota.readQuota(orgId)).toMatchObject({ usedToday: 9 });

    await pool.query('ALTER TABLE chatbot_quota RENAME COLUMN bucket TO broken_bucket');
    await expect(ai.getAiUsage(orgId)).rejects.toThrow(/bucket/);
    await expect(suggest()).rejects.toThrow(/bucket/);
    expect(provider).toHaveBeenCalledTimes(6);
  });
});
