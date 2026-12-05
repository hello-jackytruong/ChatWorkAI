import { expect, it } from 'vitest';
import { startCustomerProfilesFixture } from './customer-profiles-fixture.js';

const profiles = '/api/v1/customer-profiles';
const readGroup = 'customer-card-profiles-read';
const writeGroup = 'customer-card-profiles-write';

it.runIf(process.env.CHATBOT_DB_TEST === '1')('enforces effective scope and CRM record permissions across the real MCP HTTP gateway', async () => {
  const fixture = await startCustomerProfilesFixture();
  const { app, db, prisma, ownerId, ownerToken, outsideToken, memberToken, memberId, orgId, issue, connect } = fixture;
  const headers = (token: string) => ({ authorization: 'Bearer ' + token });
  const create = async (token: string, fullName: string, phone: string) => {
    const result = await app.inject({ method: 'POST', url: profiles, headers: headers(token), payload: {
      fullName, phone, issuedOn: '2026-12-01',
    } });
    expect(result.statusCode, result.body).toBe(201);
    return result.json<{ id: string; contact: { id: string } }>();
  };
  async function denied(call: Promise<{ isError?: boolean }>) {
    const result = await call.catch(() => ({ isError: true }));
    expect(result.isError).toBe(true);
  }

  try {
    const visible = await create(ownerToken, 'Khách hồ sơ được giao', '0900000101');
    const unassigned = await create(ownerToken, 'Khách hồ sơ chưa được giao', '0900000102');
    const outside = await create(outsideToken, 'Khách hồ sơ tổ chức khác', '0900000101');
    const privateNickProfile = await create(ownerToken, 'Khách hồ sơ của nick riêng', '0900000103');
    const privateNick = await prisma.zaloAccount.create({ data: { orgId, ownerUserId: ownerId, privacyMode: 'main' } });
    await prisma.friend.create({ data: {
      orgId, contactId: privateNickProfile.contact.id, zaloAccountId: privateNick.id, zaloUidInNick: 'fixture-contact',
    } });
    await prisma.contactAccess.createMany({ data: [visible.contact.id, privateNickProfile.contact.id].map(contactId => ({
      orgId, contactId, userId: memberId, role: 'primary', source: 'manual',
    })) });

    const read = await issue(memberToken, [readGroup], ['crm:read']);
    const reader = await connect(read.secret);
    const list = (await reader.listTools()).tools.map((tool: { name: string }) => tool.name);
    expect(list.sort()).toEqual(['get_customer_profile', 'list_card_products', 'list_customer_profiles']);
    const found = await reader.callTool({ name: 'list_customer_profiles', arguments: { cardStatus: 'ISSUED' } });
    expect(found.structuredContent).toMatchObject({ total: 1, cardCounts: { ISSUED: 1 }, items: [{ id: visible.id }] });
    expect(JSON.stringify(found.structuredContent)).not.toContain('"001234"');
    expect((await reader.callTool({ name: 'get_customer_profile', arguments: { profileId: visible.id } })).structuredContent)
      .toMatchObject({ id: visible.id, cardStatus: 'ISSUED' });
    for (const profileId of [unassigned.id, outside.id, privateNickProfile.id]) {
      await denied(reader.callTool({ name: 'get_customer_profile', arguments: { profileId } }));
    }
    await denied(reader.callTool({ name: 'update_customer_profile', arguments: {
      profileId: visible.id, note: 'Không được ghi',
    } }));
    expect((await app.inject({ url: profiles, headers: headers(read.secret) })).statusCode).toBe(401);

    const limited = await connect((await issue(ownerToken, [readGroup], ['crm:read'], ['list_card_products'])).secret);
    await denied(limited.callTool({ name: 'list_customer_profiles', arguments: {} }));

    const writer = await connect((await issue(memberToken, [writeGroup], ['crm:write'])).secret);
    for (const profileId of [unassigned.id, outside.id, privateNickProfile.id]) {
      await denied(writer.callTool({ name: 'update_customer_profile', arguments: { profileId, note: 'Ngoài phạm vi' } }));
    }
    const update = { name: 'update_customer_profile', arguments: { profileId: visible.id, note: 'Ghi chú thử nghiệm' } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const updated = await writer.callTool(update);
      expect(updated.isError, JSON.stringify(updated.content)).not.toBe(true);
      expect(updated.structuredContent).toMatchObject({ id: visible.id, note: 'Ghi chú thử nghiệm' });
    }
    const audit = await db.pool.query('SELECT details FROM activity_logs WHERE org_id=$1 AND entity_id=$2 AND action=$3',
      [orgId, visible.contact.id, 'customer_card_profile_updated']);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].details).toMatchObject({ profileId: visible.id });
    expect(JSON.stringify(audit.rows)).not.toContain('"001234"');

    const revoked = await app.inject({
      method: 'POST', url: '/api/v1/settings/mcp/tokens/' + read.token.id + '/revoke', headers: headers(memberToken),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    await denied(reader.callTool({ name: 'list_customer_profiles', arguments: {} }));
  } finally {
    await fixture.close();
  }
}, 60_000);
