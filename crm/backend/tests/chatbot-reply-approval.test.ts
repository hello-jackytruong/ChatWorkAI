import { describe, expect, it } from 'vitest';
import { catalogApp } from './chatbot-assistant-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('structured bot settings and Inbox approval', () => {
  const f = catalogApp({ bots: true });
  it('requires the auto grant to change reply behavior for an active automatic thread override', async () => {
    const account = f.account(2),
      org = f.org(),
      pool = f.pool();
    const created = await f.call('POST', '/assistants', {
      name: 'Thread advisor',
      model: 'gpt-4.1-mini',
      provider: 'openai',
    });
    const assistant = created.json();
    await f.call('POST', '/assistants/' + assistant.id + '/publish', { expectedRevision: assistant.revision });
    const made = await f.call('POST', '/bots', {
      name: 'Draft bot',
      assistantId: assistant.id,
      mode: 'draft',
      accountIds: [account],
    });
    expect(made.statusCode, made.body).toBe(200);
    const bot = made.json().bot;
    const grants = {
      chatbot: { access: true, edit: true },
      conversation: { access: true },
      zalo_account: { access: true },
    };
    await pool.query(
      "INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES('bot-editor',$1,'Bot editor',$2,now())",
      [org, grants],
    );
    const member = (
      await pool.query(
        "UPDATE users SET permission_group_id='bot-editor' WHERE org_id=$1 AND role='member' RETURNING id",
        [org],
      )
    ).rows[0].id;
    await pool.query(
      "INSERT INTO zalo_account_access(id,user_id,zalo_account_id,permission) VALUES('nick-admin',$1,$2,'admin')",
      [member, account],
    );
    await pool.query('UPDATE chatbot_bots SET enabled=true,enabled_at=now() WHERE id=$1', [bot.id]);
    const editLimit = (revision: number, maxMessages: number) =>
      f.call(
        'PATCH',
        '/bots/' + bot.id,
        { expectedRevision: revision, config: { replyBehavior: { maxMessages } } },
        'member',
      );
    const allowed = await editLimit(bot.revision, 4);
    expect(allowed.statusCode, allowed.body).toBe(200);
    await pool.query(
      "INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES('auto-conv',$1,$2,'auto-external')",
      [org, account],
    );
    await pool.query(
      "INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id,mode_override) VALUES('auto-thread',$1,$2,'auto-external','auto-conv','auto')",
      [org, account],
    );
    const denied = await editLimit(allowed.json().bot.revision, 5);
    expect(denied.statusCode, denied.body).toBe(403);
  });
  it('merges settings, previews ordered actions, fences blind or stale approval and queues the approved edit', async () => {
    const nick = f.account(),
      org = f.org(),
      pool = f.pool();
    const created = await f.call('POST', '/assistants', {
      name: 'Advisor',
      model: 'gpt-4.1-mini',
      provider: 'openai',
    });
    const assistant = created.json();
    const pub = await f.call('POST', '/assistants/' + assistant.id + '/publish', {
      expectedRevision: assistant.revision,
    });
    expect(pub.statusCode, pub.body).toBe(200);
    const made = await f.call('POST', '/bots', {
      name: 'Test bot',
      assistantId: assistant.id,
      mode: 'draft',
      accountIds: [nick],
    });
    expect(made.statusCode, made.body).toBe(200);
    const bot = made.json().bot;
    expect(bot.config.replyBehavior).toMatchObject({
      splitMode: 'single',
      maxMessages: 3,
      reactionsEnabled: false,
    });
    const first = await f.call('PATCH', '/bots/' + bot.id, {
      expectedRevision: bot.revision,
      config: {
        replyBehavior: { splitMode: 'contextual', reactionsEnabled: true, aliases: { silent: '[SKIP]' } },
      },
    });
    expect(first.statusCode, first.body).toBe(200);
    const next = await f.call('PATCH', '/bots/' + bot.id, {
      expectedRevision: first.json().bot.revision,
      config: { replyBehavior: { aliases: { heart: '[THANKS]' } } },
    });
    expect(next.statusCode, next.body).toBe(200);
    const rev = next.json().bot.revision;
    expect(next.json().bot.config.replyBehavior).toMatchObject({
      splitMode: 'contextual',
      reactionsEnabled: true,
      aliases: { silent: '[SKIP]', heart: '[THANKS]' },
    });
    await pool.query('UPDATE chatbot_bots SET enabled=true,enabled_at=now() WHERE id=$1', [bot.id]);
    await pool.query("UPDATE zalo_accounts SET privacy_mode='sub',zalo_uid='fixture-nick' WHERE id=$1", [nick]);
    await pool.query(
      "INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES('conv',$1,$2,'zalo-thread')",
      [org, nick],
    );
    await pool.query(
      "INSERT INTO messages(id,conversation_id,sender_type,content,zalo_msg_id,sent_at) VALUES('msg','conv','contact','Ok','12345',now())",
    );
    await pool.query(
      "INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES('thr',$1,$2,'zalo-thread','conv')",
      [org, nick],
    );
    await pool.query(
      "INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision) VALUES($1,'thr',$2,'msg','12345',$3)",
      [org, bot.id, rev],
    );
    const orig = { version: 1, messages: ['One', 'Two'], reaction: { kind: 'heart', targetMessageId: 'msg' } };
    await pool.query(
      `INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,revision_id,bot_id,bot_revision,account_id,thread_id,mode,permission,trigger_ids,decision,text,reply_plan)
      SELECT 'run',$1,b.principal_id,'customer',b.assistant_id,a.published_revision_id,b.id,b.revision,$3,'conv','draft','suggest','["msg"]','reply','One Two',$4 FROM chatbot_bots b JOIN chatbot_assistants a ON a.id=b.assistant_id WHERE b.id=$2`,
      [org, bot.id, nick, orig],
    );
    await pool.query(
      `INSERT INTO chatbot_drafts(id,org_id,thread_id,account_id,conversation_id,bot_id,run_id,original_text,text,message_ids,epoch,bot_revision,original_plan,edited_plan)
      VALUES('d',$1,'thr',$2,'conv',$3,'run','One Two','One Two',ARRAY['msg'],0,$4,$5,$5)`,
      [org, nick, bot.id, rev, orig],
    );
    const listed = await f.call('GET', '/threads/conv/drafts');
    expect(listed.json().drafts[0]).toMatchObject({ replyPlan: orig, targets: [{ id: 'msg', text: 'Ok' }] });
    const approve = (extra: object) =>
      f.call('POST', '/drafts/d/approve', { expectedEpoch: 0, expectedRevision: 1, ...extra });
    expect((await approve({})).statusCode).toBe(409);
    expect(
      (await approve({ replyPlan: { ...orig, reaction: { kind: 'heart', targetMessageId: 'foreign' } } }))
        .statusCode,
    ).toBe(422);
    const edit = { ...orig, messages: ['Changed'] };
    const accepted = await approve({ replyPlan: edit });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().operationIds).toHaveLength(2);
    expect((await approve({ replyPlan: edit })).statusCode).toBe(409);
    const jobs = (
      await pool.query(
        "SELECT action_type,text,position,approval_session_id FROM chatbot_deliveries WHERE run_id='run' ORDER BY position",
      )
    ).rows;
    expect(jobs).toMatchObject([
      { action_type: 'text', text: 'Changed', position: 0 },
      { action_type: 'reaction', position: 1 },
    ]);
    expect(jobs[0].approval_session_id).toBeTruthy();
    expect(jobs[1].approval_session_id).toBe(jobs[0].approval_session_id);
  });
});
