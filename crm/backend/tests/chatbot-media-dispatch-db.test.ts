import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { basename } from 'node:path';
import { createChatbotDb } from './chatbot-db-fixture.js';
import type { Transport } from '../src/modules/chatbot/delivery.js';
import type { ReplyMedia, ReplyPlan } from '../src/modules/chatbot/reply-behavior.js';

const { resolvePublishedMedia } = vi.hoisted(() => ({ resolvePublishedMedia: vi.fn() }));
vi.mock('../src/modules/chatbot/catalog/media.js', () => ({ resolvePublishedMedia }));

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('bot media dispatch evidence', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let store: typeof import('../src/modules/chatbot/store.js');
  let dispatch: typeof import('../src/modules/chatbot/delivery.js');
  let reconciliation: typeof import('../src/modules/chatbot/reconciliation.js');
  let queue: typeof import('../src/modules/chatbot/reply-queue.js');
  let observe: typeof import('../src/modules/chatbot/inbound.js');
  let tenant: typeof import('../src/shared/tenant/tenant-context.js');
  const image = (name: string) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(name)]);
  const pdf = Buffer.from('%PDF-fixture');
  const media = (assetId: string, kind: 'image' | 'file'): ReplyMedia => ({
    id: 'publication-' + assetId, assetId, version: 'revision-' + assetId, kind,
    name: kind === 'image' ? assetId + '.png' : 'Tài liệu.pdf', purpose: kind === 'image' ? 'product' : 'file',
    subject: assetId, hash: createHash('sha256').update(kind === 'image' ? image(assetId) : pdf).digest('hex'),
  });
  const first = media('first', 'image'), second = media('second', 'image'), file = media('third', 'file');
  const ordered = (actions: Extract<ReplyPlan, { version: 3 }>['actions']): ReplyPlan => ({
    version: 3, actions,
    messages: actions.flatMap(action => action.type === 'text' ? [action.text] : []),
    media: actions.flatMap(action => 'items' in action ? action.items : []),
    reaction: null,
  });
  const enqueue = (runId: string, plan: ReplyPlan, approval?: { approvedBy: string; sessionId: string; tokenVersion: number }) => store.transaction('o', async tx => {
    await store.readThread(tx, 'o', 'c', true);
    return queue.enqueueReplyPlan(tx, {
      org: 'o', conversationId: 'c', threadId: 't', accountId: 'a', botId: 'b', runId,
      epoch: 0, botRevision: 1, triggerIds: ['input'], mediaAutoPurposes: ['product', 'file'], ...approval,
    }, plan);
  });
  const jobs = (runId: string, media: ReplyMedia[], messages: string[] = []) =>
    enqueue(runId, { version: 2, media, messages, reaction: null });
  const run = (adapter: Parameters<typeof dispatch.dispatchNext>[2]) =>
    tenant.withTenant('o', () => dispatch.dispatchNext('o', 'a', adapter, async () => true));
  const toRows = async (runId: string) => (await db.pool.query(
    'SELECT id,status,attempt_id,call_started_at,media_receipt FROM chatbot_deliveries WHERE run_id=$1 ORDER BY position', [runId])).rows;
  const echo = async (id: string, remote: string, key: string, index: number, conversation = 'c') => {
    await db.pool.query(
      `INSERT INTO messages(id,conversation_id,zalo_msg_id,sender_type,sender_uid,content,content_type,sent_at,sent_via,album_key,album_index,album_total)
       VALUES($1,$2,$3,'self','nick','{}','image',now(),'user_native',$4,$5,2)`, [id, conversation, remote, key, index]);
    if (conversation !== 'c') return;
    await store.transaction('o', tx => observe.observeMessage(tx, 'o', conversation, id, {
      isSelf: true, content: '{}', contentType: 'image', threadType: 'user', threadId: 'customer',
      senderUid: 'nick', senderName: 'Nick', accountId: 'a', msgId: remote, timestamp: Date.now(),
      albumKey: key, albumIndex: index, albumTotal: 2,
    }));
  };
  const adapter = (sdk: object) => ({
    session: () => sdk,
    allowed: async () => true,
    sent: vi.fn(),
    send: vi.fn<Transport['send']>(async () => '301'),
    readMedia: vi.fn(async (item: { kind: string; filename: string }) => item.kind === 'image' ? image(item.filename.replace('.png', '')) : pdf),
  });

  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    vi.stubEnv('CHATBOT_LIVE_SEND_ENABLED', 'true');
    vi.stubEnv('CHATBOT_MEDIA_ENABLED', 'true');
    vi.stubEnv('CHATBOT_MEDIA_AUTO_ENABLED', 'true');
    [store, dispatch, reconciliation, queue, observe, tenant] = await Promise.all([
      import('../src/modules/chatbot/store.js'), import('../src/modules/chatbot/delivery.js'),
      import('../src/modules/chatbot/reconciliation.js'), import('../src/modules/chatbot/reply-queue.js'),
      import('../src/modules/chatbot/inbound.js'), import('../src/shared/tenant/tenant-context.js'),
    ]);
    await db.pool.query(`
      INSERT INTO organizations(id,name,updated_at) VALUES('o','CRM',now());
      INSERT INTO users(id,org_id,email,role,full_name,password_hash,updated_at) VALUES('u','o','test@example.invalid','admin','Sales','x',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,status,zalo_uid) VALUES('a','o','u','connected','nick');
      INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id)
        VALUES('c','o','a','user','customer'),('foreign','o','a','user','different');
      INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('a','o','zalo_personal','a','a');
      INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('assistant','o','{}');
      INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
        VALUES('initial','o','assistant',1,'{"skillRevisionIds":[]}','u');
      UPDATE chatbot_assistants SET published_revision_id='initial' WHERE id='assistant';
      INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,enabled,config,principal_id,enabled_at)
        VALUES('b','o','assistant','Bot','auto',true,'{"mediaAutoPurposes":["product","file"]}','u',now()-interval '1 hour');
      INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('o','a','b');
      INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES('t','o','a','customer','c');
      INSERT INTO messages(id,conversation_id,sender_type,content,sent_at) VALUES('input','c','contact','Xin chào',now());
      INSERT INTO chatbot_ingress(org_id,thread_id,bot_id,message_id,remote_id,bot_revision,metadata)
        VALUES('o','t','b','input','1',1,'{"mentionIds":[],"quoteOwner":null}')
    `);
  }, 180_000);
  afterAll(async () => {
    if (db) {
      await (await import('../src/shared/database/prisma-client.js')).prisma.$disconnect();
      await db.close();
    }
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    await db.pool.query(`DELETE FROM chatbot_deliveries WHERE recovery_of IS NOT NULL;
      DELETE FROM chatbot_deliveries; DELETE FROM messages WHERE id<>'input';
      DELETE FROM chatbot_drafts; DELETE FROM chatbot_runs; DELETE FROM refresh_tokens;
      UPDATE chatbot_threads SET epoch=0,hold_until=NULL,hold_kind=NULL;
      DELETE FROM media_usage_events; DELETE FROM media_assets;
      UPDATE chatbot_ingress SET covered=false; UPDATE chatbot_bots SET enabled=true`);
    resolvePublishedMedia.mockReset().mockImplementation((_scope, pin) => {
      const item = [first, second, file].find(candidate => candidate.assetId === pin.assetId)!;
      const bytes = item.kind === 'image' ? image(item.assetId) : pdf;
      return { kind: item.kind, minioKey: 'media/' + item.name, filename: item.name,
        mimeType: item.kind === 'image' ? 'image/png' : 'application/pdf',
        contentHash: item.hash, originalHash: item.hash, sizeBytes: bytes.length };
    });
  });

  it('sends text, an ordered album, and a file with one pinned SDK call per action', async () => {
    const enqueue = await jobs('combo', [first, second, file], ['Cover']);
    expect(enqueue).toHaveLength(3);
    const sendMessage = vi.fn(async ({ attachments }: { attachments: string[] }) => {
      if (attachments.length === 2) {
        await echo('late-index', '403', 'album', 1);
        await echo('early-index', '402', 'album', 0);
        expect((await db.pool.query(`SELECT sent_via FROM messages WHERE id='early-index'`)).rows[0].sent_via).toBe('pending');
        return { attachment: [{ msgId: '402' }, { msgId: '403' }] };
      }
      return { attachment: [{ msgId: '404' }] };
    });
    const sdk = { sendMessage };
    const transport = adapter(sdk);
    expect(await run(transport)).toBe(true);
    await Promise.all([run(transport), run(transport)]);
    expect(await run(transport)).toBe(true);
    expect(sendMessage.mock.calls.map(([p]) => p.attachments.map(path => basename(path))))
      .toEqual([['first.png', 'second.png'], ['Tài liệu.pdf']]);
    expect(transport.sent).toHaveBeenCalledTimes(3);
    expect((await toRows('combo')).map(row => row.status)).toEqual(['accepted','accepted','accepted']);
    expect((await db.pool.query(`SELECT sent_via,album_index,metadata->'chatbot'->>'deliveryId' AS delivery FROM messages
      WHERE album_key='album' ORDER BY album_index`)).rows).toEqual([
      { sent_via: 'automation', album_index: 0, delivery: enqueue[1].id },
      { sent_via: 'automation', album_index: 1, delivery: enqueue[1].id },
    ]);
  });

  it('dispatches each ordered action once and advances past delivered and read predecessors', async () => {
    const actions = ordered([
      { ref: 'lead', type: 'text', text: 'Mời bạn xem lịch.', relatedMedia: ['album', 'pdf'] },
      { ref: 'album', type: 'album', items: [second, first] },
      { ref: 'followup', type: 'text', text: 'Mình đã gửi hai ảnh.', relatedMedia: ['album'], afterDelivery: true },
      { ref: 'pdf', type: 'file', items: [file] },
    ]);
    await db.pool.query(`INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,mode,permission,trigger_ids,decision,reply_plan)
      VALUES('ordered','o','u','customer','assistant','auto','public','["input"]','reply',$1::jsonb)`, [JSON.stringify(actions)]);
    expect(await enqueue('ordered', actions)).toHaveLength(4);
    const calls: (string | string[])[] = [];
    const sdk = { sendMessage: vi.fn(async ({ attachments }: { attachments: string[] }) => {
      calls.push(attachments.map(path => basename(path)));
      return { attachment: attachments.map((_path, i) => ({ msgId: `remote-${calls.length}-${i}` })) };
    }) };
    const transport = { ...adapter(sdk), send: vi.fn(async (_session: object, text: string) => {
      calls.push(text);
      return `remote-${calls.length}`;
    }) };
    expect(await run(transport)).toBe(true);
    await db.pool.query("UPDATE chatbot_deliveries SET status='read' WHERE run_id='ordered' AND position=0");
    expect((await Promise.all([run(transport), run(transport)])).sort()).toEqual([false, true]);
    await db.pool.query("UPDATE chatbot_deliveries SET status='delivered' WHERE run_id='ordered' AND position=1");
    expect(await run(transport)).toBe(true);
    expect(await run(transport)).toBe(true);
    expect(await run(transport)).toBe(false);
    expect(calls).toEqual(['Mời bạn xem lịch.', ['second.png', 'first.png'], 'Mình đã gửi hai ảnh.', ['Tài liệu.pdf']]);
    expect((await toRows('ordered')).map(row => row.status)).toEqual(['read', 'delivered', 'accepted', 'accepted']);
  });

  it('keeps an explanation behind a PDF timeout and fences its tail when the turn becomes stale', async () => {
    await enqueue('ordered-late', ordered([
      { ref: 'pdf', type: 'file', items: [file] },
      { ref: 'explain', type: 'text', text: 'Mình đã gửi tài liệu.', relatedMedia: ['pdf'], afterDelivery: true },
    ]));
    const response = Promise.withResolvers<unknown>();
    const sdk = { sendMessage: vi.fn(() => response.promise) };
    const transport = { ...adapter(sdk), receiptTimeoutMs: 25 };
    try {
      expect(await run(transport)).toBe(false);
      expect(await run(transport)).toBe(false);
      expect(sdk.sendMessage).toHaveBeenCalledTimes(1);
      expect(transport.send).not.toHaveBeenCalled();
      expect((await toRows('ordered-late')).map(row => row.status)).toEqual(['unknown', 'queued']);
      await db.pool.query("UPDATE chatbot_threads SET epoch=epoch+1 WHERE id='t'");
      response.resolve({ attachment: [{ msgId: 'late-pdf' }] });
      await vi.waitFor(async () => expect((await toRows('ordered-late'))[0].status).toBe('accepted'));
      expect(await run(transport)).toBe(false);
      expect((await toRows('ordered-late')).map(row => row.status)).toEqual(['accepted', 'cancelled']);
      expect(transport.send).not.toHaveBeenCalled();
    } finally {
      response.resolve(null);
    }
  });

  it('filters a blocked album and its associated copy while retaining independent actions and their original positions', async () => {
    await db.pool.query(`INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,mode,permission,trigger_ids,decision)
      VALUES('ordered-filter','o','u','customer','assistant','auto','public','["input"]','reply')`);
    try {
      await jobs('album-in-flight', [first]);
      const plan = ordered([
        { ref: 'greeting', type: 'text', text: 'Chào bạn.' },
        { ref: 'lead', type: 'text', text: 'Dưới đây là hai ảnh.', relatedMedia: ['album'] },
        { ref: 'album', type: 'album', items: [first, second] },
        { ref: 'followup', type: 'text', text: 'Mình đã gửi ảnh.', relatedMedia: ['album'], afterDelivery: true },
        { ref: 'pdf', type: 'file', items: [file] },
        { ref: 'pdf-details', type: 'text', text: 'PDF có thông tin khóa học.', relatedMedia: ['pdf'], afterDelivery: true },
      ]);
      const reserved = await enqueue('ordered-filter', plan);
      expect(reserved).toHaveLength(3);
      const reservedRows = await db.pool.query(`SELECT position,action_type,text FROM chatbot_deliveries
        WHERE run_id='ordered-filter' ORDER BY position`);
      expect(reservedRows.rows).toEqual([
        { position: 0, action_type: 'text', text: 'Chào bạn.' },
        { position: 4, action_type: 'file', text: '' },
        { position: 5, action_type: 'text', text: 'PDF có thông tin khóa học.' },
      ]);
      expect((await db.pool.query(`SELECT detail FROM chatbot_steps WHERE run_id='ordered-filter' AND kind='delivery'`)).rows)
        .toEqual([{ detail: expect.objectContaining({ blocked: [{ ref: 'album', reason: 'media_duplicate' }], removedText: ['lead', 'followup'] }) }]);
      await db.pool.query("UPDATE chatbot_deliveries SET status='cancelled' WHERE run_id='album-in-flight'");
      expect(await enqueue('ordered-filter', plan)).toEqual(reserved);
      const changed = ordered((plan as Extract<ReplyPlan, { version: 3 }>).actions.map(action =>
        action.type === 'album' ? { ...action, items: [second, first] } : action));
      await expect(enqueue('ordered-filter', changed)).rejects.toThrow();
      const transport = adapter({ sendMessage: vi.fn(async () => ({ attachment: [{ msgId: 'ordered-pdf' }] })) });
      transport.send.mockResolvedValueOnce('ordered-greeting').mockResolvedValueOnce('ordered-explanation');
      expect(await run(transport)).toBe(true);
      expect(await run(transport)).toBe(true);
      expect(await run(transport)).toBe(true);
      expect((await toRows('ordered-filter')).map(row => row.status)).toEqual(['accepted', 'accepted', 'accepted']);
    } finally {
      await db.pool.query("DELETE FROM chatbot_runs WHERE id='ordered-filter'");
    }
  });

  it('cancels media and dependent copy when a matching manual send is confirmed during preparation', async () => {
    await enqueue('manual-race', ordered([
      { ref: 'file', type: 'file', items: [{ ...file, resend: true }] },
      { ref: 'done', type: 'text', text: 'Mình đã gửi tài liệu.', relatedMedia: ['file'], afterDelivery: true },
    ]));
    const sdk = { sendMessage: vi.fn() };
    const transport = { ...adapter(sdk), readMedia: vi.fn(async () => {
      await db.pool.query(`INSERT INTO media_assets(id,org_id,kind,name,updated_at)
        VALUES('manual','o','file','Tài liệu gửi tay',now())`);
      await db.pool.query(`INSERT INTO media_usage_events(id,org_id,media_asset_id,event_type,conversation_id,meta)
        VALUES('manual-match','o','manual','sent_chat','c',jsonb_build_object('confirmedMedia',true,'originalHash',$1::text))`, [file.hash]);
      return pdf;
    }) };
    expect(await run(transport)).toBe(false);
    expect(await run(transport)).toBe(false);
    expect(sdk.sendMessage).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
    expect((await toRows('manual-race')).map(row => row.status)).toEqual(['cancelled', 'cancelled']);
    expect((await db.pool.query("SELECT reason FROM chatbot_deliveries WHERE run_id='manual-race' ORDER BY position")).rows)
      .toEqual([{ reason: 'media_duplicate' }, { reason: 'predecessor_failed' }]);
  });

  it('rechecks media policy before an ordered introduction while retaining independent text', async () => {
    const plan = ordered([
      { ref: 'greeting', type: 'text', text: 'Chào bạn.' },
      { ref: 'lead', type: 'text', text: 'Mời bạn xem tài liệu.', relatedMedia: ['pdf'] },
      { ref: 'pdf', type: 'file', items: [file] },
    ]);
    await db.pool.query(`INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,mode,permission,trigger_ids,decision,reply_plan)
      VALUES('lead-policy','o','u','customer','assistant','auto','public','["input"]','reply',$1::jsonb)`, [JSON.stringify(plan)]);
    await enqueue('lead-policy', plan);
    const sdk = { sendMessage: vi.fn() };
    const transport = adapter(sdk);
    expect(await run(transport)).toBe(true);
    let checks = 0;
    try {
      expect(await run({ ...transport, allowed: async () => {
        if (++checks === 2) vi.stubEnv('CHATBOT_MEDIA_ENABLED', 'false');
        return true;
      } })).toBe(false);
      expect(transport.send.mock.calls.map(call => call[1])).toEqual(['Chào bạn.']);
      expect(sdk.sendMessage).not.toHaveBeenCalled();
      expect((await toRows('lead-policy')).map(row => row.status)).toEqual(['accepted', 'cancelled', 'cancelled']);
    } finally {
      vi.stubEnv('CHATBOT_MEDIA_ENABLED', 'true');
    }
  });

  it.each([false, true])('uses the edited approval positions to check a new manual duplicate (%s)', async (manualDuplicate) => {
    const revised: Extract<ReplyPlan, { version: 3 }>['actions'] = [
      { ref: 'lead', type: 'text', text: 'Mời bạn xem ảnh.', relatedMedia: ['image'] },
      { ref: 'image', type: 'image', items: [first] },
    ];
    const original = ordered([{ ref: 'omitted', type: 'text', text: 'Chào bạn.' }, ...revised]);
    const approved = ordered(revised);
    await db.pool.query(`INSERT INTO chatbot_runs(id,org_id,principal_id,kind,assistant_id,mode,permission,trigger_ids,decision,reply_plan)
      VALUES('lead-approved','o','u','customer','assistant','draft','public','["input"]','reply',$1::jsonb)`, [JSON.stringify(original)]);
    await db.pool.query(`INSERT INTO chatbot_drafts(org_id,thread_id,account_id,conversation_id,bot_id,run_id,original_text,text,
      message_ids,epoch,bot_revision,status,approved_by,original_plan,edited_plan)
      VALUES('o','t','a','c','b','lead-approved','Chào bạn.','Mời bạn xem ảnh.',ARRAY['input'],0,1,'approved','u',$1::jsonb,$2::jsonb)`,
    [JSON.stringify(original), JSON.stringify(approved)]);
    const { rows: [session] } = await db.pool.query(`INSERT INTO refresh_tokens(id,user_id,token_hash,token_version,family_id,expires_at)
      SELECT 'approval','u','fixture-hash',jwt_token_version,'fixture-session',now()+interval '15 minutes' FROM users WHERE id='u'
      RETURNING token_version`);
    await enqueue('lead-approved', approved, { approvedBy: 'u', sessionId: 'fixture-session', tokenVersion: session.token_version });
    if (manualDuplicate) {
      await db.pool.query(`INSERT INTO media_assets(id,org_id,kind,name,updated_at) VALUES('manual','o','image','Ảnh gửi tay',now())`);
      await db.pool.query(`INSERT INTO media_usage_events(id,org_id,media_asset_id,event_type,conversation_id,meta)
        VALUES('manual-lead','o','manual','sent_chat','c',jsonb_build_object('confirmedMedia',true,'originalHash',$1::text))`, [first.hash]);
    }
    const transport = adapter({ sendMessage: vi.fn() });
    expect(await run(transport)).toBe(!manualDuplicate);
    expect(transport.send).toHaveBeenCalledTimes(manualDuplicate ? 0 : 1);
    expect((await toRows('lead-approved')).map(row => row.status)).toEqual(manualDuplicate ? ['cancelled', 'cancelled'] : ['accepted', 'queued']);
  });

  it('does not turn media whose shared introduction was filtered into an attachment-only send', async () => {
    await jobs('blocked-shared-lead', [first]);
    const reserved = await enqueue('shared-lead', ordered([
      { ref: 'lead', type: 'text', text: 'Mời bạn xem ảnh và PDF.', relatedMedia: ['image', 'pdf'] },
      { ref: 'image', type: 'image', items: [first] },
      { ref: 'pdf', type: 'file', items: [file] },
    ]));
    expect(reserved).toEqual([]);
    expect(await toRows('shared-lead')).toEqual([]);
  });

  it.each(['a required item is a duplicate', 'a required item loses its copy'])('withholds a mixed required publication when %s', async (cause) => {
    const requiredImage = { ...first, group: 'enrollment', requiredTogether: true };
    const requiredFile = { ...file, group: 'enrollment', requiredTogether: true };
    const optional = { ...second, group: 'enrollment' };
    const other = media('unrelated', 'image');
    const lostCopy = cause === 'a required item loses its copy';
    await jobs('mixed-in-flight', [lostCopy ? other : requiredImage]);
    const reserved = await enqueue('mixed-required', ordered([
      { ref: 'greeting', type: 'text', text: 'Chào bạn.' },
      { ref: 'required-lead', type: 'text', text: 'Mời bạn xem ảnh ghi danh.', relatedMedia: lostCopy ? ['required-image', 'other'] : ['required-image'] },
      { ref: 'required-image', type: 'image', items: [requiredImage] },
      ...(lostCopy ? [{ ref: 'other', type: 'image' as const, items: [other] }] : []),
      { ref: 'required-file', type: 'file', items: [requiredFile] },
      { ref: 'file-copy', type: 'text', text: 'PDF gồm các bước ghi danh.', relatedMedia: ['required-file'], afterDelivery: true },
      { ref: 'optional', type: 'image', items: [optional] },
      { ref: 'optional-copy', type: 'text', text: 'Đây là ảnh tham khảo.', relatedMedia: ['optional'], afterDelivery: true },
    ]));
    expect(reserved).toHaveLength(3);
    const rows = (await db.pool.query(`SELECT action_type,text,media_payload->0->>'assetId' AS asset_id FROM chatbot_deliveries
      WHERE run_id='mixed-required' ORDER BY position`)).rows;
    expect(rows).toEqual([
      { action_type: 'text', text: 'Chào bạn.', asset_id: null },
      { action_type: 'image_album', text: '', asset_id: optional.assetId },
      { action_type: 'text', text: 'Đây là ảnh tham khảo.', asset_id: null },
    ]);
  });

  it('retains the known album item and permits one audited recovery for an explicitly verified missing index', async () => {
    const [original] = await jobs('partial', [first, second, file]);
    const sdk = { sendMessage: vi.fn(async () => {
      await echo('observed','501','one-album',0);
      await echo('wrong-scope','502','other-album',1,'foreign');
      return { attachment: [{ msgId: '501' }, { msgId: '501' }] };
    }) };
    expect(await run(adapter(sdk))).toBe(false);
    expect(await run(adapter(sdk))).toBe(false);
    expect(sdk.sendMessage).toHaveBeenCalledTimes(1);
    const [row] = await toRows('partial');
    expect(row).toMatchObject({ status: 'unknown', media_receipt: { attachmentIds: ['501'], items: [{ remoteId: '501', messageId: 'observed' }] } });
    const attemptId = row.attempt_id;
    const reconcile = (outcome: 'partial' | 'not_sent', messageIds: string[], missingIndexes?: number[]) =>
      store.transaction('o', tx => reconciliation.reconcileDelivery(tx, 'o', 'c', original.id, 'u', outcome, null, 'Checked on phone',
        { attemptId, messageIds, missingIndexes, missingEvidence: missingIndexes?.map(index => ({ index, note: 'Second image confirmed missing' })) }));
    await expect(reconcile('not_sent', [])).rejects.toThrow();
    await expect(reconcile('partial', ['wrong-scope'], [1])).rejects.toThrow();
    await expect(reconcile('partial', ['observed'], [0])).rejects.toThrow();
    await reconcile('partial', ['observed'], [1]);
    expect((await toRows('partial')).map(row => row.status)).toEqual(['partial','cancelled']);
    const recover = () => store.transaction('o', tx => reconciliation.recoverMediaItem(tx, 'o', 'c', original.id, attemptId, 1,
      { id: 'u', sessionId: 'session-fixture', tokenVersion: 1 }));
    const [a,b] = await Promise.all([recover(), recover()]);
    expect(a).toEqual(b);
    expect((await toRows('partial')).map(row => row.status)).toEqual(['partial','cancelled','queued']);
  });

  it('keeps media paths through a timeout and fences a callback after an operator resolves it', async () => {
    const [original] = await jobs('timeout', [file]);
    const result = Promise.withResolvers<unknown>(), started = Promise.withResolvers<string>();
    const sdk = { sendMessage: vi.fn(({ attachments }: { attachments: string[] }) => {
      started.resolve(attachments[0]);
      return result.promise;
    }) };
    const call = run({ ...adapter(sdk), receiptTimeoutMs: 25 });
    try {
      const path = await started.promise;
      expect(await call).toBe(false);
      await expect(access(path)).resolves.toBeUndefined();
      const [row] = await toRows('timeout');
      expect(row.status).toBe('unknown');
      await store.transaction('o', tx => reconciliation.reconcileDelivery(tx, 'o', 'c', original.id, 'u', 'not_sent',
        null, 'Checked on phone, file absent', { attemptId: row.attempt_id, messageIds: [] }));
      result.resolve({ attachment: [{ msgId: '619' }] });
      await vi.waitFor(async () => expect((await toRows('timeout'))[0].status).toBe('failed'));
      await vi.waitFor(async () => await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' }));
      expect((await toRows('timeout'))[0].media_receipt).toMatchObject({ source: 'operator', attachmentIds: [] });
    } finally {
      result.resolve(null);
    }
  });

  it('rechecks publication after preparation and calls no SDK when revoked', async () => {
    await jobs('revoked', [file]);
    const sdk = { sendMessage: vi.fn() };
    const base = adapter(sdk);
    const session = { ...base, readMedia: vi.fn(async () => {
      resolvePublishedMedia.mockResolvedValue(null);
      return pdf;
    }) };
    expect(await run(session)).toBe(false);
    expect(sdk.sendMessage).not.toHaveBeenCalled();
    expect((await toRows('revoked'))[0]).toMatchObject({ status: 'cancelled', call_started_at: null });
  });

  it('accepts a late SDK receipt only while the same attempt is still unresolved', async () => {
    await enqueue('late-sdk', ordered([
      { ref: 'album', type: 'album', items: [first, second] },
      { ref: 'done', type: 'text', text: 'Mình đã gửi hai ảnh.', relatedMedia: ['album'], afterDelivery: true },
    ]));
    const response = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    const transport = { ...adapter({ sendMessage: vi.fn(() => {
      started.resolve();
      return response.promise;
    }) }), receiptTimeoutMs: 25 };
    const call = run(transport);
    try {
      await started.promise;
      expect(await call).toBe(false);
      const [row] = await toRows('late-sdk');
      expect(row.status).toBe('unknown');
      await echo('echo-702', '702', 'late-album', 1);
      await echo('echo-701', '701', 'late-album', 0);
      response.resolve({ attachment: [{ msgId: '701' }, { msgId: '702' }] });
      await vi.waitFor(async () => expect((await toRows('late-sdk'))[0]).toMatchObject({
        status: 'accepted', attempt_id: row.attempt_id,
        media_receipt: { items: [{ remoteId: '701', messageId: 'echo-701' }, { remoteId: '702', messageId: 'echo-702' }] },
      }));
      expect(await run(transport)).toBe(true);
      expect(transport.send).toHaveBeenCalledOnce();
      expect((await toRows('late-sdk')).map(row => row.status)).toEqual(['accepted', 'accepted']);
    } finally {
      response.resolve(null);
    }
  });

  it('reclaims stale preparation and fences a lost worker after the SDK boundary', async () => {
    const [prepared] = await jobs('stale-preparation', [first]);
    await db.pool.query(`UPDATE chatbot_deliveries SET status='dispatching',attempt_id='old-attempt',
      attempt_started_at=now()-interval '4 minutes',updated_at=now()-interval '4 minutes' WHERE id=$1`, [prepared.id]);
    const sdk = { sendMessage: vi.fn(async () => ({ attachment: [{ msgId: '801' }] })) };
    expect(await run(adapter(sdk))).toBe(true);
    expect((await toRows('stale-preparation'))[0].attempt_id).not.toBe('old-attempt');
    const [started] = await jobs('stale-call', [file]);
    await db.pool.query(`UPDATE chatbot_deliveries SET status='dispatching',attempt_id='lost-attempt',
      call_started_at=now()-interval '4 minutes',attempt_started_at=now()-interval '4 minutes',
      updated_at=now()-interval '4 minutes' WHERE id=$1`, [started.id]);
    expect(await run(adapter(sdk))).toBe(false);
    expect(sdk.sendMessage).toHaveBeenCalledTimes(1);
    expect((await toRows('stale-call'))[0]).toMatchObject({ status: 'unknown', attempt_id: 'lost-attempt' });
  });

  it('requeues a temporary storage failure before the channel call', async () => {
    await jobs('temporary-storage', [file]);
    const sdk = { sendMessage: vi.fn(async () => ({ attachment: [{ msgId: '900' }] })) };
    const transport = adapter(sdk);
    transport.readMedia.mockRejectedValueOnce(new Error('storage temporarily unavailable'));
    await expect(run(transport)).rejects.toThrow('storage temporarily unavailable');
    expect(sdk.sendMessage).not.toHaveBeenCalled();
    expect(transport.sent).not.toHaveBeenCalled();
    expect((await toRows('temporary-storage'))[0]).toMatchObject({ status: 'queued', call_started_at: null });
    expect(await run(transport)).toBe(true);
    expect(sdk.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('releases the claim when the pinned Zalo session changes during preparation', async () => {
    await jobs('session-change', [file]);
    const oldSession = { sendMessage: vi.fn() };
    const newSession = { sendMessage: vi.fn(async () => ({ attachment: [{ msgId: '990' }] })) };
    let current: object = oldSession;
    const transport = {
      ...adapter(oldSession), session: () => current, readMedia: async () => {
        current = newSession;
        return pdf;
      },
    };
    expect(await run(transport)).toBe(false);
    expect((await toRows('session-change'))[0]).toMatchObject({ status: 'queued', call_started_at: null });
    expect(oldSession.sendMessage).not.toHaveBeenCalled();
    expect(newSession.sendMessage).not.toHaveBeenCalled();
    expect(await run(transport)).toBe(true);
    expect(newSession.sendMessage).toHaveBeenCalledTimes(1);
  });
});
