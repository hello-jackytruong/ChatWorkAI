import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import { Server } from 'socket.io';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from '../chatbot-db-fixture.js';

const frontendRequire = createRequire(new URL('../../../frontend/package.json', import.meta.url));

describe.runIf(process.env.AUTHORIZATION_REALTIME_DB_TEST === '1')('realtime nick authorization', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let app: FastifyInstance;
  let io: Server;
  let url: string;
  let disconnect: () => Promise<void>;
  let emitNickEvent: typeof import('../../src/shared/realtime/emit-scoped.js').emitNickEvent;
  let emitQrEvent: typeof import('../../src/shared/realtime/emit-scoped.js').emitQrEvent;
  const clients: Array<{ close: () => void }> = [];

  async function client(user: string, orgId: string, privacyCookie?: string, family = user) {
    const { io: connect } = frontendRequire('socket.io-client');
    const socket = connect(url, {
      auth: { token: app.jwt.sign({ id: user, orgId, role: 'admin', typ: 'access', tv: 0, sid: family, exp: Math.floor(Date.now() / 1000) + 60 }) },
      extraHeaders: privacyCookie ? { cookie: `priv_session=${privacyCookie}` } : {},
      forceNew: true,
      transports: ['websocket'],
      reconnection: false,
    });
    clients.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    return socket;
  }

  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url.replace('postgres@', 'fixture_realtime@'));
    vi.stubEnv('REDIS_URL', '');
    vi.stubEnv('RLS_SET_CONFIG', 'true');
    vi.stubEnv('TENANT_GUARD_MODE', 'enforce');
    await db.pool.query(`
      CREATE ROLE fixture_realtime LOGIN NOSUPERUSER NOBYPASSRLS;
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO fixture_realtime;
      INSERT INTO organizations(id,name,updated_at) VALUES
        ('org1','Fixture 1',now()),('org2','Fixture 2',now());
      INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES
        ('inbox','org1','Fixture Inbox','{"conversation":{"access":true}}',now());
      INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,updated_at) VALUES
        ('nick-owner','org1','fixture','Nick owner','member','inbox',now()),
        ('reader','org1','fixture','Reader','member','inbox',now()),
        ('manager','org1','fixture','Manager','admin',NULL,now()),
        ('external','org2','fixture','External','member',NULL,now());
      INSERT INTO refresh_tokens(id,user_id,token_hash,family_id,expires_at)
        SELECT id,id,id,id,now()+interval '1 hour' FROM users;
      INSERT INTO refresh_tokens(id,user_id,token_hash,family_id,expires_at)
        VALUES ('owner-other-device','nick-owner','owner-other-device','owner-other-device',now()+interval '1 hour');
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES
        ('ordinary','org1','nick-owner','sub'),('ungranted','org1','nick-owner','sub'),
        ('private','org1','nick-owner','main');
      INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission)
        VALUES ('read','ordinary','reader','read'),('manager-private','private','manager','admin');
      INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id)
        VALUES ('ordinary-thread','org1','ordinary','fixture-thread');
      INSERT INTO user_privacy_sessions(id,user_id,session_token,expires_at)
        VALUES ('unlock','nick-owner','fixture-cookie',now()+interval '1 hour');
    `);
    await db.pool.query(await readFile(new URL('../../prisma/rls/tenant-rls.sql', import.meta.url), 'utf8'));
    app = Fastify();
    await app.register(jwt, { secret: randomUUID() });
    io = new Server(app.server);
    const { registerSocketAuth } = await import('../../src/shared/realtime/socket-auth.js');
    registerSocketAuth(io, app);
    const { registerZaloSocketHandlers } = await import('../../src/modules/zalo/zalo-socket.js');
    registerZaloSocketHandlers(io);
    ({ emitNickEvent, emitQrEvent } = await import('../../src/shared/realtime/emit-scoped.js'));
    const { prisma } = await import('../../src/shared/database/prisma-client.js');
    disconnect = () => prisma.$disconnect();
    url = await app.listen({ host: '127.0.0.1', port: 0 });
  }, 240_000);

  afterAll(async () => {
    try {
      for (const socket of clients) socket.close();
      await io?.close();
      await app?.close();
      await disconnect?.();
    } finally {
      await db?.close();
      vi.unstubAllEnvs();
    }
  });

  async function drain(...sockets: Array<Awaited<ReturnType<typeof client>>>) {
    const received = Promise.all(sockets.map(socket => new Promise<void>(resolve => socket.once('test:drain', resolve))));
    io.emit('test:drain');
    await received;
  }

  it('delivers content and metadata to the owner or current ACL readers', async () => {
    const owner = await client('nick-owner', 'org1');
    const reader = await client('reader', 'org1');
    const admin = await client('manager', 'org1');
    const external = await client('external', 'org2');
    const peers = [owner, reader, admin, external];
    const messages = peers.map(socket => {
      const receive = vi.fn();
      socket.on('chat:message', receive);
      return receive;
    });
    const { emitChatMessage } = await import('../../src/shared/realtime/emit-chat.js');
    for (const accountId of ['ordinary', 'ungranted']) {
      await emitChatMessage({
        io, orgId: 'org1', accountId, conversationId: accountId,
        message: { content: 'Fixture message', attachments: [{ url: 'https://example.test/attachment' }] },
        ownerUserId: 'nick-owner', privacyMode: 'sub',
      });
    }
    await drain(...peers);
    expect(messages.map(fn => fn.mock.calls.map(([event]) => event.accountId))).toEqual([
      ['ordinary', 'ungranted'], ['ordinary'], [], [],
    ]);

    await db.pool.query("DELETE FROM zalo_account_access WHERE id='read'");
    const reactions = peers.map(socket => {
      const receive = vi.fn();
      socket.on('chat:reactions', receive);
      return receive;
    });
    await emitNickEvent(io, { orgId: 'org1', accountId: 'ordinary' }, 'chat:reactions', { messageId: 'fixture' });
    await drain(...peers);
    expect(reactions.map(fn => fn.mock.calls.length)).toEqual([1, 0, 0, 0]);
    reader.close();
    const reconnected = await client('reader', 'org1');
    const afterReconnect = vi.fn();
    reconnected.on('chat:message', afterReconnect);
    await drain(reconnected);
    expect(afterReconnect).not.toHaveBeenCalled();
    reconnected.close();
    for (const socket of peers) socket.close();
  });

  it('checks the privacy session for that connection again at delivery', async () => {
    const unlocked = await client('nick-owner', 'org1', 'fixture-cookie');
    const locked = await client('nick-owner', 'org1', undefined, 'owner-other-device');
    const admin = await client('manager', 'org1');
    const peers = [unlocked, locked, admin];
    const events = peers.map(socket => {
      const receive = vi.fn();
      socket.on('zalo:message-status', receive);
      return receive;
    });
    const target = { orgId: 'org1', accountId: 'private' };
    await emitNickEvent(io, target, 'zalo:message-status', { messageId: 'receipt' });
    await drain(...peers);
    expect(events.map(fn => fn.mock.calls.length)).toEqual([1, 0, 0]);

    await db.pool.query("UPDATE user_privacy_sessions SET last_activity_at=now()-interval '31 minutes' WHERE id='unlock'");
    await emitNickEvent(io, target, 'zalo:message-status', { messageId: 'later-receipt' });
    await drain(...peers);
    expect(events.map(fn => fn.mock.calls.length)).toEqual([1, 0, 0]);
    await db.pool.query("UPDATE user_privacy_sessions SET last_activity_at=now(),revoked_at=now() WHERE id='unlock'");
    await emitNickEvent(io, target, 'zalo:message-status', { messageId: 'last-receipt' });
    await drain(...peers);
    expect(events.map(fn => fn.mock.calls.length)).toEqual([1, 0, 0]);
    for (const socket of peers) socket.close();
  });

  it.each(['memory', 'redis'])('rechecks access when flushing buffered typing via %s', async mode => {
    const { eventBuffer } = await import('../../src/shared/event-buffer.js');
    const { closeRedis } = await import('../../src/shared/redis-client.js');
    let redisProcess: ReturnType<typeof spawn> | undefined;
    let redisClosed: Promise<unknown> | undefined;
    let directory: string | undefined;
    const owner = await client('nick-owner', 'org1');
    const reader = await client('reader', 'org1');
    try {
      if (mode === 'redis') {
        directory = await mkdtemp('/tmp/zcrm-realtime-');
        const path = join(directory, 'redis.sock');
        redisProcess = spawn('redis-server', [
          '--port', '0', '--unixsocket', path, '--unixsocketperm', '700', '--save', '', '--appendonly', 'no',
        ], { stdio: 'ignore' });
        redisClosed = once(redisProcess, 'exit');
        await vi.waitFor(() => promisify(execFile)('redis-cli', ['-s', path, 'PING']));
        process.env.REDIS_URL = path;
      }
      await db.pool.query(`
        INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission)
        VALUES ('buffer-read','ordinary','reader','read')
      `);
      await eventBuffer.start(io);
      const ownerTyping = vi.fn();
      const readerTyping = vi.fn();
      owner.on('chat:typing', ownerTyping);
      reader.on('chat:typing', readerTyping);

      await eventBuffer.recordTyping('ordinary-thread', 'nick-owner', 'Fixture Staff', 'org1');
      await vi.waitFor(() => expect(readerTyping).toHaveBeenCalled(), { timeout: 2500 });
      await db.pool.query("DELETE FROM zalo_account_access WHERE id='buffer-read'");
      await eventBuffer.recordTyping('ordinary-thread', 'nick-owner', 'Later typing', 'org1');
      await vi.waitFor(() => expect(ownerTyping).toHaveBeenCalledWith({
        conversationId: 'ordinary-thread', typers: [{ userId: 'nick-owner', userName: 'Later typing' }],
      }), { timeout: 2500 });
      await drain(owner, reader);
      expect(readerTyping).not.toHaveBeenCalledWith(expect.objectContaining({
        typers: expect.arrayContaining([expect.objectContaining({ userName: 'Later typing' })]),
      }));
    } finally {
      owner.close();
      reader.close();
      eventBuffer.stop();
      await closeRedis();
      process.env.REDIS_URL = '';
      if (redisProcess?.exitCode === null && redisProcess.signalCode === null) redisProcess.kill('SIGTERM');
      await redisClosed;
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }, 12_000);

  it('delivers QR to the current owner who subscribed', async () => {
    const owner = await client('nick-owner', 'org1');
    const otherDevice = await client('nick-owner', 'org1', undefined, 'owner-other-device');
    const admin = await client('manager', 'org1');
    const peers = [owner, otherDevice, admin];
    const scope = { orgId: 'org1', accountId: 'ordinary' };
    const received = peers.map(socket => {
      const listener = vi.fn();
      socket.on('zalo:qr', listener);
      return listener;
    });
    expect(await owner.timeout(2000).emitWithAck('zalo:subscribe', { accountId: scope.accountId })).toEqual({ ok: true });
    expect(await admin.timeout(2000).emitWithAck('zalo:subscribe', { accountId: scope.accountId })).toEqual({ ok: false });
    await emitQrEvent(io, scope, 'zalo:qr', { qrImage: 'fixture-qr' });
    await drain(...peers);
    expect(received.map(fn => fn.mock.calls.length)).toEqual([1, 0, 0]);
    await db.pool.query("UPDATE zalo_accounts SET owner_user_id='manager' WHERE id='ordinary'");
    await emitQrEvent(io, scope, 'zalo:qr', { qrImage: 'later-qr' });
    await drain(...peers);
    expect(received.map(fn => fn.mock.calls.length)).toEqual([1, 0, 0]);
    await db.pool.query("UPDATE zalo_accounts SET owner_user_id='nick-owner' WHERE id='ordinary'");
    for (const socket of peers) socket.close();
  });

  it('delivers events for eight nicks to the twelve authorized fixture sessions', async () => {
    await db.pool.query(`
      INSERT INTO users(id,org_id,password_hash,full_name,role,permission_group_id,updated_at)
        SELECT 'staff-'||n,'org1','fixture','Staff','member','inbox',now() FROM generate_series(1,12) n;
      INSERT INTO refresh_tokens(id,user_id,token_hash,family_id,expires_at)
        SELECT id,id,id,id,now()+interval '1 hour' FROM users WHERE id LIKE 'staff-%';
      INSERT INTO zalo_accounts(id,org_id,owner_user_id)
        SELECT 'fixture-nick-'||n,'org1','nick-owner' FROM generate_series(1,8) n;
      INSERT INTO zalo_account_access(id,zalo_account_id,user_id,permission)
        SELECT account.id||staff.id,account.id,staff.id,'read'
        FROM zalo_accounts account CROSS JOIN users staff
        WHERE account.id LIKE 'fixture-nick-%' AND staff.id LIKE 'staff-%';
    `);
    const peers = await Promise.all(Array.from({ length: 12 }, (_, index) => client(`staff-${index + 1}`, 'org1')));
    try {
      const received = peers.map(socket => {
        const listener = vi.fn();
        socket.on('chat:reactions', listener);
        return listener;
      });
      const start = performance.now();
      for (let index = 1; index <= 8; index++) {
        const accountId = `fixture-nick-${index}`;
        await emitNickEvent(io, { orgId: 'org1', accountId }, 'chat:reactions', { accountId });
        await drain(...peers);
      }
      console.info(`[realtime fixture] 8 nicks x 12 verified recipients in ${Math.round(performance.now() - start)} ms`);
      expect(received.every(listener => listener.mock.calls.length === 8)).toBe(true);
    } finally {
      for (const socket of peers) socket.close();
    }
  });
});
