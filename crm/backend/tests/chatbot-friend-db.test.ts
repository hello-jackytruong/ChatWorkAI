import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
describe.runIf(process.env.CHATBOT_DB_TEST === '1')('Zalo friend intake in PostgreSQL', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>,
    help: typeof import('../src/modules/chatbot/assistance.js');
  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    vi.stubEnv('CHATBOT_LIVE_SEND_ENABLED', 'true');
    help = await import('../src/modules/chatbot/assistance.js');
    await db.pool.query(`
      INSERT INTO organizations(id,name,updated_at) VALUES('org','Fixture',now());
      INSERT INTO users(id,org_id,email,full_name,password_hash,role,updated_at) VALUES('owner','org','owner@test.invalid','O','x','owner',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,status,zalo_uid) VALUES('a','org','owner','connected','me');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('a','org','zalo_personal','me','a');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('agent','org','{}');
      INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        VALUES('initial-revision','org','agent',1,'{"skillRevisionIds":[]}','owner');
      UPDATE chatbot_assistants SET published_revision_id='initial-revision' WHERE id='agent';
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,enabled,config,principal_id,enabled_at)
        VALUES('bot','org','agent','B','auto',true,'{"acceptFriends":true}','owner',now()-interval '1 hour');
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('org','a','bot');
      INSERT INTO contacts(id,org_id,updated_at) SELECT id,'org',now() FROM unnest(ARRAY['f1','f2','f3']) id;
      INSERT INTO friends(id,org_id,contact_id,zalo_account_id,zalo_uid_in_nick,friendship_status,updated_at)
        SELECT id,'org',id,'a',id,'pending_received',now() FROM unnest(ARRAY['f1','f2','f3']) id;
      INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id,contact_id)
        SELECT 'c-'||id,'org','a','user',id,id FROM unnest(ARRAY['f1','f2','f3']) id;
    `);
  }, 180000);
  afterAll(async () => {
    if (help) await (await import('../src/shared/database/prisma-client.js')).prisma.$disconnect();
    await db?.close();
    vi.unstubAllEnvs();
  });
  function request(uid: string, to = 'me') {
    return help.observeFriend(
      'org',
      'a',
      {
        type: 2,
        isSelf: false,
        threadId: uid,
        data: { fromUid: uid, toUid: to, message: 'Tôi muốn học HSK' },
      },
      new Date(),
    );
  }
  it('requires the nick recipient, accepts a duplicate once, routes its introduction as a distinct input and never retries uncertainty', async () => {
    const session = {
      acceptFriendRequest: vi
        .fn()
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(Error('connection closed')),
      sendMessage: vi.fn(),
    };
    const adapter = { session: () => session, allowed: async () => true, used: async () => {} };
    await request('f1', 'different-nick');
    expect((await db.pool.query('SELECT id FROM chatbot_assistance')).rowCount).toBe(0);
    await Promise.all([request('f1'), request('f1')]);
    await Promise.all([
      help.dispatchAssistance('org', 'a', adapter),
      help.dispatchAssistance('org', 'a', adapter),
    ]);
    expect(session.acceptFriendRequest).toHaveBeenCalledTimes(1);
    expect((await db.pool.query('SELECT status,peer_id FROM chatbot_assistance')).rows).toEqual([
      { status: 'accepted', peer_id: 'f1' },
    ]);
    expect(
      (
        await db.pool.query(
          'SELECT m.content,m.metadata FROM chatbot_ingress i JOIN messages m ON m.id=i.message_id',
        )
      ).rows,
    ).toEqual([
      { content: 'Tôi muốn học HSK', metadata: expect.objectContaining({ origin: 'friend_request' }) },
    ]);
    await request('f2');
    await help.dispatchAssistance('org', 'a', adapter);
    await help.dispatchAssistance('org', 'a', adapter);
    expect(session.acceptFriendRequest).toHaveBeenCalledTimes(2);
    expect(
      (await db.pool.query("SELECT status FROM chatbot_assistance WHERE peer_id='f2'")).rows[0].status,
    ).toBe('unknown');
    await db.pool.query("UPDATE chatbot_bots SET mode='draft',revision=revision+1");
    await request('f3');
    await help.dispatchAssistance('org', 'a', adapter);
    expect(
      (await db.pool.query("SELECT status FROM chatbot_assistance WHERE peer_id='f3'")).rows[0].status,
    ).toBe('proposed');
    expect(session.acceptFriendRequest).toHaveBeenCalledTimes(2);
    expect(session.sendMessage).toHaveBeenCalledTimes(0);
  });
});
