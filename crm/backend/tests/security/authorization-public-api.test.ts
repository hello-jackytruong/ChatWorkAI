import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance, type HTTPMethods } from 'fastify';
import jwt from '@fastify/jwt';
import { createChatbotDb } from '../chatbot-db-fixture.js';

const transport = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => undefined),
  beforeExternalSend: vi.fn(async () => undefined),
  deliver: vi.fn(async () => ({ status: 'delivered' })),
}));
vi.mock('../../src/shared/utils/public-https-post.js', async (original) => ({
  ...await original<typeof import('../../src/shared/utils/public-https-post.js')>(), postPublicHttps: transport.deliver,
}));
vi.mock('../../src/modules/zalo/zalo-pool.js', () => ({
  zaloPool: { getApi: () => ({ sendMessage: transport.sendMessage }) },
}));
vi.mock('../../src/modules/chatbot/store.js', () => ({ beforeExternalSend: transport.beforeExternalSend }));

const ORG = 'integration-org';
const OTHER_ORG = 'separate-org';
const OWNER = 'integration-owner';
const WEBHOOK_EDITOR = 'webhook-editor';
const DELEGATE = 'integration-delegate';
const ROTATOR = 'integration-rotator';
const KEY_SETTINGS = '/api/v1/settings/api-key';
const PUBLIC = '/api/public';
const expiry = '2099-01-01T00:00:00Z';
const read = { name: 'Contact reader', scopes: ['contacts:read'], contactIds: ['contact-a'], expiresAt: expiry };

let db: Awaited<ReturnType<typeof createChatbotDb>>;
let prisma: typeof import('../../src/shared/database/prisma-client.js').prisma;
let app: FastifyInstance;

