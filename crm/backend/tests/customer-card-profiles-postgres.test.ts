import { randomUUID } from 'node:crypto';
import Fastify, { type HTTPMethods } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { signFixtureAccess } from './auth-session-fixture.js';

const profiles = '/api/v1/customer-profiles';
const products = '/api/v1/card-products';
const orgId = randomUUID();
const otherOrg = randomUUID();
const owner = randomUUID();
const otherOwner = randomUUID();
const member = randomUUID();
const reader = randomUUID();
const denied = randomUUID();

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('customer card profiles on isolated PostgreSQL', () => {
  const app = Fastify({ ajv: { customOptions: { removeAdditional: true } } });
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let prisma: typeof import('../src/shared/database/prisma-client.js').prisma;
  const tokens = new Map<string, string>();
  const request = (method: HTTPMethods, url: string, payload?: object, actor = owner) =>
    app.inject({ method, url, payload, headers: { authorization: 'Bearer ' + tokens.get(actor) } });

  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    ({ prisma } = await import('../src/shared/database/prisma-client.js'));
    const { customerProfileRoutes } = await import('../src/modules/customer-profiles/customer-profile-routes.js');
    const { contactRoutes } = await import('../src/modules/contacts/contact-routes.js');
    await app.register(fastifyJwt, { secret: 'customer-card-fixture-only' });
    await app.register(customerProfileRoutes);
    await app.register(contactRoutes);
    await prisma.organization.createMany({ data: [{ id: orgId, name: 'CRM profiles' }, { id: otherOrg, name: 'Other workspace' }] });
    const editorGroup = await prisma.permissionGroup.create({ data: { orgId, name: 'Profile editors', grants: { contact: { access: true, edit: true, create: true } } } });
    const readerGroup = await prisma.permissionGroup.create({ data: { orgId, name: 'Profile readers', grants: { contact: { access: true } } } });
    for (const [id, company, role, permissionGroupId] of [
      [owner, orgId, 'owner', null], [otherOwner, otherOrg, 'owner', null],
      [member, orgId, 'member', editorGroup.id], [reader, orgId, 'member', readerGroup.id], [denied, orgId, 'member', null],
    ] as const) {
      await prisma.user.create({ data: { id, orgId: company, fullName: role, email: id + '@example.test', passwordHash: 'fixture', role, permissionGroupId } });
      tokens.set(id, await signFixtureAccess(app, db.pool, id, company));
    }
  }, 120_000);

  afterAll(async () => {
    try {
      await app.close();
      await prisma?.$disconnect();
    } finally {
      await db?.close();
      vi.unstubAllEnvs();
    }
  });

  it('tracks multiple cards on a contact and computes deadlines only from issuance', async () => {
    const first = await request('POST', profiles, { fullName: 'Hai thẻ', phone: '0902220992' });
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json()).toMatchObject({ cardStatus: null, spendDueOn: null, cancelDueOn: null });
    const second = await request('POST', profiles, { fullName: 'Hai thẻ', phone: '+84902220992',
      issuedOn: '2026-08-31', note: 'Nhắc trước 3 ngày' });
    expect(second.statusCode, second.body).toBe(201);
    expect(second.json()).toMatchObject({ contact: { id: first.json().contact.id }, cardStatus: 'ISSUED',
      spendDueOn: '2026-09-28', cancelDueOn: '2027-02-28', note: 'Nhắc trước 3 ngày' });
    const path = profiles + '/' + second.json().id;
    expect((await request('PATCH', path, { cardStatus: 'SPENT' })).json().cardStatus).toBe('SPENT');
    expect((await request('PATCH', path, { issuedOn: '2026-09-01' })).json()).toMatchObject({
      cardStatus: 'SPENT', spendDueOn: '2026-09-29', cancelDueOn: '2027-03-01',
    });
    const filtered = await request('POST', profiles + '/search', {
      q: '0902220992', cardStatus: 'SPENT', dateField: 'cancelDueOn', from: '2027-03-01', to: '2027-03-01',
    });
    expect(filtered.json()).toMatchObject({ total: 1, cardCounts: { SPENT: 1 } });
    expect((await request('PATCH', path, { issuedOn: null, cardStatus: null })).json()).toMatchObject({
      cardStatus: null, spendDueOn: null, cancelDueOn: null,
    });
  });

  it('rejects retired API fields and never includes them on a card', async () => {
    const created = await request('POST', profiles, { fullName: 'Hồ sơ mới', phone: '0902220991', issuedOn: '2026-12-05' });
    expect(created.statusCode, created.body).toBe(201);
    for (const field of ['approvedOn', 'activatedOn', 'spendingStatus', 'company', 'cccdLast6', 'creditLimit']) {
      expect(created.json()).not.toHaveProperty(field);
    }
    const id = created.json().id;
    expect((await request('PATCH', profiles + '/' + id, { approvedOn: '2026-12-05' })).statusCode).toBe(400);
    expect((await request('PATCH', profiles + '/' + id, { confirm: true })).statusCode).toBe(400);
    expect((await request('POST', profiles + '/search', { cccdLast6: '001234' })).statusCode).toBe(400);
    expect((await request('POST', products, { name: 'Cấu hình cũ', activationDays: 30 })).statusCode).toBe(400);
  });

  it('creates with only name and phone, derives issuance deadlines, and rejects private/invalid input', async () => {
    const created = await request('POST', profiles, { fullName: 'First Test', phone: '090 222 0001' });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.json()).toMatchObject({
      contact: { fullName: 'First Test', phone: '090 222 0001' },
      cardStatus: null, spendDueOn: null, cancelDueOn: null,
    });
    expect(await prisma.contact.findUnique({ where: { id: created.json().contact.id }, select: { assignedUserId: true } })).toEqual({ assignedUserId: owner });
    const patched = await request('PATCH', profiles + '/' + created.json().id, { issuedOn: '2026-12-03' });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json()).toMatchObject({ cardStatus: 'ISSUED', spendDueOn: '2026-12-31', cancelDueOn: '2027-06-03' });
    expect((await request('POST', profiles, { fullName: 'Invalid', phone: '0902220002', cccdLast6: '000000000000' })).statusCode).toBe(400);
    expect((await request('POST', profiles, { fullName: 'Invalid', phone: '0902220002', cccd: '000000000000' })).statusCode).toBe(400);
    expect((await request('PATCH', profiles + '/' + created.json().id, { fullName: 'Not permitted' })).statusCode).toBe(400);
    expect((await request('POST', profiles + '/search', { cccdLast6: '000000000000' })).statusCode).toBe(400);
    expect((await request('GET', profiles + '?cccdLast6=001234')).statusCode).toBe(400);
    expect((await request('GET', profiles + '?q=0902220001')).statusCode).toBe(400);
    expect((await request('POST', profiles, { fullName: 'Invalid', phone: '0902220002', issuedOn: '2026-02-31' })).statusCode).toBe(400);
  });

  it('creates separate cards for concurrent requests while preserving the linked Contact and audit', async () => {
    const existing = await prisma.contact.create({ data: { orgId, fullName: 'Canonical Test', phone: '0902220010', email: 'canonical@example.test' } });
    const responses = await Promise.all([
      request('POST', profiles, { fullName: 'Input One', phone: '0902220010', note: 'Nhắc khách' }),
      request('POST', profiles, { fullName: 'Input Two', phone: '+84 902220010', contactId: existing.id, note: 'Nhắc khách' }),
    ]);
    expect(responses.map(response => response.statusCode)).toEqual([201, 201]);
    const [created, second] = responses.map(response => response.json());
    expect(second.id).not.toBe(created.id);
    expect(second.contact.id).toBe(created.contact.id);
    expect(created.contact).toEqual({ id: existing.id, fullName: 'Canonical Test', phone: '0902220010' });
    expect(await prisma.contact.count({ where: { orgId, phoneNormalized: '84902220010' } })).toBe(1);
    const log = await prisma.activityLog.findMany({ where: { orgId, entityType: 'contact', entityId: existing.id, action: 'customer_card_profile_created' } });
    expect(log).toHaveLength(2);
    expect(JSON.stringify(log.map(entry => entry.details))).not.toMatch(/001234|0902220010|canonical@example.test/);
    expect((await request('POST', profiles, { fullName: 'Mismatch', phone: '0902220011', contactId: existing.id })).statusCode).toBe(409);
    const renamed = await request('PUT', '/api/v1/contacts/' + existing.id, { fullName: 'Renamed Fixture', crmName: 'Alias Fixture' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect((await request('POST', profiles + '/search', { q: '0902220010' })).json().items[0].contact.fullName).toBe('Renamed Fixture');
    expect((await request('POST', profiles + '/search', { q: 'alias fixture' })).json().items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: created.id }), expect.objectContaining({ id: second.id })]));
    expect((await request('POST', profiles + '/search', { q: '090\u00a0222\u00a00010' })).json().total).toBe(2);
    const newNumber = await request('PUT', '/api/v1/contacts/' + existing.id, { phone: '+84902220011' });
    expect(newNumber.statusCode, newNumber.body).toBe(200);
    expect((await request('POST', profiles + '/search', { q: '0902220011' })).json().items.map((item: { id: string }) => item.id)).toContain(created.id);
    expect((await request('POST', profiles + '/search', { q: '0902220010' })).json().items).toHaveLength(0);
  });

  it('matches the formatted raw phone of a legacy Contact and refuses ambiguous legacy matches', async () => {
    const legacyId = randomUUID();
    const legacyDuplicate = randomUUID();
    await db.pool.query(
      'INSERT INTO contacts (id, org_id, full_name, phone, updated_at) VALUES ($1, $2, $3, $4, now())',
      [legacyId, orgId, 'Legacy Name', '090 222 0090'],
    );
    const attached = await request('POST', profiles, { fullName: 'Different Input', phone: '+84902220090' });
    expect(attached.statusCode, attached.body).toBe(201);
    expect(attached.json().contact).toMatchObject({ id: legacyId, fullName: 'Legacy Name', phone: '090 222 0090' });
    expect(await prisma.contact.findUnique({ where: { id: legacyId }, select: { phoneNormalized: true } })).toEqual({ phoneNormalized: '84902220090' });
    const nameless = await prisma.contact.create({ data: { orgId, phone: '0902220092', email: 'existing@example.test' } });
    const named = await request('POST', profiles, {
      fullName: 'Filled Name', phone: '+84902220092', contactId: nameless.id,
    });
    expect(named.statusCode, named.body).toBe(201);
    expect(named.json().contact).toMatchObject({ id: nameless.id, fullName: 'Filled Name' });
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: nameless.id } })).email).toBe('existing@example.test');
    await db.pool.query(
      'INSERT INTO contacts (id, org_id, full_name, phone, updated_at) VALUES ($1, $2, $3, $4, now()), ($5, $2, $3, $6, now())',
      [legacyDuplicate, orgId, 'Ambiguous Name', '090 222 0091', randomUUID(), '902 220 091'],
    );
    const result = await request('POST', profiles, { fullName: 'Ambiguous Input', phone: '+84902220091' });
    expect(result.statusCode, result.body).toBe(409);
    expect(result.json()).not.toHaveProperty('existingProfileId');
    expect(await prisma.contact.count({ where: { orgId, phoneNormalized: '84902220091' } })).toBe(0);
  });

  it('adds one new Contact and two card profiles for concurrent normalized-phone creation', async () => {
    const responses = await Promise.all([
      request('POST', profiles, { fullName: 'Concurrent One', phone: '0902220020' }),
      request('POST', profiles, { fullName: 'Concurrent Two', phone: '+84 902220020' }),
    ]);
    expect(responses.map(response => response.statusCode)).toEqual([201, 201]);
    const [created, second] = responses.map(response => response.json());
    expect(second.id).not.toBe(created.id);
    expect(second.contact.id).toBe(created.contact.id);
    expect(await prisma.contact.count({ where: { orgId, phoneNormalized: '84902220020' } })).toBe(1);
    expect(await prisma.activityLog.count({ where: { orgId, entityId: created.contact.id, action: 'customer_card_profile_created' } })).toBe(2);
  });

  it('filters and counts within write/read scope and hides other tenants and duplicate hints', async () => {
    const mine = await request('POST', profiles, { fullName: 'Findable Member', phone: '0902220030' }, member);
    expect(mine.statusCode, mine.body).toBe(201);
    const mineId = mine.json().id;
    const myContactId = mine.json().contact.id;
    const privateProfile = await request('POST', profiles, { fullName: 'Findable Private', phone: '0902220031', issuedOn: '2026-12-01' });
    expect(privateProfile.statusCode, privateProfile.body).toBe(201);
    const other = await request('POST', profiles, { fullName: 'Findable Other', phone: '0902220032' }, otherOwner);
    expect(other.statusCode, other.body).toBe(201);
    const access = await prisma.contactAccess.findMany({ where: { contactId: myContactId, orgId } });
    expect(access.map(row => [row.userId, row.role])).toEqual([[member, 'primary']]);
    await prisma.contactAccess.create({ data: { orgId, contactId: myContactId, userId: reader } });
    const all = (await request('POST', profiles + '/search', { q: 'findable', cardStatus: 'ISSUED', page: 1, limit: 1 })).json();
    expect(all.total).toBe(1);
    expect(all.items.map((item: { id: string }) => item.id)).toEqual([privateProfile.json().id]);
    expect(all.cardCounts).toEqual({ UNISSUED: 1, ISSUED: 1, SPENT: 0, CANCELLED: 0 });
    const first = (await request('POST', profiles + '/search', { q: 'findable', page: 1, limit: 1 })).json();
    const second = (await request('POST', profiles + '/search', { q: 'findable', page: 2, limit: 1 })).json();
    expect(new Set([first.items[0].id, second.items[0].id])).toEqual(new Set([mineId, privateProfile.json().id]));
    const mineOnly = (await request('POST', profiles + '/search', { q: 'findable' }, member)).json();
    expect(mineOnly.total).toBe(1);
    expect(mineOnly.items[0].id).toBe(mineId);
    expect((await request('GET', profiles + '?contactId=' + myContactId, undefined, reader)).json()).toMatchObject({ items: [{ id: mineId }], canEditContact: false });
    expect((await request('GET', profiles + '?contactId=' + myContactId, undefined, member)).json().canEditContact).toBe(true);
    expect((await request('GET', profiles + '/' + mineId, undefined, reader)).json().canEdit).toBe(false);
    expect((await request('GET', profiles + '/' + mineId, undefined, member)).json().canEdit).toBe(true);
    const unattached = await prisma.contact.create({ data: { orgId, fullName: 'No dossier yet' } });
    expect((await request('GET', profiles + '?contactId=' + unattached.id)).json()).toMatchObject({ items: [], canEditContact: true });
    expect((await request('GET', profiles + '?contactId=' + unattached.id, undefined, member)).json()).toMatchObject({ items: [], canEditContact: false });
    expect((await request('GET', profiles, undefined, denied)).statusCode).toBe(403);
    expect((await request('GET', profiles + '/' + privateProfile.json().id, undefined, member)).statusCode).toBe(404);
    expect((await request('GET', profiles + '/' + other.json().id)).statusCode).toBe(404);
    expect((await request('PATCH', profiles + '/' + mineId, { note: 'No write' }, reader)).statusCode).toBe(403);
    expect((await request('PATCH', profiles + '/' + privateProfile.json().id, { note: 'No scope' }, member)).statusCode).toBe(404);
    const deniedDuplicate = await request('POST', profiles, { fullName: 'No Access', phone: '0902220031' }, member);
    expect(deniedDuplicate.statusCode).toBe(409);
    expect(deniedDuplicate.json()).not.toHaveProperty('existingProfileId');
    const privateClaim = await request('POST', profiles, { fullName: 'No Access', phone: '0902220031', contactId: privateProfile.json().contact.id }, member);
    expect([403, 404, 409]).toContain(privateClaim.statusCode);
    expect(privateClaim.json()).not.toHaveProperty('existingProfileId');
  });

  it('filters card deadlines before pagination and excludes retired products from new selections', async () => {
    const card = await request('POST', products, { name: 'Classic fixture' });
    expect(card.statusCode, card.body).toBe(201);
    const retiredId = card.json().id;
    const replacement = await request('POST', products, { name: 'Gold fixture' });
    expect(replacement.statusCode, replacement.body).toBe(201);
    const external = await request('POST', products, { name: 'Other workspace fixture' }, otherOwner);
    expect(external.statusCode, external.body).toBe(201);
    const created = await request('POST', profiles, {
      fullName: 'Waiver Fixture', phone: '0902220040', cardProductId: retiredId, issuedOn: '2024-01-31',
    });
    expect(created.statusCode, created.body).toBe(201);
    const url = profiles + '/' + created.json().id;
    expect(created.json()).toMatchObject({ spendDueOn: '2024-02-28', cancelDueOn: '2024-07-31', cardStatus: 'ISSUED' });
    expect((await request('PATCH', products + '/' + retiredId, { active: false })).statusCode).toBe(200);
    expect((await request('GET', products)).json().items.map((item: { id: string }) => item.id)).not.toContain(retiredId);
    expect((await request('GET', products + '?includeInactive=true')).json().items.map((item: { id: string }) => item.id)).toContain(retiredId);
    expect((await request('GET', products + '?includeInactive=true', undefined, member)).statusCode).toBe(403);
    const historicalIds = async () => (await request('GET', products + '?includeUsedInactive=true', undefined, member))
      .json().items.map((item: { id: string }) => item.id);
    expect(await historicalIds()).toContain(replacement.json().id);
    expect(await historicalIds()).not.toContain(retiredId);
    await prisma.contactAccess.create({ data: { orgId, contactId: created.json().contact.id, userId: member } });
    expect(await historicalIds()).toContain(retiredId);
    expect(await historicalIds()).not.toContain(external.json().id);
    expect((await request('POST', products, { name: 'Unauthorized' }, member)).statusCode).toBe(403);
    expect((await request('PATCH', products + '/' + external.json().id, { name: 'Other attempt' })).statusCode).toBe(404);
    expect((await request('PATCH', url, { cardProductId: external.json().id })).statusCode).toBe(400);
    expect((await request('POST', profiles, { fullName: 'Retired selection', phone: '0902220041', cardProductId: retiredId })).statusCode).toBe(400);
    const unchanged = await request('PATCH', url, { cardProductId: retiredId, note: 'Updated' });
    expect(unchanged.statusCode, unchanged.body).toBe(200);
    expect(unchanged.json()).toMatchObject({ cardProductId: retiredId, spendDueOn: '2024-02-28', cancelDueOn: '2024-07-31' });
    const overdue = (await request('GET', profiles + '?dateField=spendDueOn&to=2024-02-28&outstanding=SPEND&cardProductId=' + retiredId + '&limit=1')).json();
    expect(overdue.total).toBe(1);
    expect(overdue.cardCounts.ISSUED).toBe(1);
    const updated = await request('PATCH', url, { cardProductId: replacement.json().id, cardStatus: 'SPENT' });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json()).toMatchObject({ cardStatus: 'SPENT', spendDueOn: '2024-02-28', cancelDueOn: '2024-07-31' });
    const activated = (await request('GET', profiles + '?cardStatus=SPENT&cardProductId=' + replacement.json().id)).json();
    expect(activated.items.map((item: { id: string }) => item.id)).toEqual([updated.json().id]);
  });

  it('protects profile Contacts from phone removal, deletion, and use as merge secondaries', async () => {
    const created = await request('POST', profiles, { fullName: 'Merge Protected', phone: '0902220050' });
    expect(created.statusCode, created.body).toBe(201);
    const contactId = created.json().contact.id;
    const plain = await prisma.contact.create({ data: { orgId, fullName: 'Ordinary' } });
    const plainForDelete = await prisma.contact.create({ data: { orgId, fullName: 'Ordinary delete', phone: '0902220051' } });
    expect((await request('PUT', '/api/v1/contacts/' + contactId, { phone: null })).statusCode).toBe(409);
    expect((await request('DELETE', '/api/v1/contacts/' + contactId)).statusCode).toBe(409);
    expect((await request('POST', '/api/v1/contacts/' + contactId + '/merge-into', { parentContactId: plain.id })).statusCode).toBe(409);
    expect((await request('POST', '/api/v1/contacts/' + plain.id + '/merge-into', { parentContactId: contactId })).statusCode).toBe(200);
    expect((await request('PUT', '/api/v1/contacts/' + plainForDelete.id, { phone: null })).statusCode).toBe(200);
    expect((await request('DELETE', '/api/v1/contacts/' + plainForDelete.id)).statusCode).toBe(200);
    expect((await request('GET', profiles + '/' + created.json().id)).json().contact.id).toBe(contactId);
    await expect(db.pool.query('UPDATE contacts SET phone=NULL, phone_normalized=NULL WHERE id=$1', [contactId])).rejects.toThrow();
    await expect(db.pool.query('DELETE FROM contacts WHERE id=$1', [contactId])).rejects.toThrow();
  });

  it('keeps create and merge race-safe', async () => {
    const candidate = await prisma.contact.create({ data: { orgId, fullName: 'Race Contact', phone: '0902220060' } });
    const target = await prisma.contact.create({ data: { orgId, fullName: 'Race Target' } });
    const [create, merge] = await Promise.all([
      request('POST', profiles, { fullName: 'Race Contact', phone: '0902220060', contactId: candidate.id }),
      request('POST', '/api/v1/contacts/' + candidate.id + '/merge-into', { parentContactId: target.id }),
    ]);
    const current = await prisma.contact.findFirstOrThrow({ where: { id: candidate.id, orgId } });
    if (create.statusCode === 201) {
      expect(merge.statusCode, merge.body).toBe(409);
      expect(current.mergedInto).toBeNull();
    } else {
      expect([404, 409], create.body).toContain(create.statusCode);
      expect(merge.statusCode, merge.body).toBe(200);
      expect(current.mergedInto).toBe(target.id);
    }
  });

  it('rolls profile and new Contact back when the profile audit insert fails', async () => {
    await db.pool.query(`
      CREATE FUNCTION test_reject_profile_log() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'customer_card_profile_created' THEN RAISE EXCEPTION 'fixture rejected profile audit'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_reject_profile_log BEFORE INSERT ON activity_logs FOR EACH ROW EXECUTE FUNCTION test_reject_profile_log();
    `);
    try {
      const failed = await request('POST', profiles, { fullName: 'Atomic Fixture', phone: '0902220070', note: 'Ghi chú 001008' });
      expect(failed.statusCode, failed.body).toBe(500);
      expect(failed.body).not.toMatch(/fixture rejected|0902220070|001008/);
      expect(await prisma.contact.count({ where: { orgId, phoneNormalized: '84902220070' } })).toBe(0);
      expect((await request('POST', profiles + '/search', { q: '0902220070' })).json().total).toBe(0);
    } finally {
      await db.pool.query('DROP TRIGGER test_reject_profile_log ON activity_logs; DROP FUNCTION test_reject_profile_log()');
    }
  });
});
