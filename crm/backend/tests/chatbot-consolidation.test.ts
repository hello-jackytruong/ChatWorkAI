import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')(
  'consolidating duplicate CRM conversations with bot evidence',
  () => {
    let db: Awaited<ReturnType<typeof createChatbotDb>>,
      merge: typeof import('../src/modules/contacts/conversation-consolidate.js').consolidateContactConversations;
    let orm: typeof import('../src/shared/database/prisma-client.js').prisma;
    const contact = randomUUID(),
      org = 'org',
      acct = 'account';
    beforeAll(async () => {
      db = await createChatbotDb();
      vi.stubEnv('DATABASE_URL', db.url);
      await db.pool.query(`INSERT INTO organizations(id,name,updated_at) VALUES ('org','school',now());
      INSERT INTO users(id,org_id,password_hash,full_name,role,updated_at) VALUES('owner','org','x','Owner','owner',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id) VALUES('account','org','owner'),('other','org','owner');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('account','org','zalo_personal','nick','account');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('agent','org','{}');
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,config,principal_id) VALUES('bot','org','agent','bot','{}','owner')`);
      await db.pool.query(
        "INSERT INTO contacts(id,org_id,full_name,updated_at) VALUES($1,'org','Contact',now())",
        [contact],
      );
      await db.pool.query(
        "INSERT INTO conversations(id,org_id,contact_id,zalo_account_id,external_thread_id) VALUES('target','org',$1,'account','new-uid'),('old','org',$1,'account','old-uid'),('other-chat','org',$1,'other','old-uid')",
        [contact],
      );
      await db.pool
        .query(`INSERT INTO messages(id,conversation_id,sender_type,content,zalo_msg_id,sent_at) VALUES
       ('keep','target','contact','shared','remote',now()),('b','target','contact','extra','b',now()),('c','target','contact','extra','c',now()),
       ('duplicate','old','contact','shared','remote',now()),('move','old','contact','other','move',now());
       INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id,mode_override)
       VALUES('old-t','org','account','old-uid','old','human'),('target-t','org','account','new-uid','target',null);
       INSERT INTO chatbot_documents(id,org_id,title,account_id,thread_id,created_by) VALUES('source','org','Private price','account','old','owner');
       INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,bot_id,account_id,thread_id,mode,permission,trigger_ids,decision)
       VALUES('run','org','owner','customer','agent','bot','account','old','draft','suggest','["duplicate","move"]','reply');
       INSERT INTO chatbot_deliveries(id,org_id,thread_id,bot_id,run_id,account_id,chat_thread_id,epoch,bot_revision,text,trigger_ids,status)
       VALUES('intent','org','old','bot','run','account','old-t',0,1,'draft','{duplicate,move}','unknown')`);
      const hash = (s: string) => createHash('sha256').update(s).digest('hex');
      await db.pool.query("UPDATE chatbot_runs SET pins=$1::jsonb WHERE id='run'", [
        JSON.stringify([
          { id: 'duplicate', hash: hash('shared'), senderType: 'contact' },
          { id: 'move', hash: hash('other'), senderType: 'contact' },
        ]),
      ]);
      merge = (await import('../src/modules/contacts/conversation-consolidate.js'))
        .consolidateContactConversations;
      orm = (await import('../src/shared/database/prisma-client.js')).prisma;
    }, 180000);
    afterAll(async () => {
      await orm?.$disconnect();
      await db?.close();
      vi.unstubAllEnvs();
    });
    it('defers unknown delivery, then preserves aliases, pinned inputs and origin-only document scope', async () => {
      await db.pool.query(`INSERT INTO chatbot_deliveries(id,org_id,thread_id,bot_id,run_id,account_id,chat_thread_id,epoch,bot_revision,text,trigger_ids,status,
        position,action_type,reaction_kind,target_message_id,reaction_actor_uid,reaction_receipt)
        VALUES('reaction','org','old','bot','earlier','account','old-t',0,1,'','{duplicate}','accepted',0,'reaction','like','duplicate','own','{"source":"sdk"}');
        INSERT INTO message_reactions(id,message_id,reactor_id,reactor_source,emoji) VALUES('observed','duplicate','own','zalo','👍')`);
      expect((await merge(contact)).conversationsRemoved).toBe(0);
      await db.pool.query("UPDATE chatbot_deliveries SET status='queued' WHERE id='intent'");
      expect((await merge(contact)).conversationsRemoved).toBe(1);
      expect((await merge(contact)).conversationsRemoved).toBe(0);
      const { resolveMergedConversation } = await import('../src/modules/chatbot/consolidate.js');
      expect(await resolveMergedConversation(org, acct, 'old-uid')).toBe('target');
      expect(await resolveMergedConversation(org, 'other', 'old-uid')).toBeNull();
      expect(
        (await db.pool.query("SELECT status FROM chatbot_deliveries WHERE id='intent'")).rows[0].status,
      ).toBe('cancelled');
      expect(
        (await db.pool.query("SELECT redirect_id FROM chatbot_threads WHERE id='old-t'")).rows[0].redirect_id,
      ).toBe('target-t');
      expect(
        (await db.pool.query("SELECT mode_override FROM chatbot_threads WHERE id='target-t'")).rows[0]
          .mode_override,
      ).toBe('human');
      expect((await db.pool.query("SELECT target_message_id,trigger_ids,status,message_id FROM chatbot_deliveries WHERE id='reaction'")).rows)
        .toEqual([{target_message_id:'keep',trigger_ids:['keep'],status:'accepted',message_id:null}]);
      expect((await db.pool.query("SELECT reactor_id,emoji FROM message_reactions WHERE message_id='keep'")).rows)
        .toEqual([{reactor_id:'own',emoji:'👍'}]);
      const data = (
        await db.pool.query(
          "SELECT thread_id,original_thread_id,pins,trigger_ids FROM chatbot_runs WHERE id='run'",
        )
      ).rows[0];
      expect(data).toMatchObject({
        thread_id: 'target',
        original_thread_id: 'old',
        trigger_ids: ['duplicate', 'move'],
      });
      const { messages } = await import('../src/modules/chatbot/engine/context.js');
      expect(
        (
          await messages({
            kind: 'replay',
            orgId: org,
            principalId: 'owner',
            assistantId: 'agent',
            accountId: acct,
            threadId: data.thread_id,
            pins: data.pins,
          })
        ).lines,
      ).toMatchObject([
        { id: 'duplicate', content: 'shared' },
        { id: 'move', content: 'other' },
      ]);
      expect(
        (await db.pool.query("SELECT thread_id,original_thread_id FROM chatbot_documents WHERE id='source'"))
          .rows[0],
      ).toEqual({ thread_id: 'target', original_thread_id: 'old' });
    });
  },
);
