import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChatbotDb } from './chatbot-db-fixture.js';
import { parseConfig } from '../src/modules/chatbot/policy.js';
import type { RunInput } from '../src/modules/chatbot/engine/store.js';

vi.mock('../src/modules/ai/providers/provider-http.js', async (load) => {
  const { mockChatbotProviderHttp } = await import('./chatbot-db-fixture.js');
  return mockChatbotProviderHttp(await load<typeof import('../src/modules/ai/providers/provider-http.js')>());
});

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('contextual customer turns on PostgreSQL', () => {
  let db: Awaited<ReturnType<typeof createChatbotDb>>;
  let run: typeof import('../src/modules/chatbot/engine/run.js').runAssistant;
  let prisma: typeof import('../src/shared/database/prisma-client.js').prisma;
  const wire: { path: string; messages: { role: string; content: string }[]; tools: unknown[] }[] = [];
  let answer: unknown;
  let whileAnswering: (() => Promise<unknown>) | undefined;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    await whileAnswering?.();
    wire.push({ path: req.url!, messages: body.messages ?? body.input, tools: body.tools ?? [] });
    const value = typeof answer === 'function' ? answer(body.messages ?? body.input) : answer;
    const content = JSON.stringify(value);
    const response = req.url?.endsWith('/responses')
      ? Array.isArray(value) ? { status: 'completed', output: value }
        : { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: content }] }] }
      : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
  });
  const cfg = parseConfig({
    audience: 'all',
    replyBehavior: { reactionsEnabled: true, splitMode: 'contextual', aliases: { heart: '[YÊU]' } },
  });
  const input: RunInput = {
    orgId: 'org',
    principalId: 'manager',
    assistantId: 'assistant',
    accountId: 'nick',
    threadId: 'thread',
    kind: 'customer',
    revisionId: 'chat',
    botConfig: cfg,
    permission: 'suggest',
    recheck: async () => true,
    triggerIds: ['a', 'b'],
    policyContext: {
      accountId: 'nick',
      chatId: 'group',
      group: true,
      mentioned: true,
      labels: [],
      now: new Date(),
      timezone: 'UTC',
      mode: 'draft',
      enabled: true,
      hold: false,
    },
  };
  beforeAll(async () => {
    db = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', db.url);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:' + (server.address() as { port: number }).port);
    await db.pool.query(`INSERT INTO organizations(id,name,updated_at) VALUES('org','Fixture',now());
      INSERT INTO users(id,org_id,password_hash,full_name,role,updated_at) VALUES('manager','org','fixture','Manager','owner',now());
      INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES('nick','org','manager','sub');
      INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id) VALUES('thread','org','nick','group','group');
      INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,quote,sent_at) VALUES
        ('prior','thread','contact','uid-A','Cho em xin lịch',null,now()-interval '3 days'),
        ('promise','thread','self','uid-shop','Em gửi lịch nhé?','{"ownerId":"uid-A"}',now()-interval '2 days'),
        ('a','thread','contact','uid-B','Cảm ơn [YÊU]',null,now()-interval '1 day'),
        ('b','thread','contact','uid-B','Ok',null,now());
      INSERT INTO app_settings(id,org_id,setting_key,value_plain,updated_at) VALUES('key','org','ai_openai_api_key','fixture',now());`);
    await db.pool.query(
      "UPDATE messages SET zalo_msg_id=CASE id WHEN 'a' THEN '901' WHEN 'b' THEN '902' ELSE NULL END",
    );
    const draft = {
      name: 'Agent',
      role: '',
      prompt: 'Quy tắc {{reply.heart}}. Giữ lời hứa ngay trước lượt khách xác nhận.',
      provider: 'openai',
      model: 'gpt-4.1',
      reasoning: 'default',
      toolAllowlist: [],
      skillRevisionIds: [],
    };
    await db.pool.query("INSERT INTO chatbot_assistants(id,org_id,draft) VALUES('assistant','org',$1)", [draft]);
    for (const [revision, model] of [
      ['chat', 'gpt-4.1'],
      ['responses', 'gpt-5.6-luna'],
    ])
      await db.pool.query(
        "INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by) VALUES($1,'org','assistant',$2,$3,'manager')",
        [revision, revision === 'chat' ? 1 : 2, { ...draft, model }],
      );
    await db.pool.query("UPDATE chatbot_assistants SET published_revision_id='chat' WHERE id='assistant'");
    run = (await import('../src/modules/chatbot/engine/run.js')).runAssistant;
    prisma = (await import('../src/shared/database/prisma-client.js')).prisma;
  }, 180000);
  afterAll(async () => {
    await prisma?.$disconnect();
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    await db?.close();
    vi.unstubAllEnvs();
  });

  it('continues a masked profile search with the Luna function call and reasoning state', async () => {
    await db.pool.query(`INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
      SELECT 'profile-responses',org_id,assistant_id,100,payload || '{"customerProfiles":true}'::jsonb,created_by
      FROM chatbot_assistant_revisions WHERE id='responses'`);
    answer = (items: { type?: string }[]) => items.some(item => item.type === 'function_call_output')
      ? { decision: 'reply', reason: 'reply', messages: ['Đã tra cứu.'], reaction: null }
      : [
        { type: 'reasoning', id: 'rs_profiles', encrypted_content: 'opaque', summary: [] },
        { type: 'function_call', id: 'fc_profiles', call_id: 'call_profiles', name: 'profile_search',
          arguments: JSON.stringify({ q: 'CCCD 123456001234' }) },
      ];
    const before = wire.length;
    await run({ ...input, kind: 'simulation', botId: 'profiles-demo', revisionId: 'profile-responses',
      threadId: undefined, triggerIds: undefined, text: 'Tra cứu hồ sơ', batchId: 'profile-continuation' });
    expect(wire[before + 1]?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'reasoning', id: 'rs_profiles', encrypted_content: 'opaque' }),
      expect.objectContaining({ type: 'function_call', call_id: 'call_profiles', arguments: '{"q":"CCCD ••••••001234"}' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_profiles' }),
    ]));
    expect(JSON.stringify(wire[before + 1].messages)).not.toContain('123456001234');
  });

  it('creates, edits by phone suffix, and reports by local calendar day in an authenticated assistant session', async () => {
    await db.pool.query(`INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
      SELECT 'owner-profile-responses',org_id,assistant_id,101,payload || '{"customerProfiles":true}'::jsonb,created_by
      FROM chatbot_assistant_revisions WHERE id='responses'`);
    await db.pool.query(`UPDATE chatbot_assistants SET published_revision_id='owner-profile-responses' WHERE id='assistant';
      INSERT INTO chatbot_sessions(id,org_id,principal_id,assistant_id,title)
      VALUES ('profile-session','org','manager','assistant','Hồ sơ thẻ')`);
    const ownerInput: RunInput = {
      ...input, kind: 'owner', profileSessionEnabled: true, sessionId: 'profile-session',
      botId: undefined, accountId: undefined, threadId: undefined,
      triggerIds: undefined, policyContext: undefined, revisionId: 'owner-profile-responses',
    };
    const call = (name: string, args: object) => {
      answer = [{ type: 'function_call', id: 'fc_' + name, call_id: 'call_' + name, name, arguments: JSON.stringify(args) }];
    };
    const before = wire.length;
    call('profile_create', { fullName: 'Khách thử', phone: '0900009999', issuedOn: '2026-12-05' });
    const created = await run({ ...ownerInput, text: 'Tạo hồ sơ cho Khách thử', batchId: 'owner-profile-create' });
    expect(created.text).toContain('Đã tạo hồ sơ');
    expect(created.text).toContain('Hạn chi tiêu 2027-01-02');
    expect(wire[before].tools.map(tool => (tool as { name: string }).name)).toEqual([
      'profile_count', 'profile_daily', 'profile_search', 'profile_products', 'profile_create', 'profile_update',
    ]);
    call('profile_update', { target: { q: '9999' }, contact: { fullName: 'Vàng thử' } });
    const edited = await run({ ...ownerInput, text: 'sửa hs 9999 thành tên Vàng thử', batchId: 'owner-profile-edit' });
    expect(edited.text).toContain('Đã lưu thay đổi. Vàng thử');
    call('profile_update', { cardStatus: 'SPENT' });
    const status = await run({ ...ownerInput, text: 'Hồ sơ đó đã chi tiêu', batchId: 'owner-profile-status' });
    expect(status.text).toContain('Đã chi tiêu');
    await db.pool.query("UPDATE customer_card_profiles SET created_at='2026-12-04T17:01:00Z' WHERE org_id='org'");
    call('profile_daily', {});
    const daily = await run({ ...ownerInput, text: 'thống kê theo ngày', batchId: 'owner-profile-daily' });
    expect(daily.text).toBe('Thống kê theo ngày tạo\n- 2026-12-05 · 1 hồ sơ');
    answer = (messages: { type?: string; content?: string }[]) => {
      if (messages.some(message => message.type === 'function_call_output')) {
        return { decision: 'reply', messages: [
          'Em báo theo mẫu riêng: {{crm:1.total}} hồ sơ.\n{{crm:1.statuses}}',
          'Ngày tạo:\n{{crm:2.days}}',
        ] };
      }
      return [
        { type: 'function_call', id: 'fc-count', call_id: 'call-count', name: 'profile_count', arguments: '{"breakdown":true}' },
        { type: 'function_call', id: 'fc-daily', call_id: 'call-daily', name: 'profile_daily', arguments: '{}' },
      ];
    };
    const combined = await run({ ...ownerInput, text: 'đếm, trạng thái và theo ngày', batchId: 'owner-profile-combined' });
    expect(combined.reason).toBe('crm_profile_result');
    expect(combined.replyPlan.messages[0]).toContain('Em báo theo mẫu riêng: 1 hồ sơ.');
    expect(combined.replyPlan.messages[0]).toContain('Đã chi tiêu: 1');
    expect(combined.replyPlan.messages[1]).toContain('2026-12-05 · 1 hồ sơ');
    call('profile_count', { dateField: 'createdOn', from: '2026-12-04', to: '2026-12-04' });
    const yesterday = await run({ ...ownerInput, text: 'hôm qua có bn', batchId: 'owner-profile-yesterday' });
    expect(yesterday.text).toContain('Có 0 hồ sơ');

    answer = { decision: 'needs_staff', text: '' };
    const followUp = await run({ ...ownerInput, text: '???', batchId: 'owner-profile-clarify' });
    expect(followUp.decision).toBe('reply');
    expect(followUp.text).toContain('nói rõ thêm');

    answer = { decision: 'reply', reason: 'reply', messages: ['Không thể thao tác.'], reaction: null };
    const denied = wire.length;
    await run({ ...ownerInput, profileSessionEnabled: false, text: 'Tạo hồ sơ', batchId: 'owner-profile-token' });
    expect(wire[denied].tools.map(tool => (tool as { name: string }).name)).not.toContain('profile_create');
    expect(wire[denied].tools.map(tool => (tool as { name: string }).name)).not.toContain('profile_search');
    expect((await db.pool.query("SELECT count(*)::int AS total FROM customer_card_profiles WHERE org_id='org'")).rows[0].total).toBe(1);

    call('profile_search', { q: '9999', view: 'cancelStatus', detail: true });
    const cancelStatus = await run({ ...ownerInput, text: 'xem 9999 đã hủy chưa', batchId: 'owner-profile-cancel-status' });
    expect(cancelStatus.text).toBe('Vàng thử chưa hủy. Hạn hủy là 05/06/2027.');
    call('profile_search', { focused: true, view: 'cancelDue' });
    const due = await run({ ...ownerInput, text: 'khi nào huỷ vậy', batchId: 'owner-profile-cancel-due' });
    expect(due.text).toBe('Vàng thử tới hạn hủy ngày 05/06/2027.');

    call('profile_create', { fullName: 'Khách kế tiếp', phone: '0900000123', issuedOn: '2026-12-01' });
    await run({ ...ownerInput, text: 'Tạo hồ sơ Khách kế tiếp', batchId: 'owner-profile-create-next' });
    call('profile_search', { limit: 1 });
    const first = await run({ ...ownerInput, text: 'gửi trước 1 bộ', batchId: 'owner-profile-page-first' });
    expect(first.text).toContain('Hiển thị 1–1.\n- Khách kế tiếp');
    expect(first.text).toContain('gửi tiếp');
    call('profile_search', { nextPage: true });
    const second = await run({ ...ownerInput, text: 'gửi tiếp', batchId: 'owner-profile-page-next' });
    expect(second.text).toContain('Hiển thị 2–2.\n- Vàng thử');
    expect(second.text).not.toContain('gửi tiếp');
    const end = await run({ ...ownerInput, text: 'gửi tiếp', batchId: 'owner-profile-page-end' });
    expect(end.text).toContain('đã gửi hết');
    call('profile_search', { all: true });
    const all = await run({ ...ownerInput, text: 'gửi toàn bộ hồ sơ', batchId: 'owner-profile-page-all' });
    expect(all.text.split('\n').filter(Boolean).map(line => line.split(' · ')[0])).toEqual(['Có 2 hồ sơ.', '- Khách kế tiếp', '- Vàng thử']);
    expect(all.text).toContain('\n\n- Vàng thử');
    expect(all.replyPlan.messages).toHaveLength(1);
    await db.pool.query(`INSERT INTO customer_card_profiles(id,org_id,contact_id,updated_at)
      SELECT 'split-' || n, 'org', p.contact_id, now() FROM generate_series(1,9) n
      CROSS JOIN (SELECT p.contact_id FROM customer_card_profiles p JOIN contacts c ON c.id=p.contact_id
        WHERE p.org_id='org' AND c.full_name='Vàng thử' LIMIT 1) p`);
    const longList = await run({ ...ownerInput, text: 'gửi toàn bộ hồ sơ', batchId: 'owner-profile-three-parts' });
    expect(longList.replyPlan.messages).toHaveLength(3);
    expect(longList.replyPlan.messages.join('\n\n').replace(/\n+/g, '\n')).toBe(longList.text.replace(/\n+/g, '\n'));
    expect(longList.replyPlan.messages.every(message => message.includes('\n\n- '))).toBe(true);
    answer = { decision: 'reply', messages: ['Ý một.', 'Ý hai.', 'Ý ba.', 'Ý bốn.'] };
    const generated = await run({ ...ownerInput, text: 'giải thích cho mình', batchId: 'owner-generated-three-parts' });
    expect(generated.replyPlan.messages).toEqual(['Ý một.', 'Ý hai.', 'Ý ba.\n\nÝ bốn.']);
    await db.pool.query(`UPDATE chatbot_assistant_revisions SET payload=jsonb_set(payload,'{prompt}',
      to_jsonb('<!-- chatbot-addressing:vi-formal -->'::text)) WHERE id='owner-profile-responses'`);
    call('profile_count', {});
    const polite = await run({ ...ownerInput, text: 'có bn hs', batchId: 'owner-polite-count' });
    expect(polite.text).toBe('Dạ, em tìm thấy 11 hồ sơ ạ.');
    call('profile_create', { fullName: 'Tên khác', phone: '0900000123', reuseExisting: true });
    const duplicate = await run({ ...ownerInput, text: 'tạo hồ sơ cho Tên khác đuôi 0123', batchId: 'owner-profile-duplicate' });
    expect(duplicate.text).toContain('SĐT đã thuộc về Khách kế tiếp');
    expect((await db.pool.query('SELECT count(*)::int AS total FROM customer_card_profiles')).rows[0].total).toBe(11);
    call('profile_create', { fullName: 'Tên khác', phone: '0900000123', reuseExisting: true });
    await run({ ...ownerInput, text: 'vẫn tạo cho Tên khác', batchId: 'owner-profile-wrong-name' });
    expect((await db.pool.query('SELECT count(*)::int AS total FROM customer_card_profiles')).rows[0].total).toBe(11);
    call('profile_create', { fullName: 'Khách kế tiếp', phone: '0900000123', reuseExisting: true });
    await run({ ...ownerInput, text: 'tạo thêm cho đúng khách đó', batchId: 'owner-profile-allowed-reuse' });
    expect((await db.pool.query('SELECT count(*)::int AS total FROM customer_card_profiles')).rows[0].total).toBe(12);
    call('profile_update', { target: { q: '0123' }, contact: { fullName: 'Tên mới' } });
    const ambiguous = await run({ ...ownerInput, text: 'sửa tên thành Tên mới', batchId: 'owner-profile-ambiguous' });
    expect(ambiguous.text).toContain('Có nhiều thẻ khớp');
    call('profile_update', { allMatches: true, expectedMatches: 2, contact: { fullName: 'Tên mới' } });
    const batchEdit = await run({ ...ownerInput, text: 'sửa cả hai', batchId: 'owner-profile-batch-edit' });
    expect(batchEdit.text).toContain('đã lưu thay đổi');
    expect((await db.pool.query(`SELECT count(*)::int AS total
      FROM customer_card_profiles p JOIN contacts c ON c.id=p.contact_id
      WHERE c.full_name='Tên mới'`)).rows[0].total).toBe(2);
    await db.pool.query(`UPDATE customer_card_profiles SET note=repeat('x',3999) WHERE id=(
      SELECT max(p.id) FROM customer_card_profiles p JOIN contacts c ON c.id=p.contact_id WHERE c.full_name='Tên mới')`);
    call('profile_update', { allMatches: true, expectedMatches: 2, noteAppend: 'XY' });
    const rolledBack = await run({ ...ownerInput, text: 'thêm ghi chú XY cho cả hai', batchId: 'owner-profile-batch-rollback' });
    expect(rolledBack.text).toContain('4.000 ký tự');
    expect((await db.pool.query(`SELECT length(p.note) AS length
      FROM customer_card_profiles p JOIN contacts c ON c.id=p.contact_id WHERE c.full_name='Tên mới' ORDER BY p.id`)).rows)
      .toEqual([{ length: null }, { length: 3999 }]);
    await db.pool.query("UPDATE chatbot_assistants SET published_revision_id='chat' WHERE id='assistant'");
  });

  it('counts group adjudication and reply against a shared per-run model budget', async () => {
    await db.pool.query(`
      INSERT INTO chatbot_assistant_revisions(id,org_id,assistant_id,revision,payload,created_by)
      SELECT 'one-model-call',org_id,assistant_id,3,payload || '{"maxModelCalls":1}'::jsonb,created_by
      FROM chatbot_assistant_revisions WHERE id='chat'`);
    answer = { verdict: 'reply', confidence: 1 };
    const before = wire.length;
    const result = await run({ ...input, revisionId: 'one-model-call', batchId: 'budget-judge', judge: {} });
    expect(result.reason).toBe('model_budget_exhausted');
    expect(wire.length - before).toBe(1);
  });

  it.each(['chat', 'responses'])(
    'maps only trigger references and restores the original proposal for %s',
    async (revisionId) => {
      answer = {
        decision: 'reply',
        reason: 'closing_ack',
        messages: ['A', 'B', 'C', 'D'],
        reaction: { kind: 'like', target: 'm1' },
      };
      const batch = { ...input, revisionId, batchId: 'batch-' + revisionId };
      const result = await run(batch);
      expect(result).toMatchObject({
        decision: 'reply',
        text: 'A\nB\nC\nD',
        replyPlan: { version: 1, messages: ['A', 'B', 'C\nD'], reaction: { kind: 'like', targetMessageId: 'a' } },
      });
      const request = wire.at(-1)!;
      expect(request.path).toContain(revisionId === 'chat' ? '/chat/completions' : '/responses');
      expect(request.messages[0].content).toContain('Quy tắc [YÊU]');
      expect(request.messages[0].content).not.toContain('{{reply.');
      expect(request.messages[0].content).not.toMatch(/Lời chào|Yêu cầu thả tim hoặc thích|When a price, policy/);
      const data = JSON.parse(request.messages[1].content);
      expect(data.triggers.map((v: { ref: string }) => v.ref)).toEqual(['m1', 'm2']);
      expect(data.reactionTargets).toEqual(['m1', 'm2']);
      expect(data.history[1].quotedSpeaker).toBe(data.history[0].speaker);
      expect(data.triggers[0].speaker).not.toBe(data.history[0].speaker);
      expect(JSON.stringify(data)).not.toContain('uid-');
      const n = wire.length;
      expect(await run(batch)).toEqual(result);
      expect(wire.length).toBe(n);
    },
  );

  it.each(['chat', 'responses'])('uses the same ordered contract with %s', async revisionId => {
    answer = { decision: 'reply', reason: 'answered', actions: [
      { ref: 'reply', type: 'text', text: 'Dạ, em đang nghe ạ.' },
      { ref: 'ack', type: 'reaction', kind: 'heart', target: 'm2' },
    ] };
    const ordered = { ...input, revisionId, botConfig: { ...cfg, actionPlanning: 'ordered' as const } };
    const before = wire.length;
    expect(await run(ordered)).toMatchObject({ decision: 'reply', replyPlan: {
      version: 3, actions: [{ ref: 'reply', type: 'text' }, { ref: 'ack', type: 'reaction', targetMessageId: 'b' }],
    } });
    expect(wire.length - before).toBe(1);
    expect(wire.at(-1)?.messages[0].content).toContain('actions là danh sách theo thứ tự gửi');
    answer = '{invalid';
    expect(await run(ordered)).toMatchObject({ decision: 'needs_staff', reason: 'invalid_reply_plan' });
  });

  it('repairs one invalid scope reference without executing tools or weakening validation', async () => {
    const simulation = { ...input, kind: 'simulation' as const, threadId: undefined, triggerIds: [],
      text: 'Cho em xin tài liệu.', botConfig: { ...cfg, actionPlanning: 'ordered' as const } };
    const response = {
      decision: 'reply', reason: 'clarify_media',
      actions: [{ ref: 'question', type: 'text', text: 'Anh/chị muốn tài liệu về khóa nào ạ?' }],
      mediaIntent: { kind: 'open', sourceRef: 'm1', purpose: 'file', missing: ['subjects'], questionRef: 'question' },
    };
    const invalid = { ...response, mediaIntent: { ...response.mediaIntent, scopeRef: 'm1' } };
    const before = wire.length;
    answer = (messages: { content: string }[]) =>
      messages.at(-1)?.content.includes('media_intent_scope_ref') ? response : invalid;
    expect(await run(simulation)).toMatchObject({ decision: 'reply', replyPlan: { version: 3, actions: response.actions } });
    expect(wire.length - before).toBe(2);
    expect(wire.at(-1)?.messages.at(-1)?.content).toContain('media_intent_scope_ref');
    expect(wire.at(-1)?.tools).toEqual([]);

    answer = invalid;
    const repeated = wire.length;
    expect(await run(simulation)).toMatchObject({ decision: 'needs_staff', reason: 'media_unavailable' });
    expect(wire.length - repeated).toBe(2);
  });

  it('revokes a queued ordered response if its older intent evidence changes', async () => {
    const { getRun } = await import('../src/modules/chatbot/engine/store.js');
    const { evidenceAvailable } = await import('../src/modules/chatbot/engine/context.js');
    const { messageDigest } = await import('../src/modules/chatbot/engine/inputs.js');
    const text = 'Cho em xin tài liệu đã nói trước đó.';
    answer = { decision: 'reply', reason: 'answered', actions: [{ ref: 'text', type: 'text', text: 'Dạ, em nghe ạ.' }] };
    const runResult = await run({ ...input, botConfig: { ...cfg, actionPlanning: 'ordered' } });
    const row = await getRun('org', runResult.id);
    const id = 'older-unpinned-request';
    await db.pool.query(`INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,sent_at)
      VALUES($1,'thread','contact','uid-B',$2,now()-interval '14 days')`, [id, text]);
    expect(row.pins).not.toContainEqual(expect.objectContaining({ id }));
    await db.pool.query(`INSERT INTO chatbot_steps(org_id,run_id,kind,name,status,detail)
      VALUES('org',$1,'policy','media_intent','ok',$2)`, [row.id, {
      grounding: { scope: { subjects: [], campuses: [], terms: [], variants: [] }, entries: [] },
      contextEvidence: [{ id, hash: messageDigest(text) }],
    }]);
    expect(await evidenceAvailable(row, false)).toBe(true);
    await db.pool.query('UPDATE messages SET is_deleted=true WHERE id=$1', [id]);
    expect(await evidenceAvailable(row, false)).toBe(false);
  });

  it('keeps the preceding promise even at the 40-input limit and blocks an unsupported later price', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => 'new-' + i);
    await db.pool.query(
      `INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,sent_at)
      SELECT id,'thread','contact','uid-B','Hsk',now()+interval '1 day' FROM unnest($1::text[]) id`,
      [ids],
    );
    answer = {
      decision: 'reply',
      reason: 'answer',
      messages: ['Xin chào', 'Lớp HSK3', 'Học phí 99 triệu'],
      reaction: null,
    };
    expect(await run({ ...input, triggerIds: ids })).toMatchObject({
      decision: 'needs_staff',
      reason: 'missing_evidence',
      replyPlan: { messages: [], reaction: null },
    });
    const data = JSON.parse(wire.at(-1)!.messages[1].content);
    expect(data.history.map((v: { content: string }) => v.content)).toContain('Em gửi lịch nhé?');
    expect(data.triggers).toHaveLength(40);
  });

  it("excludes undeliverable targets and validates the provider's turn-level closing judgement", async () => {
    answer = { decision: 'reply', reason: 'closing_ack', messages: [], reaction: { kind: 'like', target: 'm1' } };
    await db.pool
      .query(`INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,zalo_msg_id,sent_at)
      VALUES('invalid-target','thread','contact','uid-B','Ok','local-only',now())`);
    expect(await run({ ...input, triggerIds: ['invalid-target'] })).toMatchObject({
      decision: 'silent',
      replyPlan: { messages: [], reaction: null },
    });
    expect(JSON.parse(wire.at(-1)!.messages[1].content).reactionTargets).toEqual([]);
    const simulation = { ...input, kind: 'simulation' as const, threadId: undefined, triggerIds: [] };
    expect(await run({ ...simulation, text: 'Cảm ơn nhưng mình đủ thông tin rồi' })).toMatchObject({
      decision: 'reply',
      replyPlan: { version: 1, messages: [], reaction: { kind: 'like', targetMessageId: 'simulation:m1' } },
    });
    expect(JSON.parse(wire.at(-1)!.messages[1].content)).not.toHaveProperty('mediaContext');
    answer = { decision: 'reply', reason: 'open_request', messages: [], reaction: { kind: 'like', target: 'm1' } };
    for (const text of ['Cảm ơn, em hỏi thêm hồ sơ gồm gì?', 'Ok nhưng chưa nhận lịch'])
      expect(await run({ ...input, kind: 'simulation', threadId: undefined, triggerIds: [], text })).toMatchObject(
        { decision: 'needs_staff', replyPlan: { messages: [], reaction: null } },
      );
  });

  it('batches four rapid HSK fragments with the preceding question into one provider turn and one draft', async () => {
    const { observeMessage } = await import('../src/modules/chatbot/inbound.js');
    const { processNext } = await import('../src/modules/chatbot/worker.js');
    const { transaction } = await import('../src/modules/chatbot/store.js');
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    const nick = 'burst-nick',
      conversation = 'burst-thread',
      peer = 'burst-peer';
    const preceding = 'Anh đang chuẩn bị thi chứng chỉ nào và ở cấp độ nào ạ?';
    const fragments = ['Hsk', 'Cho a', '3', 'Sắp thi'];
    const ids = ['burst-z', 'burst-a', 'burst-y', 'burst-b'];
    await db.pool.query(
      `INSERT INTO zalo_accounts(id,org_id,owner_user_id,privacy_mode) VALUES($1,'org','manager','sub')`,
      [nick],
    );
    await db.pool.query(
      `INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id)
      VALUES($1,'org','zalo_personal',$1,$1)`,
      [nick],
    );
    await db.pool.query(
      `INSERT INTO chatbot_bots(id,org_id,assistant_id,name,mode,enabled,enabled_at,config,principal_id)
      VALUES('burst-bot','org','assistant','Advisor','draft',true,now()-interval '1 hour',$1,'manager')`,
      [cfg],
    );
    await db.pool.query("INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('org',$1,'burst-bot')", [
      nick,
    ]);
    await db.pool.query(
      `INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id)
      VALUES($1,'org',$2,$3)`,
      [conversation, nick, peer],
    );
    await db.pool.query(
      `INSERT INTO messages(id,conversation_id,sender_type,content,sent_at)
      VALUES('burst-previous',$1,'self',$2,now()-interval '1 minute')`,
      [conversation, preceding],
    );

    // PostgreSQL now() is fixed throughout the transaction: all four events arrive in the same collection window.
    await transaction('org', async (tx) => {
      for (const [index, content] of fragments.entries()) {
        const id = ids[index],
          remote = String(7100 + index);
        await tx.$executeRaw`INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,zalo_msg_id,sent_at)
          VALUES(${id},${conversation},'contact',${peer},${content},${remote},now())`;
        await observeMessage(tx, 'org', conversation, id, {
          accountId: nick,
          threadId: peer,
          threadType: 'user',
          senderUid: peer,
          senderName: 'Khách',
          content,
          contentType: 'text',
          msgId: remote,
          timestamp: Date.now(),
          isSelf: false,
        });
      }
    });
    const clock = await db.pool.query(
      `SELECT extract(epoch FROM ready_at-batch_started_at)::int seconds
      FROM chatbot_threads WHERE conversation_id=$1`,
      [conversation],
    );
    expect(clock.rows).toEqual([{ seconds: 5 }]);
    await db.pool.query('UPDATE chatbot_threads SET ready_at=now() WHERE conversation_id=$1', [conversation]);

    // Script only the external model answer. Ingress, batching, prompt assembly, persistence and draft creation are real.
    const text = 'Anh sắp thi HSK 3. Anh muốn ôn phần nào trước ạ?';
    answer = { decision: 'reply', reason: 'answer', messages: [text], reaction: null };
    const calls = wire.length;
    const next = () => withTenant('org', () => processNext('org', nick));
    expect(await next()).toBe(true);
    expect(await next()).toBe(false);
    expect(wire).toHaveLength(calls + 1);
    const data = JSON.parse(wire[calls].messages[1].content);
    expect(data.history.map((line: { content: string }) => line.content)).toEqual([preceding]);
    expect(data.triggers.map((line: { ref: string; content: string }) => [line.ref, line.content])).toEqual(
      fragments.map((content, index) => ['m' + (index + 1), content]),
    );
    const rows = await db.pool.query(
      `SELECT r.trigger_ids,r.reply_plan,d.run_id FROM chatbot_runs r
      LEFT JOIN chatbot_drafts d ON d.run_id=r.id WHERE r.thread_id=$1`,
      [conversation],
    );
    expect(rows.rows).toEqual([
      {
        trigger_ids: ids,
        reply_plan: { version: 1, messages: [text], reaction: null },
        run_id: expect.any(String),
      },
    ]);
  });

  it('makes promised course information available to a one-word follow-up', async () => {
    const { approvedReplyGrounded } = await import('../src/modules/chatbot/engine/context.js');
    await db.pool.query(`INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id)
      VALUES('schedule-thread','org','nick','peer-schedule');
      INSERT INTO messages(id,conversation_id,sender_type,content,sent_at)
      VALUES('offer','schedule-thread','self','Em gửi lịch HSK3 nhé?',now()-interval '1 minute'),
        ('accepted','schedule-thread','contact','Ok',now());
      INSERT INTO chatbot_documents(id,org_id,title,created_by) VALUES('schedule','org','Lịch học HSK3','manager');
      INSERT INTO chatbot_document_versions(id,org_id,document_id,revision,filename,mime,content_hash,original,state,effective_from)
        VALUES('schedule-v1','org','schedule',1,'schedule.txt','text/plain','fixture','fixture','published',now());
      INSERT INTO chatbot_document_chunks(id,org_id,version_id,position,locator,text,words,heading_words)
        VALUES('schedule-c1','org','schedule-v1',0,'{}','Lịch học HSK3 thứ Hai lúc 19h','{lich,hoc,hsk3}','{hsk3}')`);
    answer = {
      decision: 'reply',
      reason: 'accepted_offer',
      messages: ['Thứ Hai lúc 19h ạ.'],
      reaction: null,
    };
    const result = await run({
      ...input,
      threadId: 'schedule-thread',
      triggerIds: ['accepted'],
      policyContext: { ...input.policyContext!, group: false },
    });
    expect(result).toMatchObject({
      decision: 'reply',
      replyPlan: { messages: ['Thứ Hai lúc 19h ạ.'] },
    });
    const plan = { version: 1 as const, messages: ['Thứ Hai lúc 19h ạ.'], reaction: null };
    await expect(approvedReplyGrounded('org', result.id, plan, false)).resolves.toBe(true);
    await expect(approvedReplyGrounded('org', result.id, {
      ...plan,
      messages: ['Thứ Hai lúc 20h ạ.'],
    }, false)).resolves.toBe(false);
    const request = wire.at(-1)!.messages;
    expect(request[0].content).toContain('Giữ lời hứa ngay trước lượt khách xác nhận.');
    const data = JSON.parse(request[1].content);
    expect(data.history[0].content).toBe('Em gửi lịch HSK3 nhé?');
    expect(data.triggers[0].content).toBe('Ok');
    expect(data.evidence[0].chunkId).toBe('schedule-c1');
  });

  it.each(['chat', 'responses'])('selects an attachment-only schedule and replays its pinned source via %s', async revisionId => {
    const { getRun } = await import('../src/modules/chatbot/engine/store.js');
    const { approvedReplyGrounded } = await import('../src/modules/chatbot/engine/context.js');
    const threadId = 'media-' + revisionId, messageId = 'request-' + revisionId;
    const assetId = 'asset-' + revisionId, blobId = 'blob-' + revisionId, publication = 'pub-' + revisionId;
    const version = 'version-' + revisionId, ref = publication + ':' + assetId;
    const hash = (revisionId === 'chat' ? 'a' : 'b').repeat(64);
    await db.pool.query("INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES($1,'org','nick',$1)",
      [threadId]);
    await db.pool.query(`INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,sent_at)
        VALUES($1,$2,'contact','guest','Cho em xin lịch học HSK3 An Lạc kỳ 2',now())`, [messageId, threadId]);
    await db.pool.query(`INSERT INTO media_assets(id,org_id,kind,name,visibility,source,updated_at)
      VALUES($1,'org','file','schedule.pdf','public','upload',now())`, [assetId]);
    await db.pool.query(`INSERT INTO media_blobs(id,org_id,asset_id,content_hash,minio_key,public_url,mime_type,size_bytes)
      VALUES($1,'org',$2,$3,$4,'https://invalid.test/object','application/pdf',120)`, [blobId, assetId, hash, 'org/shared/2026/12/' + blobId + '.pdf']);
    await db.pool.query(`INSERT INTO chatbot_media_publications(revision_id,org_id,id,assistant_id,account_id,revision,state,purpose,subject,terms,metadata,effective_from,published_by)
      VALUES($1,'org',$2,'assistant','nick',1,'published','schedule','HSK3','{lich,hsk3,an,lac,ky,2}',$3,now(),'manager')`,
      [version, publication, { name: 'Lịch nhập học An Lạc', description: 'Lịch cho lớp HSK3',
        situation: 'Khi hỏi lịch', audience: 'direct', aliases: [], campus: 'An Lạc', term: 'Kỳ 2', variant: null,
        source: 'Lịch đào tạo', sourceVersion: '2026.2' }]);
    await db.pool.query(`INSERT INTO chatbot_media_publication_items(org_id,revision_id,asset_id,blob_id,position,required,snapshot)
      VALUES('org',$1,$2,$3,0,false,$4)`, [version, assetId, blobId, {
      ownerUserId: null, ownerFolder: 'shared', sourceAccountId: null, source: 'upload', variantType: 'original',
      originalHash: hash, contentHash: hash, mimeType: 'application/pdf', sizeBytes: 120,
      kind: 'file', filename: 'schedule.pdf', description: 'Lịch khóa HSK3',
    }]);
    const turn = { ...input, revisionId, threadId, triggerIds: [messageId],
      policyContext: { ...input.policyContext!, group: false } };
    vi.stubEnv('CHATBOT_MEDIA_ENABLED', 'true');
    try {
      answer = { decision: 'reply', reason: 'provided_schedule', messages: [], reaction: null, media: [{ id: ref }] };
      const first = await run(turn);
      expect(first).toMatchObject({ decision: 'reply', text: '', replyPlan: {
        version: 2, messages: [], reaction: null, media: [{ id: publication, assetId, version }],
      } });
      expect(JSON.parse(wire.at(-1)!.messages[1].content).mediaContext.candidates)
        .toContainEqual(expect.objectContaining({ id: ref, campus: 'An Lạc', term: 'Kỳ 2' }));
      if (revisionId === 'chat') await expect(approvedReplyGrounded('org', first.id, first.replyPlan, false)).resolves.toBe(true);
      const original = await getRun('org', first.id);
      const replay = { ...turn, kind: 'replay' as const, originId: first.id, historical: true, pins: original.pins };
      expect(await run(replay)).toMatchObject({ decision: 'reply', replyPlan: first.replyPlan });
      const wrongVersion = version + '-other', wrongPublication = publication + '-other';
      await db.pool.query(`INSERT INTO chatbot_media_publications(revision_id,org_id,id,assistant_id,account_id,revision,state,purpose,subject,terms,metadata,effective_from,published_by)
        SELECT $1,org_id,$2,assistant_id,account_id,revision,state,purpose,subject,terms,
          jsonb_set(metadata,'{campus}','"Đà Nẵng"'),effective_from,published_by
        FROM chatbot_media_publications WHERE revision_id=$3`, [wrongVersion, wrongPublication, version]);
      await db.pool.query(`INSERT INTO chatbot_media_publication_items(org_id,revision_id,asset_id,blob_id,position,required,snapshot)
        SELECT org_id,$1,asset_id,blob_id,position,required,snapshot FROM chatbot_media_publication_items WHERE revision_id=$2`,
      [wrongVersion, version]);
      answer = { ...answer as Record<string, unknown>, messages: ['Em gửi ảnh và tệp đính kèm.'],
        media: [{ id: ref }, { id: wrongPublication + ':' + assetId }] };
      expect(await run(turn)).toMatchObject({ decision: 'needs_staff', reason: 'media_unavailable' });
      answer = { ...answer as Record<string, unknown>, messages: ['Bạn muốn xác nhận kỳ nào ạ?'] };
      vi.stubEnv('CHATBOT_MEDIA_AUTO_ENABLED', 'true');
      expect(await run({ ...turn, mode: 'auto' })).toMatchObject({ decision: 'reply', replyPlan: { version: 1 } });
      expect(JSON.parse(wire.at(-1)!.messages[1].content).mediaContext.candidates).toEqual([]);
      const allowed = { ...turn, mode: 'auto' as const, botConfig: { ...cfg, mediaAutoPurposes: ['schedule'] } };
      answer = { ...answer as Record<string, unknown>, messages: [], media: [{ id: ref }] };
      expect(await run(allowed)).toMatchObject({ decision: 'reply', replyPlan: { version: 2 } });
      answer = { decision: 'reply', reason: 'answered', messages: ['Bạn muốn xác nhận kỳ nào ạ?'], reaction: null };
      expect(await run({ ...allowed, botConfig: { ...allowed.botConfig, mediaSuggestions: false } }))
        .toMatchObject({ decision: 'needs_staff', reason: 'missing_evidence', replyPlan: { version: 1 } });
      expect(JSON.parse(wire.at(-1)!.messages[1].content)).not.toHaveProperty('mediaContext');
      vi.stubEnv('CHATBOT_MEDIA_AUTO_ENABLED', 'false');
      await db.pool.query("UPDATE chatbot_media_publications SET state='revoked',retired_at=now() WHERE revision_id=$1", [version]);
      if (revisionId === 'chat') await expect(approvedReplyGrounded('org', first.id, first.replyPlan, false)).resolves.toBe(false);
      expect(await run(replay)).toMatchObject({ decision: 'needs_staff', reason: 'replay_snapshot_unavailable' });
    } finally {
      vi.stubEnv('CHATBOT_MEDIA_ENABLED', 'false');
      vi.stubEnv('CHATBOT_MEDIA_AUTO_ENABLED', 'false');
    }
  });

  it('replays original bot aliases and pinned speakers after a revision change while current replay uses the new catalog', async () => {
    const { replay } = await import('../src/modules/chatbot/engine/replay.js');
    const { getRun } = await import('../src/modules/chatbot/engine/store.js');
    const { actorViewer } = await import('../src/modules/chatbot/catalog/scope.js');
    await db.pool.query(
      `INSERT INTO chatbot_accounts(id,org_id,kind,external_id,zalo_account_id) VALUES('nick','org','zalo_personal','nick','nick')`,
    );
    await db.pool.query(
      `INSERT INTO chatbot_bots(id,org_id,assistant_id,name,enabled,mode,config,principal_id)
      VALUES('bot','org','assistant','Advisor',true,'draft',$1,'manager')`,
      [cfg],
    );
    await db.pool.query(`INSERT INTO chatbot_bindings(org_id,account_id,bot_id) VALUES('org','nick','bot')`);
    await db.pool.query(
      `INSERT INTO chatbot_bot_revisions(org_id,bot_id,revision,snapshot) VALUES('org','bot',1,$1)`,
      [{ config: cfg }],
    );
    answer = { decision: 'reply', reason: 'closing_ack', messages: [], reaction: { kind: 'heart', target: 'm1' } };
    const original = await getRun('org', (await run({ ...input, botId: 'bot', botRevision: 1 })).id);
    const priorData = JSON.parse(wire.at(-1)!.messages[1].content);
    const next = parseConfig({
      ...cfg,
      replyBehavior: { ...cfg.replyBehavior, aliases: { ...cfg.replyBehavior!.aliases, heart: '[THANKS]' } },
    });
    await db.pool.query("UPDATE chatbot_bots SET revision=2,config=$1 WHERE id='bot'", [next]);
    const viewer = () => actorViewer('org', 'manager', true);
    for (const [revision, alias] of [
      ['original', '[YÊU]'],
      ['current', '[THANKS]'],
    ]) {
      const result = await replay(viewer, original, { revision });
      expect(result).toMatchObject({
        decision: 'reply',
        replyPlan: { messages: [], reaction: { kind: 'heart', targetMessageId: 'a' } },
      });
      expect(wire.at(-1)!.messages[0].content).toContain('Quy tắc ' + alias);
      const data = JSON.parse(wire.at(-1)!.messages[1].content);
      expect(data.history).toEqual(priorData.history);
      expect(data.triggers).toEqual(priorData.triggers);
    }
    expect((await db.pool.query('SELECT count(*)::int n FROM chatbot_deliveries')).rows[0].n).toBe(0);
  });

  it('hides every part when a pinned message is recalled during generation', async () => {
    await db.pool
      .query(`INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,zalo_msg_id,sent_at)
      VALUES('recalled','thread','contact','uid-B','Chào bạn','904',now())`);
    answer = {
      decision: 'reply',
      reason: 'answer',
      messages: ['Một', 'Hai'],
      reaction: { kind: 'heart', target: 'm1' },
    };
    whileAnswering = () => db.pool.query("UPDATE messages SET is_deleted=true WHERE id='recalled'");
    try {
      expect(await run({ ...input, triggerIds: ['recalled'] })).toMatchObject({
        decision: 'needs_staff',
        reason: 'evidence_unavailable',
        text: '',
        replyPlan: { messages: [], reaction: null },
      });
    } finally {
      whileAnswering = undefined;
    }
  });

  it('returns the committed proposal if a concurrent completion wins', async () => {
    const saved = { version: 1, messages: ['Tin đã ghim'], reaction: { kind: 'like', targetMessageId: 'b' } };
    answer = { decision: 'reply', reason: 'answer', messages: ['Tin muộn'], reaction: null };
    whileAnswering = () =>
      db.pool.query(
        `UPDATE chatbot_runs SET decision='reply',reason='answer',text='Tin đã ghim',
      reply_plan=$1,finished_at=now() WHERE batch_id='competing'`,
        [saved],
      );
    try {
      expect(await run({ ...input, batchId: 'competing' })).toMatchObject({
        decision: 'reply',
        text: 'Tin đã ghim',
        replyPlan: saved,
      });
    } finally {
      whileAnswering = undefined;
    }
  });

  it('checks the edited draft against its pinned question and factual sources before approving', async () => {
    const { approvedReplyGrounded } = await import('../src/modules/chatbot/engine/context.js');
    await db.pool
      .query(`INSERT INTO messages(id,conversation_id,sender_type,sender_uid,content,zalo_msg_id,sent_at)
      VALUES('fees-question','thread','contact','uid-B','Học phí HSK3?','905',now());
      INSERT INTO chatbot_documents(id,org_id,title,created_by) VALUES('fees','org','Bảng học phí HSK3','manager');
      INSERT INTO chatbot_document_versions(id,org_id,document_id,revision,filename,mime,content_hash,original,state,effective_from)
        VALUES('fees-v1','org','fees',1,'fees.txt','text/plain','fixture','fixture','published',now());
      INSERT INTO chatbot_document_chunks(id,org_id,version_id,position,locator,text,words,heading_words)
        VALUES('fees-c1','org','fees-v1',0,'{}','Học phí HSK3 là 1 triệu đồng','{hoc,phi,hsk3}','{hsk3}')`);
    answer = { decision: 'reply', reason: 'answer', messages: ['HSK3 học phí 1 triệu đồng'], reaction: null };
    const original = await run({ ...input, triggerIds: ['fees-question'] });
    expect(original.decision).toBe('reply');
    const check = (messages: string[]) =>
      approvedReplyGrounded('org', original.id, { version: 1, messages, reaction: null });
    expect(await check(['Lớp HSK3', 'Học phí 1.000.000 đồng'])).toBe(true);
    expect(await check(['Lớp HSK3', 'Học phí 1.000.000 đồng', 'Cọc 900k'])).toBe(false);
    await db.pool.query("UPDATE chatbot_document_versions SET state='revoked' WHERE id='fees-v1'");
    expect(await check(['Lớp HSK3', 'Học phí 1.000.000 đồng'])).toBe(false);
  });

  it('rejects invalid action criteria before saving a regression case', async () => {
    const { default: Fastify } = await import('fastify');
    const { default: jwt } = await import('@fastify/jwt');
    const { signFixtureAccess } = await import('./auth-session-fixture.js');
    const { registerEngineRoutes } = await import('../src/modules/chatbot/engine/routes.js');
    const app = Fastify();
    try {
      await app.register(jwt, { secret: 'contextual-engine-fixture-secret' });
      await app.register(registerEngineRoutes);
      const origin = await run({ ...input, blockedReason: 'fixture' });
      const authorization = 'Bearer ' + (await signFixtureAccess(app, db.pool, 'manager', 'org'));
      const save = (criteria: object) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/chatbot/runs/' + origin.id + '/cases',
          headers: { authorization },
          payload: { expectedVerdict: 'reply', ...criteria },
        });
      for (const bad of [
        { expectedMessageCount: '11' },
        { expectedReaction: 'smile' },
        { expectedReactionTarget: '0' },
        { expectedReactionTarget: 41 },
        { expectedMessageCount: 0 },
      ])
        expect((await save(bad)).statusCode).toBe(422);
      const expected = { expectedMessageCount: '0', expectedReaction: 'heart', expectedReactionTarget: '40' };
      const good = await save(expected);
      expect(good.statusCode, good.body).toBe(200);
      expect(good.json().expectation).toMatchObject(expected);
    } finally {
      await app.close();
    }
  });

  it('keeps free-text simulation targets separate from channel IDs and owner instructions', async () => {
    answer = { decision: 'reply', reason: 'closing_ack', messages: [], reaction: { kind: 'heart', target: 'm1' } };
    expect(
      await run({ ...input, threadId: undefined, triggerIds: [], kind: 'simulation', text: 'Ok' }),
    ).toMatchObject({
      decision: 'reply',
      replyPlan: { messages: [], reaction: { targetMessageId: 'simulation:m1' } },
    });
    answer = { decision: 'reply', text: 'Dạ' };
    expect(
      await run({ ...input, threadId: undefined, triggerIds: [], kind: 'owner', text: 'Xin chào' }),
    ).toMatchObject({ decision: 'reply', text: 'Dạ' });
    expect(wire.at(-1)!.messages[0].content).not.toMatch(/\{\{reply\.|\[YÊU\]/);
    expect((await db.pool.query('SELECT count(*)::int n FROM chatbot_deliveries')).rows[0].n).toBe(0);
  });
});
