import { createServer, type RequestListener } from 'node:http';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import fastifyJwt from '@fastify/jwt';
import Fastify, { type FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { describe, it, expect, vi, afterAll, beforeAll } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import type { RunInput } from '../src/modules/chatbot/engine/store.js';

const fixture = vi.hoisted(() => ({ redis: null as Redis | null }));
vi.mock('../src/shared/redis-client.js', () => ({ getRedis: async () => fixture.redis }));
describe.runIf(process.env.CHATBOT_DB_TEST === '1' && process.env.CHATBOT_REDIS_TEST === '1')(
  'run-scoped OAuth MCP over local HTTP',
  () => {
    let dir: string,
      redisProcess: ReturnType<typeof spawn>,
      db: Awaited<ReturnType<typeof createChatbotDb>>,
      crm: FastifyInstance;
    let orm: typeof import('../src/shared/database/prisma-client.js').prisma;
    let handler: RequestListener, grant: typeof import('../src/modules/chatbot/engine/mcp.js').openToolGrant;
    const server = createServer((req, res) => handler(req, res));
    const secret = randomBytes(32).toString('hex');
    const worker = {
      client_id: 'bot-test',
      client_secret: secret,
      token_endpoint_auth_method: 'client_secret_basic',
      grant_types: ['client_credentials'],
      response_types: [],
      redirect_uris: [],
      worker: { orgId: 'org', userId: 'owner', scopes: ['crm:write'], chatbot: true },
    };
    beforeAll(async () => {
      db = await createChatbotDb();
      vi.stubEnv('DATABASE_URL', db.url);
      vi.stubEnv('MCP_OAUTH_ENABLED', 'true');
      dir = await mkdtemp('/tmp/zcrm-chatbot-redis-');
      const socket = join(dir, 'redis.sock');
      redisProcess = spawn(
        'redis-server',
        ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      await new Promise<void>((resolve, reject) => {
        redisProcess.once('error', reject);
        redisProcess.once('exit', (code) => reject(Error('Redis exited ' + code)));
        redisProcess.stdout?.on('data', (msg) => {
          if (String(msg).includes('accept connections')) resolve();
        });
      });
      fixture.redis = new Redis(socket, { retryStrategy: () => null, lazyConnect: true });
      await fixture.redis.connect();
      await db.pool.query(`INSERT INTO organizations(id,name,updated_at) VALUES('org','Org',now());
      INSERT INTO users(id,org_id,password_hash,full_name,role,password_changed_at,updated_at) VALUES('owner','org','test','Test','owner',now(),now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES('acct','org','owner','sub');
      INSERT INTO contacts(id,org_id,full_name,updated_at) VALUES('person','org','Person',now());
      INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id,contact_id) VALUES('chat','org','acct','peer','person');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('acct','org','zalo_personal','acct','acct');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('agent','org','{}');
      INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,created_by,payload)
        VALUES('rev','org','agent',1,'owner','{"skillRevisionIds":[],"toolAllowlist":["add_contact_note"]}');
      UPDATE chatbot_assistants SET published_revision_id='rev' WHERE id='agent';
      INSERT INTO chatbot_bots(id,org_id,name,enabled,assistant_id,config,principal_id,mode) VALUES('bot','org','test',true,'agent','{}','owner','auto');
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('org','acct','bot');
      INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id,mode_override) VALUES('mapped','org','acct','peer','chat','draft');`);
      const { notesRoutes } = await import('../src/modules/contacts/notes-routes.js');
      orm = (await import('../src/shared/database/prisma-client.js')).prisma;
      crm = Fastify();
      await crm.register(fastifyJwt, { secret });
      await crm.register(notesRoutes);
      await crm.register((await import('../src/modules/chatbot/engine/routes.js')).registerEngineRoutes);
      const crmUrl = await crm.listen({ host: '127.0.0.1', port: 0 });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const issuer = 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
        resource = issuer + '/mcp';
      vi.stubEnv('MCP_OAUTH_ISSUER', issuer);
      vi.stubEnv('MCP_RESOURCE_URL', resource);
      vi.stubEnv('MCP_OAUTH_CLIENTS_JSON', JSON.stringify([worker]));
      vi.stubEnv('CHATBOT_ENABLED', undefined);
      vi.stubEnv('CHATBOT_LIVE_SEND_ENABLED', undefined);
      vi.stubEnv('CHATBOT_MCP_WRITES', undefined);
      const { createOAuthProvider } = await import('../src/modules/mcp-auth/provider.js');
      const { buildAccessPayload } = await import('../src/modules/auth/auth-service.js');
      const auth = createOAuthProvider({
        issuer,
        resource,
        clients: [worker as never],
        redis: fixture.redis,
        cookieKey: secret,
        jwks: {
          keys: [
            {
              ...generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' }),
              kid: 'fixture',
            },
          ],
        },
        authenticate: async () => {
          throw Error('worker only');
        },
        findIdentity: (id) => buildAccessPayload(id, { requirePasswordSetup: true }),
      });
      const { createRestExchange } = await import('../src/modules/mcp-auth/routes.js');
      const { restSecrets } = await import('../src/modules/mcp-auth/credential.js');
      const api = await import('../src/modules/chatbot/engine/mcp.js');
      grant = api.openToolGrant;
      const { createMcpHttpHandler } = await import('../../mcp/src/http.ts');
      const mcp = createMcpHttpHandler({
        issuer,
        resource,
        crmUrl,
        bridgeSecret: restSecrets.peer,
        exchange: createRestExchange(auth.exchange),
        chatbotGrant: api.resolveRunGrant,
      });
      handler = (req, res) => (req.url === '/mcp' ? mcp(req, res) : auth.handle(req, res));
    }, 180000);
    afterAll(async () => {
      if (server.listening) await new Promise<void>((r) => server.close(() => r()));
      await crm?.close();
      await orm?.$disconnect();
      await db?.close();
      try {
        await fixture.redis?.quit();
      } finally {
        if (redisProcess?.pid && redisProcess.exitCode === null) {
          const end = once(redisProcess, 'exit');
          redisProcess.kill('SIGTERM');
          await end;
        }
        if (dir) await rm(dir, { recursive: true, force: true });
      }
      vi.unstubAllEnvs();
    });
    it('only exposes mapped tools, binds CRM contact, rechecks authorization and records at most one mutation', async () => {
      let authorized = true;
      const base: RunInput = {
        orgId: 'org',
        principalId: 'owner',
        assistantId: 'agent',
        revisionId: 'rev',
        botId: 'bot',
        botRevision: 1,
        accountId: 'acct',
        threadId: 'chat',
        kind: 'customer',
        permission: 'full',
        mode: 'auto',
        recheck: async () => authorized,
      };
      const claims = ['add_contact_note', 'create_appointment', 'send_message'];
      const { startRun } = await import('../src/modules/chatbot/engine/store.js');
      const proposed = { ...base, mode: 'draft' as const };
      const draftGrant = await grant(proposed, (await startRun(proposed)).id, claims);
      expect(draftGrant?.tools).toEqual(['add_contact_note']);
      expect(await draftGrant!.call('add_contact_note', { body: 'draft only' })).toMatchObject({
        status: 'proposed',
      });
      draftGrant!.close();
      expect(await crmNoteCount()).toBe(0);
      const run = await startRun(base);
      const live = await grant(base, run.id, claims);
      await expect(
        live!.call('add_contact_note', { body: 'wrong target', contactId: 'other' }),
      ).rejects.toThrow();
      vi.stubEnv('CHATBOT_MCP_WRITES', 'false');
      try {
        await expect(live!.call('add_contact_note', { body: 'writes disabled' })).rejects.toThrow();
        expect(await crmNoteCount()).toBe(0);
      } finally {
        vi.stubEnv('CHATBOT_MCP_WRITES', undefined);
      }
      expect(await live!.call('add_contact_note', { body: 'confirmed' })).toMatchObject({ status: 'ok' });
      expect(await crmNoteCount()).toBe(1);
      await expect(live!.call('add_contact_note', { body: 'duplicate' })).rejects.toThrow();
      authorized = false;
      await expect(live!.call('add_contact_note', { body: 'revoked' })).rejects.toThrow();
      expect(await crmNoteCount()).toBe(1);
      expect(await grant({ ...base, kind: 'replay' }, run.id, claims)).toBeNull();
      live!.close();
    });
    it('requires separate approval of the exact proposed action and only performs it once', async () => {
      const base: RunInput = {
        orgId: 'org',
        principalId: 'owner',
        assistantId: 'agent',
        revisionId: 'rev',
        botId: 'bot',
        botRevision: 1,
        accountId: 'acct',
        threadId: 'chat',
        kind: 'customer',
        permission: 'full',
        mode: 'draft',
        recheck: async () => true,
      };
      const { startRun, finishRun } = await import('../src/modules/chatbot/engine/store.js');
      const run = await startRun(base),
        g = await grant(base, run.id, ['add_contact_note']);
      const proposal = await g!.call('add_contact_note', { body: 'specific action' });
      g!.close();
      await finishRun('org', run.id, 'reply', 'generated', 'Draft');
      await db.pool.query(
        `INSERT INTO chatbot_drafts(id,org_id,thread_id,account_id,conversation_id,bot_id,run_id,original_text,text,message_ids,epoch,bot_revision)
      VALUES('dr','org','mapped','acct','chat','bot',$1,'draft','draft','{}',0,1)`,
        [run.id],
      );
      const token = crm.jwt.sign({ id: 'owner', orgId: 'org', role: 'owner', typ: 'access' });
      const send = (text: string, mcp = false) =>
        crm.inject({
          method: 'POST',
          url: '/api/v1/chatbot/runs/' + run.id + '/operations/' + proposal.operationId + '/approve',
          headers: { authorization: 'Bearer ' + token, ...(mcp ? { 'x-zalocrm-mcp-client': 'stdio' } : {}) },
          payload: { confirm: true, expected: { body: text } },
        });
      const before = await crmNoteCount();
      expect((await send('modified')).statusCode).toBe(409);
      vi.stubEnv('CHATBOT_MCP_WRITES', 'false');
      try {
        expect((await send('specific action')).statusCode).toBe(409);
        expect(await crmNoteCount()).toBe(before);
      } finally {
        vi.stubEnv('CHATBOT_MCP_WRITES', undefined);
      }
      const approved = await send('specific action', true);
      expect(approved.json(), approved.body).toMatchObject({ status: 'ok' });
      expect((await send('specific action')).statusCode).toBe(409);
      expect(await crmNoteCount()).toBe(before + 1);
    });
    async function crmNoteCount() {
      return (await db.pool.query("SELECT count(*)::int n FROM notes WHERE contact_id='person'")).rows[0].n;
    }
  },
);

vi.mock('../src/modules/ai/providers/provider-http.js', async importOriginal => {
  const { mockChatbotProviderHttp } = await import('./chatbot-db-fixture.js');
  return mockChatbotProviderHttp(await importOriginal<typeof import('../src/modules/ai/providers/provider-http.js')>());
});