beforeAll(async () => {
  db = await createChatbotDb();
  await db.pool.query('CREATE ROLE fixture_public_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS');
  const grants = fileURLToPath(new URL('../../prisma/rls/tenant-runtime-role.sql', import.meta.url));
  await promisify(execFile)('psql', ['-v', 'ON_ERROR_STOP=1', '-v', 'runtime_role=fixture_public_api', '-f', grants, db.url]);
  await db.pool.query(await readFile(new URL('../../prisma/rls/tenant-rls.sql', import.meta.url), 'utf8'));
  vi.stubEnv('DATABASE_URL', db.url.replace('postgres@', 'fixture_public_api@'));
  vi.stubEnv('RLS_SET_CONFIG', 'true');
  vi.stubEnv('TENANT_GUARD_MODE', 'enforce');
  const database = await import('../../src/shared/database/prisma-client.js');
  prisma = database.prisma;
  const { runSystemQuery } = await import('../../src/shared/tenant/tenant-context.js');
  await runSystemQuery(async () => {
    await prisma.organization.createMany({ data: [
      { id: ORG, name: 'Integration organization' },
      { id: OTHER_ORG, name: 'Separate organization' },
    ] });
    await prisma.permissionGroup.createMany({ data: [
      { id: 'webhook-group', orgId: ORG, name: 'Webhook editor', grants: { webhook: { access: true, create: true, edit: true } } },
      { id: 'delegate-group', orgId: ORG, name: 'Delegate', grants: { contact: { access: true, edit: true } } },
      { id: 'rotator-group', orgId: ORG, name: 'Credential metadata', grants: { public_api: { access: true, edit: true } } },
    ] });
    await prisma.user.createMany({ data: [
      { id: OWNER, orgId: ORG, role: 'owner' },
      { id: WEBHOOK_EDITOR, orgId: ORG, role: 'member', permissionGroupId: 'webhook-group' },
      { id: DELEGATE, orgId: ORG, role: 'member', permissionGroupId: 'delegate-group' },
      { id: ROTATOR, orgId: ORG, role: 'member', permissionGroupId: 'rotator-group' },
      { id: 'other-owner', orgId: OTHER_ORG, role: 'owner' },
    ].map((user) => ({ ...user, fullName: user.id, passwordHash: 'fixture' })) });
    await prisma.refreshToken.createMany({ data: [OWNER, WEBHOOK_EDITOR, ROTATOR, 'other-owner'].map((userId) => ({
      userId, tokenHash: `fixture-hash-${userId}`, familyId: `fixture-session-${userId}`,
      expiresAt: new Date(expiry), tokenVersion: 0,
    })) });
    await prisma.zaloAccount.createMany({ data: [
      { id: 'nick-a', orgId: ORG, ownerUserId: OWNER, status: 'connected' },
      { id: 'nick-b', orgId: ORG, ownerUserId: OWNER, status: 'connected' },
      { id: 'nick-private', orgId: ORG, ownerUserId: OWNER, status: 'connected', privacyMode: 'main' },
      { id: 'nick-other', orgId: OTHER_ORG, ownerUserId: 'other-owner', status: 'connected' },
    ] });
    await prisma.contact.createMany({ data: [
      { id: 'contact-a', orgId: ORG, fullName: 'Approved contact' },
      { id: 'contact-b', orgId: ORG, fullName: 'Other contact' },
      { id: 'contact-private', orgId: ORG, fullName: 'Private group' },
      { id: 'contact-other', orgId: OTHER_ORG, fullName: 'Other org contact' },
    ] });
    await prisma.contactAccess.create({ data: { orgId: ORG, contactId: 'contact-a', userId: DELEGATE, role: 'collaborator' } });
    const conversations = [
      { id: 'conversation-a', orgId: ORG, zaloAccountId: 'nick-a', contactId: 'contact-a', externalThreadId: 'thread-a' },
      { id: 'conversation-b', orgId: ORG, zaloAccountId: 'nick-b', contactId: 'contact-b', externalThreadId: 'thread-b' },
      { id: 'conversation-private', orgId: ORG, zaloAccountId: 'nick-private', contactId: 'contact-private', externalThreadId: 'thread-private' },
      { id: 'conversation-other', orgId: OTHER_ORG, zaloAccountId: 'nick-other', contactId: 'contact-other', externalThreadId: 'thread-other' },
    ];
    await prisma.conversation.createMany({ data: conversations });
    await prisma.message.createMany({ data: conversations.map(({ id }) => ({
      id: `message-${id}`, conversationId: id, senderType: 'contact', sentAt: new Date(), content: `Fixture ${id}`,
    })) });
    await prisma.appointment.createMany({ data: [
      { id: 'appointment-a', orgId: ORG, contactId: 'contact-a' },
      { id: 'appointment-b', orgId: ORG, contactId: 'contact-a' },
    ].map((appointment) => ({ ...appointment, appointmentDate: new Date() })) });
  });
  const { publicApiRoutes } = await import('../../src/modules/api/public-api-routes.js');
  const { webhookSettingsRoutes } = await import('../../src/modules/api/webhook-settings-routes.js');
  app = Fastify();
  await app.register(jwt, { secret: 'public-api-authorization-test-only' });
  await app.register(publicApiRoutes);
  await app.register(webhookSettingsRoutes);
  await app.ready();
}, 180_000);

afterAll(async () => {
  try {
    await app?.close();
    await prisma?.$disconnect();
  } finally {
    await db?.close();
    vi.unstubAllEnvs();
  }
});

function settings(method: HTTPMethods, path = KEY_SETTINGS, payload?: object, userId = OWNER, orgId = ORG) {
  const authorization = `Bearer ${app.jwt.sign({
    id: userId, orgId, email: '', role: [OWNER, 'other-owner'].includes(userId) ? 'owner' : 'member',
    typ: 'access', tv: 0, sid: `fixture-session-${userId}`,
  })}`;
  return app.inject({ method, url: path, payload, headers: { authorization } });
}

function useKey(key: string, method: HTTPMethods, path: string, payload?: object) {
  return app.inject({ method, url: `${PUBLIC}${path}`, payload, headers: { 'x-api-key': key } });
}

async function issue(payload: object = read) {
  const response = await settings('POST', `${KEY_SETTINGS}/generate`, payload);
  expect(response.statusCode).toBe(201);
  return response.json<{ key: string; credential: { id: string; fingerprint: string } }>();
}

