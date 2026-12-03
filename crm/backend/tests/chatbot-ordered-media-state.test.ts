import { describe, expect, it } from 'vitest';
import { catalogApp } from './chatbot-assistant-fixture.js';
import type { RunInput } from '../src/modules/chatbot/engine/store.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('ordered media conversation evidence', () => {
  const f = catalogApp({ bots: true });

  it('inherits only an accepted clarification for the same actor, fences stale arrivals and rechecks pinned messages', async () => {
    const orgId = f.org(), accountId = f.account(), pool = f.pool();
    const assistant = (await f.call('POST', '/assistants', {
      name: 'Catalog', model: 'gpt-4.1-mini', provider: 'openai',
    })).json();
    await f.call('POST', '/assistants/' + assistant.id + '/publish', { expectedRevision: assistant.revision });
    const { bot } = (await f.call('POST', '/bots', { name: 'Inbox', assistantId: assistant.id, accountIds: [accountId] })).json();
    const { readOrderedMediaTurn, recordMediaTurn, restoreMediaTurn, orderedMediaEvidenceMatches } =
      await import('../src/modules/chatbot/engine/conversation-state.js');
    const { messageDigest } = await import('../src/modules/chatbot/engine/inputs.js');
    const principalId = (await pool.query("SELECT id FROM users WHERE org_id=$1 AND role='owner'", [orgId])).rows[0].id;
    const turn: RunInput = { orgId, accountId, principalId, assistantId: assistant.id, threadId: 'group',
      kind: 'customer', triggerIds: ['same'] };
    const sourceHash = messageDigest('File PDF');
    const question = 'Chị muốn tài liệu khóa nào?';
    const state = { kind: 'open', sourceId: 'source', sourceHash, purpose: 'file', mediaKind: 'file',
      missing: ['subjects'], epoch: 1, questionHash: messageDigest(question), throughSeq: '' };
    await pool.query(`INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id,"threadType")
      VALUES('group',$1,$2,'room','group')`, [orgId, accountId]);
    await pool.query("INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id,epoch) VALUES('thr',$1,$2,'room','group',5)", [orgId, accountId]);
    await pool.query(`INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,sent_at) VALUES
      ('source','group','contact','alice','File PDF',now()-interval '10 minutes'),
      ('question','group','self','staff',$1,now()-interval '8 minutes'),
      ('interjection','group','contact','bob','Xin chào',now()-interval '6 minutes'),
      ('same','group','contact','alice','Pilot Hoa Đào',now()-interval '4 minutes'),
      ('other','group','contact','bob','Pilot Hoa Đào',now()-interval '3 minutes'),
      ('late','group','contact','alice','Khóa khác',now()-interval '20 minutes')`, [question]);
    await pool.query(`INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision) VALUES
      ($1,'thr',$2,'source','r1',$3),($1,'thr',$2,'interjection','r2',$3),($1,'thr',$2,'same','r3',$3),
      ($1,'thr',$2,'other','r4',$3),($1,'thr',$2,'late','r5',$3)`, [orgId, bot.id, bot.revision]);
    state.throughSeq = (await pool.query("SELECT seq::text AS seq FROM chatbot_ingress WHERE message_id='source'")).rows[0].seq;
    await pool.query(`INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,bot_id,bot_revision,account_id,
      thread_id,mode,permission,trigger_ids,decision,created_at,finished_at)
      VALUES('previous',$1,$2,'customer',$3,$4,$5,$6,'group','draft','read_docs','["source"]','reply',
        now()-interval '10 minutes',now()-interval '9 minutes')`, [orgId, principalId, assistant.id, bot.id, bot.revision, accountId]);
    await pool.query(`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
      VALUES($1,'previous','policy','media_intent','ok',$2::jsonb)`, [orgId, JSON.stringify({ state })]);
    await pool.query(`INSERT INTO chatbot_deliveries(id,org_id,run_id,thread_id,bot_id,account_id,chat_thread_id,epoch,
      bot_revision,text,trigger_ids,status,action_type,message_id,updated_at)
      VALUES('question-send',$1,'previous','group',$2,$3,'thr',1,$4,$5,ARRAY['source'],'queued','text','question',
        now()-interval '7 minutes')`, [orgId, bot.id, accountId, bot.revision, question]);
    expect(await readOrderedMediaTurn(turn, 'p1')).toMatchObject({ eligible: true, epoch: 5 });
    expect((await readOrderedMediaTurn(turn, 'p1')).pending).toBeUndefined();
    await pool.query("UPDATE chatbot_deliveries SET status='accepted' WHERE id='question-send'");
    const recognized = await readOrderedMediaTurn(turn, 'p1');
    expect(recognized.pending).toMatchObject({ purpose: 'file', mediaKind: 'file', missing: ['subjects'],
      source: { id: 'source', hash: sourceHash, speaker: 'p1' }, question: { id: 'question', content: question } });
    expect((await readOrderedMediaTurn({ ...turn, triggerIds: ['other'] }, 'p2')).pending).toBeUndefined();
    expect(await readOrderedMediaTurn({ ...turn, triggerIds: ['late'] }, 'p1')).toEqual({ eligible: false });
    await pool.query("UPDATE messages SET is_deleted=true WHERE id='source'");
    expect((await readOrderedMediaTurn(turn, 'p1')).pending).toBeUndefined();
    await pool.query("UPDATE messages SET is_deleted=false WHERE id='source'");
    await pool.query("UPDATE chatbot_threads SET epoch=epoch+1 WHERE id='thr'");
    expect((await readOrderedMediaTurn(turn, 'p1')).pending).toBeUndefined();
    await pool.query(`INSERT INTO chatbot_threads(id,org_id,account_id,external_id,redirect_id) VALUES('old',$1,$2,'old-room','thr')`,
      [orgId, accountId]);
    await pool.query(`INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision,covered)
      VALUES($1,'old',$2,'source','copied',$3,true),($1,'thr',$2,'source','copied',$3,true)`, [orgId, bot.id, bot.revision]);
    expect((await readOrderedMediaTurn(turn, 'p1')).pending).toBeUndefined();
    await pool.query("UPDATE chatbot_threads SET epoch=epoch-1 WHERE id='thr'");

    const saved = recordMediaTurn(recognized);
    expect(JSON.stringify(saved)).not.toContain('File PDF');
    expect(await restoreMediaTurn(turn, saved)).toEqual({ ...recognized, offer: undefined });
    const evidence = [saved.pending!.source, saved.pending!.question];
    expect(await orderedMediaEvidenceMatches(turn, evidence)).toBe(true);

    const edited = 'Chị quan tâm khóa nào để em chọn đúng PDF?';
    const approved = { ...state, questionPosition: 1, questionRef: 'clarify' };
    await pool.query("UPDATE chatbot_steps SET detail=$1::jsonb WHERE run_id='previous'", [JSON.stringify({ state: approved })]);
    await pool.query("UPDATE messages SET content=$1 WHERE id='question'", [edited]);
    await pool.query("UPDATE chatbot_deliveries SET approved_by=$1,text=$2 WHERE id='question-send'", [principalId, edited]);
    const editedPlan = (ref: string) => JSON.stringify({ version: 3, actions: [{ type: 'text', ref, text: edited }] });
    await pool.query(`INSERT INTO chatbot_drafts(org_id,thread_id,account_id,conversation_id,bot_id,run_id,original_text,text,
      message_ids,epoch,bot_revision,status,approved_by,edited_plan)
      VALUES($1,'thr',$2,'group',$3,'previous',$4,$5,ARRAY['source'],1,$6,'approved',$7,$8::jsonb)`,
      [orgId, accountId, bot.id, question, edited, bot.revision, principalId, editedPlan('clarify')]);
    expect((await readOrderedMediaTurn(turn, 'p1')).pending?.question).toEqual({
      id: 'question', hash: messageDigest(edited), content: edited,
    });
    await pool.query("UPDATE chatbot_drafts SET edited_plan=$1::jsonb WHERE run_id='previous'", [editedPlan('different')]);
    expect((await readOrderedMediaTurn(turn, 'p1')).pending).toBeUndefined();
    await pool.query("UPDATE messages SET is_deleted=true WHERE id='question'");
    expect(await orderedMediaEvidenceMatches(turn, evidence)).toBe(false);
    expect(await restoreMediaTurn(turn, saved)).toBeNull();
    expect((await readOrderedMediaTurn(turn, 'p1')).pending).toBeUndefined();

    const file = { id: 'publication', assetId: 'file', version: 'v1', kind: 'file', purpose: 'file',
      subject: 'Pilot Hoa Đào', name: 'Pilot.pdf', hash: 'the-original-file' };
    await pool.query(`INSERT INTO messages(id,conversation_id,sender_type,content_type,content,sent_at,metadata)
      VALUES('echo','group','self','file','Pilot.pdf',now()-interval '7 minutes',
        '{"chatbot":{"deliveryId":"file-send"}}'::jsonb)`);
    await pool.query(`INSERT INTO chatbot_deliveries(id,org_id,run_id,thread_id,bot_id,account_id,chat_thread_id,epoch,
      bot_revision,text,trigger_ids,status,position,action_type,media_payload,media_receipt,updated_at)
      VALUES('file-send',$1,'previous','group',$2,$3,'thr',1,$4,'',ARRAY['source'],'accepted',1,'file',
        $5::jsonb,'{"items":[{"messageId":"echo"}]}'::jsonb,now()-interval '6 minutes')`,
      [orgId, bot.id, accountId, bot.revision, JSON.stringify([file])]);
    expect((await readOrderedMediaTurn(turn, 'p1')).sent).toMatchObject([{ ref: 'sent1', items: [file],
      evidence: [{ id: 'echo', hash: messageDigest('Pilot.pdf') }] }]);
    expect((await readOrderedMediaTurn({ ...turn, triggerIds: ['other'] }, 'p2')).sent).toEqual([]);
    await pool.query("UPDATE chatbot_deliveries SET trigger_ids=ARRAY['source','interjection'] WHERE id='file-send'");
    expect((await readOrderedMediaTurn(turn, 'p1')).sent).toEqual([]);
  });
});
