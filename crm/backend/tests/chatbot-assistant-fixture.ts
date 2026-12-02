import { signFixtureAccess } from './auth-session-fixture.js';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type HTTPMethods } from 'fastify';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import { beforeAll, afterAll, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';

export function catalogApp(options: { bots?: boolean } = {}) {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let app: FastifyInstance;
  let disconnect: (() => Promise<void>) | undefined;
  const orgId = randomUUID(),
    org2 = randomUUID(),
    ownerId = randomUUID(),
    memberId = randomUUID(),
    owner2 = randomUUID();
  const a1 = randomUUID(),
    a2 = randomUUID();
  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('REDIS_URL', '');
    vi.stubEnv('OPENAI_AUTH_TOKEN', 'local-fixture');
    await db.pool.query(
      "INSERT INTO organizations(id,name,updated_at) VALUES($1,'School',now()),($2,'Second',now())",
      [orgId, org2],
    );
    await db.pool.query(
      `INSERT INTO users(id,org_id,email,password_hash,full_name,role,updated_at) VALUES
      ($1,$3,'owner@test.invalid','fixture','Owner','owner',now()),($2,$3,'member@test.invalid','fixture','Member','member',now()),
      ($4,$5,'foreign@test.invalid','fixture','Foreign','owner',now())`,
      [ownerId, memberId, orgId, owner2, org2],
    );
    await db.pool.query('INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES($1,$3,$4),($2,$3,$4)', [
      a1,
      a2,
      orgId,
      ownerId,
    ]);
    await db.pool.query(
      "INSERT INTO app_settings(id,org_id,setting_key,value_plain,updated_at) VALUES($1,$2,'ai_openai_api_key','local-fixture',now())",
      [randomUUID(), orgId],
    );
    app = Fastify();
    await app.register(jwt, { secret: randomUUID() });
    await app.register(multipart);
    const { registerCatalogRoutes } = await import('../src/modules/chatbot/catalog/routes.js');
    await app.register(registerCatalogRoutes);
    if (options.bots)
      await app.register((await import('../src/modules/chatbot/routes.js')).registerBotRoutes);
    const { prisma } = await import('../src/shared/database/prisma-client.js');
    disconnect = () => prisma.$disconnect();
  }, 240_000);
  afterAll(async () => {
    try {
      await app?.close();
      await disconnect?.();
    } finally {
      await db?.close();
      vi.unstubAllEnvs();
    }
  });
  return {
    pool: () => db.pool,
    org: () => orgId,
    account: (index = 1) => (index === 1 ? a1 : a2),
    async call(method: HTTPMethods, path: string, body?: object, who = 'owner') {
      const id = who === 'foreign' ? owner2 : who === 'member' ? memberId : ownerId;
      const token = await signFixtureAccess(app, db.pool, id, who === 'foreign' ? org2 : orgId);
      return app.inject({
        method,
        url: '/api/v1/chatbot' + path,
        headers: { authorization: 'Bearer ' + token },
        payload: body,
      });
    },
  };
}