describe('scoped Public API credentials', () => {
  it('issues a named credential and reads only approved contact records', async () => {
    expect((await settings('GET')).json()).toEqual({ credentials: [], hasLegacyKey: false });
    const issued = await issue();
    expect(issued.key).toMatch(/^zcrm_/);
    const list = await useKey(issued.key, 'GET', '/contacts');
    expect(list.statusCode).toBe(200);
    expect(list.json().contacts.map((contact: { id: string }) => contact.id)).toEqual(['contact-a']);
    expect((await useKey(issued.key, 'GET', '/contacts/contact-a')).statusCode).toBe(200);
  });

  it('keeps webhook editing available without granting API credential management', async () => {
    expect((await settings('GET', '/api/v1/settings/webhook', undefined, WEBHOOK_EDITOR)).statusCode).toBe(200);
    const before = await db.pool.query('SELECT count(*)::int AS total FROM public_api_credentials');
    expect((await settings('POST', `${KEY_SETTINGS}/generate`, read, WEBHOOK_EDITOR)).statusCode).toBe(403);
    expect((await settings('GET', KEY_SETTINGS, undefined, WEBHOOK_EDITOR)).statusCode).toBe(403);
    expect((await db.pool.query('SELECT count(*)::int AS total FROM public_api_credentials')).rows).toEqual(before.rows);
  });

  it('separates read, edit and create grants and checks contact scope on writes', async () => {
    const reader = await issue();
    const writer = await issue({ ...read, name: 'Contact writer', scopes: ['contacts:edit', 'contacts:create'] });
    expect((await useKey(reader.key, 'PUT', '/contacts/contact-a', { fullName: 'Denied rename' })).statusCode).toBe(403);
    expect((await useKey(reader.key, 'GET', '/contacts/contact-other')).statusCode).toBe(404);
    expect((await useKey(writer.key, 'GET', '/contacts')).statusCode).toBe(403);
    expect((await useKey(writer.key, 'PUT', '/contacts/contact-b', { fullName: 'Denied rename' })).statusCode).toBe(404);
    expect((await db.pool.query("SELECT full_name FROM contacts WHERE id IN ('contact-a','contact-b') ORDER BY id")).rows)
      .toEqual([{ full_name: 'Approved contact' }, { full_name: 'Other contact' }]);
    expect((await useKey(writer.key, 'PUT', '/contacts/contact-a', { phone: '090 000 0000' })).statusCode).toBe(200);
    expect((await db.pool.query("SELECT phone_normalized FROM contacts WHERE id = 'contact-a'")).rows)
      .toEqual([{ phone_normalized: '84900000000' }]);
    expect((await useKey(writer.key, 'POST', '/contacts', { fullName: 'New scoped lead' })).statusCode).toBe(201);
  });

  it('matches both nick and conversation, only sends over the approved transport and closes on privacy changes', async () => {
    const issued = await issue({
      name: 'Conversation integration', scopes: ['conversations:read', 'messages:read', 'messages:send'],
      contactIds: ['contact-a'], conversationIds: ['conversation-a'], zaloAccountIds: ['nick-a'], expiresAt: expiry,
    });
    const list = await useKey(issued.key, 'GET', '/conversations');
    expect(list.json().conversations.map((conversation: { id: string }) => conversation.id)).toEqual(['conversation-a']);
    expect((await useKey(issued.key, 'GET', '/conversations/conversation-a/messages')).json().messages).toHaveLength(1);
    expect((await useKey(issued.key, 'GET', '/conversations/conversation-private/messages')).statusCode).toBe(404);
    expect((await useKey(issued.key, 'GET', '/conversations/conversation-other/messages')).statusCode).toBe(404);
    const send = { zaloAccountId: 'nick-a', threadId: 'thread-a', content: 'Fixture reply' };
    expect((await useKey(issued.key, 'POST', '/messages/send', { ...send, threadId: 'thread-b' })).statusCode).toBe(404);
    expect((await useKey(issued.key, 'POST', '/messages/send', { ...send, threadType: 'group' })).statusCode).toBe(404);
    expect(transport.sendMessage).not.toHaveBeenCalled();
    expect(transport.beforeExternalSend).not.toHaveBeenCalled();
    expect((await useKey(issued.key, 'POST', '/messages/send', send)).statusCode).toBe(200);
    expect(transport.sendMessage).toHaveBeenCalledOnce();
    expect(transport.sendMessage).toHaveBeenCalledWith('Fixture reply', 'thread-a', 0);
    await db.pool.query("UPDATE zalo_accounts SET privacy_mode = 'main' WHERE id = 'nick-a'");
    try {
      expect((await useKey(issued.key, 'GET', '/conversations')).json().conversations).toEqual([]);
      expect((await useKey(issued.key, 'GET', '/conversations/conversation-a/messages')).statusCode).toBe(404);
      expect((await useKey(issued.key, 'POST', '/messages/send', send)).statusCode).toBe(404);
      expect(transport.sendMessage).toHaveBeenCalledOnce();
      expect(transport.beforeExternalSend).toHaveBeenCalledOnce();
    } finally {
      await db.pool.query("UPDATE zalo_accounts SET privacy_mode = 'sub' WHERE id = 'nick-a'");
    }
  });

  it('checks appointments against their approved IDs and creates only for approved contacts', async () => {
    const issued = await issue({
      ...read, name: 'Scheduling integration', scopes: ['contacts:read', 'appointments:read', 'appointments:create'],
      appointmentIds: ['appointment-a'],
    });
    const list = await useKey(issued.key, 'GET', '/appointments');
    expect(list.json().appointments.map((appointment: { id: string }) => appointment.id)).toEqual(['appointment-a']);
    const detail = await useKey(issued.key, 'GET', '/contacts/contact-a');
    expect(detail.json().appointments.map((appointment: { id: string }) => appointment.id)).toEqual(['appointment-a']);
    const before = await db.pool.query('SELECT count(*)::int AS total FROM appointments');
    const draft = { appointmentDate: '2099-01-01T12:00:00Z' };
    expect((await useKey(issued.key, 'POST', '/appointments', { ...draft, contactId: 'contact-b' })).statusCode).toBe(404);
    expect((await db.pool.query('SELECT count(*)::int AS total FROM appointments')).rows).toEqual(before.rows);
    expect((await useKey(issued.key, 'POST', '/appointments', { ...draft, contactId: 'contact-a' })).statusCode).toBe(201);
  });

  it('intersects the integration with current delegated access and checks private/foreign records at issue', async () => {
    const { key } = await issue({ ...read, delegatedUserId: DELEGATE });
    expect((await useKey(key, 'GET', '/contacts/contact-a')).statusCode).toBe(200);
    const permitted = await db.pool.query("SELECT grants FROM permission_groups WHERE id = 'delegate-group'");
    await db.pool.query("UPDATE permission_groups SET grants = '{}' WHERE id = 'delegate-group'");
    try {
      expect((await useKey(key, 'GET', '/contacts/contact-a')).statusCode).toBe(403);
    } finally {
      await db.pool.query("UPDATE permission_groups SET grants = $1 WHERE id = 'delegate-group'", [permitted.rows[0].grants]);
    }
    await db.pool.query("UPDATE users SET is_active = false WHERE id = 'integration-delegate'");
    try {
      expect((await useKey(key, 'GET', '/contacts/contact-a')).statusCode).toBe(401);
    } finally {
      await db.pool.query("UPDATE users SET is_active = true WHERE id = 'integration-delegate'");
    }
    for (const contactId of ['contact-private', 'contact-other']) {
      expect((await settings('POST', `${KEY_SETTINGS}/generate`, { ...read, contactIds: [contactId] })).statusCode).toBe(400);
    }
  });

  it('stores only a digest, rotates and revokes a single credential, and records secret-free audit entries', async () => {
    const original = await issue();
    const independent = await issue({ ...read, name: 'Independent reader' });
    const stored = await db.pool.query('SELECT key_hash, fingerprint FROM public_api_credentials WHERE id = $1', [original.credential.id]);
    expect(stored.rows).toEqual([{
      key_hash: createHash('sha256').update(original.key).digest('hex'), fingerprint: original.credential.fingerprint,
    }]);
    const listed = await settings('GET');
    expect(listed.json().credentials).toContainEqual(expect.objectContaining({ id: original.credential.id }));
    expect(listed.body).not.toContain(original.key);
    expect(listed.body).not.toContain(stored.rows[0].key_hash);
    const rotatePath = `${KEY_SETTINGS}/${original.credential.id}/rotate`;
    expect((await settings('POST', rotatePath, undefined, 'other-owner', OTHER_ORG)).statusCode).toBe(404);
    expect((await settings('POST', rotatePath, undefined, ROTATOR)).statusCode).toBe(403);
    expect((await useKey(original.key, 'GET', '/contacts')).statusCode).toBe(200);
    const rotation = await settings('POST', rotatePath);
    expect(rotation.statusCode).toBe(200);
    expect(rotation.json().key).not.toBe(original.key);
    expect((await useKey(original.key, 'GET', '/contacts')).statusCode).toBe(401);
    expect((await useKey(rotation.json().key, 'GET', '/contacts')).statusCode).toBe(200);
    expect((await settings('DELETE', `${KEY_SETTINGS}/${original.credential.id}`)).statusCode).toBe(204);
    expect((await useKey(rotation.json().key, 'GET', '/contacts')).statusCode).toBe(401);
    expect((await useKey(independent.key, 'GET', '/contacts')).statusCode).toBe(200);
    const audit = await db.pool.query('SELECT action, details FROM activity_logs WHERE entity_id = $1 ORDER BY created_at', [original.credential.id]);
    expect(audit.rows.map((row) => row.action)).toEqual(['public_api.issue', 'public_api.rotate', 'public_api.revoke']);
    expect(JSON.stringify(audit.rows)).not.toContain(original.key);
    expect(JSON.stringify(audit.rows)).not.toContain(rotation.json().key);
    expect(JSON.stringify(audit.rows)).not.toContain(stored.rows[0].key_hash);
    await db.pool.query("UPDATE public_api_credentials SET expires_at = now() - interval '1 second' WHERE id = $1", [independent.credential.id]);
    expect((await useKey(independent.key, 'GET', '/contacts')).statusCode).toBe(401);
  });

  it('resolves a credential to its own organization', async () => {
    const response = await settings('POST', `${KEY_SETTINGS}/generate`, {
      ...read, contactIds: ['contact-other'],
    }, 'other-owner', OTHER_ORG);
    expect(response.statusCode).toBe(201);
    const { key, credential } = response.json();
    const list = await useKey(key, 'GET', '/contacts');
    expect(list.json().contacts.map((contact: { id: string }) => contact.id)).toEqual(['contact-other']);
    expect((await useKey(key, 'GET', '/contacts/contact-a')).statusCode).toBe(404);
    const { withTenant } = await import('../../src/shared/tenant/tenant-context.js');
    const readCredential = () => prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public_api_credentials WHERE id=${credential.id}
    `;
    expect(await withTenant(ORG, readCredential)).toEqual([]);
    expect(await withTenant(OTHER_ORG, readCredential)).toEqual([{ id: credential.id }]);
  });

  it('reports a legacy key only as migration metadata and accepts only scoped credentials', async () => {
    const legacyKey = `zcrm_${'e'.repeat(48)}`;
    await db.pool.query(
      "INSERT INTO app_settings (id, org_id, setting_key, value_plain, updated_at) VALUES ('legacy-fixture', $1, 'public_api_key', $2, now())",
      [ORG, legacyKey],
    );
    const listed = await settings('GET');
    expect(listed.json().hasLegacyKey).toBe(true);
    expect(listed.body).not.toContain(legacyKey);
    expect((await useKey(legacyKey, 'GET', '/contacts')).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `${PUBLIC}/contacts` })).statusCode).toBe(401);
    expect((await useKey('unused-fixture-key', 'GET', '/contacts')).statusCode).toBe(401);
  });

  it('delivers approved outbound events while suppressing nick events with private provenance', async () => {
    const save = await settings('PUT', '/api/v1/settings/webhook', { url: 'https://receiver.example.invalid/hooks', secret: 'fixture-secret' }, WEBHOOK_EDITOR);
    expect(save.statusCode).toBe(200);
    transport.deliver.mockClear();
    const { emitWebhook } = await import('../../src/modules/api/webhook-service.js');
    await emitWebhook(ORG, 'message.received', { conversationId: 'conversation-private', content: 'private fixture' });
    await emitWebhook(ORG, 'contact.created', { contactId: 'contact-private' }, 'nick-private');
    await emitWebhook(ORG, 'zalo.connected', { accountId: 'nick-private' });
    expect(transport.deliver).not.toHaveBeenCalled();
    await emitWebhook(ORG, 'message.received', { conversationId: 'conversation-a', content: 'allowed fixture' });
    await emitWebhook(ORG, 'webhook.test', { orgId: ORG });
    expect(transport.deliver).toHaveBeenCalledTimes(2);
  });
});
