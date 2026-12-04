import { describe, expect, it, vi } from 'vitest';
import { catalogApp } from './chatbot-assistant-fixture.js';

vi.mock('../src/modules/ai/providers/openai-compat.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/ai/providers/openai-compat.js')>(),
  openaiTurn: vi.fn(),
}));

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('Zalo profile tools on PostgreSQL', () => {
  const fixture = catalogApp({ bots: true });

  it('links the first outbound echo after phone lookup without creating a Friend or overwriting a named contact', async () => {
    const { handleIncomingMessage } = await import('../src/modules/chat/message-handler.js');
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    const { fillZaloContactIdentity, rememberZaloPhoneIdentity } = await import('../src/modules/contacts/zalo-contact-identity.js');
    const org = fixture.org(), account = fixture.account(), pool = fixture.pool();
    const peer = '521002';
    await pool.query(`INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id)
      VALUES('lookup-chat',$1,$2,'user',$3)`, [org, account, peer]);
    await withTenant(org, async () => {
      rememberZaloPhoneIdentity(org, account, peer, { zaloName: 'Khách tra số', avatar: 'https://photo.zdn.vn/lookup' });
      const message = await handleIncomingMessage({
        accountId: account, senderUid: '88001', senderName: 'Tên của nick gửi',
        threadId: peer, threadType: 'user', isSelf: true, timestamp: Date.now(),
        msgId: '91031', content: 'Tin kiểm thử', contentType: 'text', throwOnFailure: true,
      });
      expect(message?.conversationId).toBe('lookup-chat');
      expect(message?.contactId).toBeTruthy();
      await fillZaloContactIdentity(org, message!.contactId!, { zaloName: 'Tên khác', avatar: 'https://photo.zdn.vn/other' });
    });
    expect((await pool.query(`SELECT c.full_name, c.avatar_url, (SELECT count(*)::int FROM friends f WHERE f.contact_id=c.id) friends
      FROM conversations v JOIN contacts c ON c.id=v.contact_id WHERE v.id='lookup-chat'`)).rows)
      .toEqual([{ full_name: 'Khách tra số', avatar_url: 'https://photo.zdn.vn/lookup', friends: 0 }]);
  });

  it('processes opted-in DM and group messages, redacts identifiers and confirms shared-scope writes once', async () => {
    vi.stubEnv('CHATBOT_ENABLED', 'true');
    vi.stubEnv('CHATBOT_LIVE_SEND_ENABLED', 'true');
    const { handleIncomingMessage } = await import('../src/modules/chat/message-handler.js');
    const { processNext } = await import('../src/modules/chatbot/worker.js');
    const { dispatchNext } = await import('../src/modules/chatbot/delivery.js');
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    const { zaloPool } = await import('../src/modules/zalo/zalo-pool.js');
    const { openaiTurn } = await import('../src/modules/ai/providers/openai-compat.js');
    const model = vi.mocked(openaiTurn);
    const account = fixture.account(), org = fixture.org(), pool = fixture.pool();
    await pool.query("UPDATE zalo_accounts SET zalo_uid='88001' WHERE id=$1", [account]);
    const document = await fixture.call('POST', '/documents', {
      accountId: account, title: 'Quy trình nội bộ', text: 'Quy trình nội bộ có mã CRM-PRIVATE-DOCUMENT-42.',
    });
    expect(document.statusCode, document.body).toBe(201);
    const { id: documentId, versionId } = document.json();
    expect((await fixture.call('GET', `/documents/versions/${versionId}/preview`)).statusCode).toBe(200);
    expect((await fixture.call('POST', `/documents/versions/${versionId}/publish`, {})).statusCode).toBe(200);
    const { searchDocuments } = await import('../src/modules/chatbot/catalog/knowledge.js');
    const hits = await withTenant(org, () => searchDocuments({ orgId: org, accountId: account }, 'Quy trình nội bộ'));
    expect(hits[0]?.text).toContain('CRM-PRIVATE-DOCUMENT-42');
    const created = await fixture.call('POST', '/assistants', {
      name: 'Hồ sơ Zalo', provider: 'openai', model: 'gpt-4.1-mini', customerProfiles: true,
      documentIds: [documentId], maxModelCalls: 2, maxToolCalls: 1,
    });
    expect(created.statusCode, created.body).toBe(201);
    const draft = created.json();
    const published = await fixture.call('POST', '/assistants/' + draft.id + '/publish', { expectedRevision: draft.revision });
    expect(published.statusCode, published.body).toBe(200);
    const botResponse = await fixture.call('POST', '/bots', {
      name: 'Hồ sơ', assistantId: draft.id, accountIds: [account], mode: 'auto',
      config: { audience: 'all', groups: [{ chatId: 'group-zalo', accountId: account }], replyWhen: 'mention', waitSeconds: 0, typing: false },
      confirmRisk: true,
    });
    expect(botResponse.statusCode, botResponse.body).toBe(200);
    const bot = botResponse.json().bot;
    const session = vi.spyOn(zaloPool, 'getApi').mockReturnValue({} as never);
    const enable = await fixture.call('POST', '/bots/' + bot.id + '/enable', { expectedRevision: bot.revision, confirmRisk: true });
    expect(enable.statusCode, enable.body).toBe(200);
    let msgId = 90200;
    const incoming = async (content: string, sender = '41001', group = false, mention = false, backfill = false, groupId = 'group-zalo', quote?: unknown) => {
      const message = await withTenant(org, () => handleIncomingMessage({
        accountId: account, senderUid: sender, senderName: 'Fixture sender',
        threadId: group ? groupId : sender, threadType: group ? 'group' : 'user',
        content, contentType: 'text', msgId: String(++msgId), timestamp: Date.now(), isSelf: false,
        mentions: mention ? [{ uid: '88001', pos: 0, len: 4, type: 0 }] : undefined, isBackfill: backfill, quote,
      }));
      expect(message?.message.id).toBeTruthy();
      if (!backfill) expect(await withTenant(org, () => processNext(org, account))).toBe(true);
      const [run] = (await pool.query('SELECT id,text,reason FROM chatbot_runs WHERE trigger_ids ? $1', [message!.message.id])).rows;
      return { message: message!.message, run };
    };
    const asTool = (name: string, args: Record<string, unknown>) => {
      const calls = [{ id: 'call1', name, args }];
      model.mockImplementationOnce(async request => {
        expect(request.tools.some(tool => tool.function.name === name)).toBe(true);
        expect(JSON.stringify(request.messages)).not.toContain('123456001234');
        return { text: '', calls, model: 'gpt-4.1-mini', usage: {}, message: { role: 'assistant', content: null } };
      });
    };
    const confirmation = (run: { text: string }) => 'Xác nhận ' + /Xác nhận ([A-F0-9]{8})/.exec(run.text)?.[1];
    let sentId = 93000;
    const send = vi.fn(async () => String(++sentId));
    const client = {};
    const transport = { session: () => client, send, allowed: async () => true, sent: () => {} };
    const expectGroupDelivery = async (run: { id: string; text: string }) => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const [delivery] = (await pool.query('SELECT status FROM chatbot_deliveries WHERE run_id=$1', [run.id])).rows;
        if (delivery?.status !== 'queued') break;
        await withTenant(org, () => dispatchNext(org, account, transport));
      }
      expect(send).toHaveBeenCalledWith(expect.anything(), run.text, 'group-zalo', true);
      const [delivery] = (await pool.query('SELECT status,remote_id FROM chatbot_deliveries WHERE run_id=$1', [run.id])).rows;
      expect(delivery.status).toBe('accepted');
      return { ownerId: '88001', globalMsgId: Number(delivery.remote_id) };
    };
    try {
      const old = await incoming('CCCD 123456001234', '41001', false, false, true);
      expect(old.message.content).toBe('CCCD ••••••001234');
      expect(old.run).toBeUndefined();

      asTool('profile_create', { fullName: 'Đỗ Tường Vy', phone: '0902220551', cccdLast6: '001234' });
      const proposed = await incoming('Tạo hồ sơ Đỗ Tường Vy, SĐT 0902220551, CCCD 123456001234');
      expect(proposed.message.content).toContain('••••••001234');
      expect(proposed.run.text).toContain('Xác nhận');
      expect((await pool.query('SELECT count(*)::int n FROM customer_card_profiles')).rows[0].n).toBe(0);

      expect((await incoming(confirmation(proposed.run), '41002')).run.text).toContain('không còn hiệu lực');
      const accepted = await incoming(confirmation(proposed.run));
      expect(accepted.run.text).toContain('Đã lưu');
      expect((await incoming(confirmation(proposed.run))).run.text).toContain('đã được lưu');
      expect(model).toHaveBeenCalledTimes(1);
      const [customer] = (await pool.query('SELECT id, cccd_last6, spending_status FROM customer_card_profiles')).rows;
      expect(customer).toMatchObject({ cccd_last6: '001234', spending_status: 'UNKNOWN' });
      expect((await pool.query('SELECT count(*)::int n FROM customer_card_profiles')).rows[0].n).toBe(1);

      asTool('profile_search', { q: 'Do Tuong Vy', cccdLast6: '001234' });
      let answerInput: unknown;
      model.mockImplementationOnce(async request => {
        answerInput = { tools: request.tools, messages: request.messages.filter(message => message.role === 'tool') };
        const text = JSON.stringify({ decision: 'reply', text: 'Đã tìm thấy hồ sơ Đỗ Tường Vy.' });
        return { text, calls: [], model: 'gpt-4.1-mini', usage: {}, message: { role: 'assistant', content: text } };
      });
      const found = (await incoming('Tìm Do Tuong Vy, đuôi 001234')).run;
      expect(answerInput).toMatchObject({ tools: [], messages: [{ role: 'tool', content: expect.stringContaining(customer.id) }] });
      expect(found.text).toContain('Đỗ Tường Vy');

      asTool('profile_update', { spendingStatus: 'NOT_SPENT' });
      expect((await incoming('Chị Hà chưa chi tiêu')).run.text).toContain('tra cứu để xác định đúng một hồ sơ');

      asTool('profile_update', { spendingStatus: 'NOT_SPENT' });
      const spend = await incoming('Hồ sơ này chưa chi tiêu');
      expect(spend.run.text).toContain('Chưa chi tiêu');
      expect((await incoming(confirmation(spend.run))).run.text).toContain('Đã lưu');
      expect((await pool.query('SELECT spending_status,spending_confirmed_at FROM customer_card_profiles')).rows[0])
        .toMatchObject({ spending_status: 'NOT_SPENT', spending_confirmed_at: expect.any(Date) });

      asTool('profile_count', { spendingStatus: 'NOT_SPENT' });
      const group = await incoming('Bao nhiêu hồ sơ chưa chi tiêu?', '41001', true);
      expect(group.run.text).toContain('Chưa chi tiêu: 1');
      expect(group.run.text).not.toContain('Tường Vy');
      expect((await pool.query('SELECT count(*)::int n FROM chatbot_deliveries WHERE run_id=$1', [group.run.id])).rows[0].n).toBe(1);

      model.mockImplementationOnce(async request => {
        expect(JSON.stringify(request.messages)).not.toContain('CRM-PRIVATE-DOCUMENT-42');
        expect(request.tools.every(tool => tool.function.name.startsWith('profile_'))).toBe(true);
        const text = JSON.stringify({ decision: 'reply', reason: 'unknown', messages: ['Dạ, em chưa biết chắc ạ.'], reaction: null });
        return { text, calls: [], model: 'gpt-4.1-mini', usage: {}, message: { role: 'assistant', content: text } };
      });
      const unknown = (await incoming('Quy trình nội bộ là gì?', '41001', true)).run;
      expect(unknown.text, unknown.reason).toContain('em chưa biết');
      model.mockRejectedValueOnce(new Error('provider error'));
      const fallback = (await incoming('Alo', '41001', true)).run;
      expect(fallback.text).toContain('Em chưa xử lý được');
      expect((await pool.query('SELECT id FROM chatbot_assistance WHERE run_id=$1', [fallback.id])).rows).toEqual([]);

      asTool('profile_create', { fullName: 'Khách từ nhóm', phone: '0902220553', cccdLast6: '009876' });
      const groupProposal = await incoming('Tạo hồ sơ Khách từ nhóm, SĐT 0902220553, CCCD đuôi 009876', '41001', true);
      expect(groupProposal.run.text).toContain('Xác nhận');
      expect(groupProposal.run.text).not.toMatch(/Khách từ nhóm|0902220553|009876/);
      const proposalQuote = await expectGroupDelivery(groupProposal.run);
      expect((await pool.query('SELECT count(*)::int n FROM customer_card_profiles')).rows[0].n).toBe(1);
      const quotedOkay = (sender = '41001', inGroup = true, quote: unknown = proposalQuote) =>
        incoming('OK', sender, inGroup, false, false, 'group-zalo', quote);
      expect((await quotedOkay('41002')).run.text).toContain('không còn hiệu lực');
      const acknowledge = async () => {
        const text = JSON.stringify({ decision: 'reply', reason: 'ack', messages: ['Dạ.'], reaction: null });
        return { text, calls: [], model: 'gpt-4.1-mini', usage: {}, message: { role: 'assistant', content: text } };
      };
      model.mockImplementationOnce(acknowledge);
      expect((await quotedOkay('41001', false)).run.text).toBe('Dạ.');
      model.mockImplementationOnce(acknowledge);
      expect((await quotedOkay('41001', true, { ...proposalQuote, globalMsgId: '123', msg: groupProposal.run.text })).run.text)
        .toBe('Dạ.');
      model.mockImplementationOnce(acknowledge);
      expect((await incoming('OK', '41001', true)).run.text).toBe('Dạ.');
      expect((await pool.query('SELECT count(*)::int n FROM customer_card_profiles')).rows[0].n).toBe(1);
      const groupAccepted = await quotedOkay();
      expect(groupAccepted.run.text).toContain('Đã lưu');
      await expectGroupDelivery(groupAccepted.run);
      expect((await quotedOkay()).run.text).toContain('đã được lưu');
      await pool.query("UPDATE chatbot_operations SET created_at=now()-interval '11 minutes' WHERE run_id=$1", [groupProposal.run.id]);
      expect((await quotedOkay()).run.text).toContain('không còn hiệu lực');

      asTool('profile_search', { q: '0902220553' });
      model.mockImplementationOnce(async request => {
        expect(JSON.stringify(request.messages.filter(message => message.role === 'tool'))).not.toMatch(/0902220553|009876|Khách từ nhóm/);
        const text = JSON.stringify({ decision: 'reply', text: 'Đã tìm thấy hồ sơ.' });
        return { text, calls: [], model: 'gpt-4.1-mini', usage: {}, message: { role: 'assistant', content: text } };
      });
      expect((await incoming('Tìm hồ sơ SĐT 0902220553', '41001', true)).run.text).toContain('Đã xác định một hồ sơ');
      asTool('profile_update', { spendingStatus: 'SPENT' });
      const groupEdit = await incoming('Hồ sơ này đã chi tiêu', '41001', true);
      expect(groupEdit.run.text).toContain('Xác nhận');
      expect((await incoming(confirmation(groupEdit.run), '41001', true)).run.text).toContain('Đã lưu');

      const modelCalls = model.mock.calls.length;
      const outside = await incoming('@Bot Tạo hồ sơ', '41001', true, true, false, 'unselected-group');
      expect(outside.run.reason).toBe('profile_group_not_selected');
      expect(model).toHaveBeenCalledTimes(modelCalls);

      asTool('profile_contact_update', { email: 'vy@example.test' });
      const contactEdit = await incoming('Cập nhật email hồ sơ này thành vy@example.test');
      expect((await incoming(confirmation(contactEdit.run))).run.text).toContain('Đã lưu');
      expect((await pool.query('SELECT c.email FROM contacts c JOIN customer_card_profiles p ON p.contact_id=c.id WHERE p.id=$1', [customer.id])).rows)
        .toEqual([{ email: 'vy@example.test' }]);

      asTool('profile_create', { fullName: 'Khách thử mới', phone: '0902220552' });
      const targetChanged = await incoming('Tạo hồ sơ cho Khách thử mới, SĐT 0902220552');
      await pool.query("INSERT INTO contacts(id,org_id,full_name,phone,phone_normalized,updated_at) VALUES('other-contact',$1,'Other','0902220552','84902220552',now())", [org]);
      expect((await incoming(confirmation(targetChanged.run))).run.text).toContain('đã thay đổi');
      expect((await pool.query('SELECT count(*)::int n FROM customer_card_profiles')).rows[0].n).toBe(2);

      asTool('profile_update', { status: 'APPROVED', approvedOn: '2026-12-01' });
      const stale = await incoming('Đã duyệt hồ sơ này ngày 1/12');
      expect(stale.run.text).toContain('Xác nhận');
      await pool.query("UPDATE customer_card_profiles SET company='Changed in CRM', updated_at=now() WHERE id=$1", [customer.id]);
      expect((await incoming(confirmation(stale.run))).run.text).toContain('Hồ sơ đã thay đổi');

      asTool('profile_update', { spendingStatus: 'SPENT' });
      const revoke = await incoming('Hồ sơ này đã chi tiêu');
      const edit = await fixture.call('PUT', '/assistants/' + draft.id, {
        expectedRevision: published.json().revision, customerProfiles: false,
      });
      expect(edit.statusCode, edit.body).toBe(200);
      const republished = await fixture.call('POST', '/assistants/' + draft.id + '/publish', { expectedRevision: edit.json().revision });
      expect(republished.statusCode, republished.body).toBe(200);
      expect((await incoming(confirmation(revoke.run))).run.text).toContain('không còn hiệu lực');
      expect((await pool.query('SELECT spending_status FROM customer_card_profiles ORDER BY spending_status')).rows)
        .toEqual([{ spending_status: 'NOT_SPENT' }, { spending_status: 'SPENT' }]);
    } finally {
      session.mockRestore();
    }
  }, 45_000);
});
