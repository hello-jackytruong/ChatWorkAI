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

  it('creates and edits card profiles directly in eligible DM and groups', async () => {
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
      config: { audience: 'nhom', replyBehavior: { allowClosingSilence: false }, groups: [{ chatId: 'group-zalo', accountId: account }], replyWhen: 'mention', waitSeconds: 0, typing: false },
      confirmRisk: true,
    });
    expect(botResponse.statusCode, botResponse.body).toBe(200);
    const bot = botResponse.json().bot;
    const session = vi.spyOn(zaloPool, 'getApi').mockReturnValue({} as never);
    const enable = await fixture.call('POST', '/bots/' + bot.id + '/enable', { expectedRevision: bot.revision, confirmRisk: true });
    expect(enable.statusCode, enable.body).toBe(200);
    let msgId = 90200;
    const incoming = async (content: string, sender = '41001', group = false, mention = false, backfill = false,
      groupId = 'group-zalo', generate?: Parameters<typeof processNext>[2]) => {
      const message = await withTenant(org, () => handleIncomingMessage({
        accountId: account, senderUid: sender, senderName: 'Fixture sender',
        threadId: group ? groupId : sender, threadType: group ? 'group' : 'user',
        content, contentType: 'text', msgId: String(++msgId), timestamp: Date.now(), isSelf: false,
        mentions: mention ? [{ uid: '88001', pos: 0, len: 4, type: 0 }] : undefined, isBackfill: backfill,
      }));
      expect(message?.message.id).toBeTruthy();
      if (!backfill) expect(await withTenant(org, () => processNext(org, account, generate))).toBe(true);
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

      asTool('profile_create', { fullName: 'Đỗ Tường Vy', phone: '0902220551', issuedOn: '2026-08-31', note: 'Nhắc trước 3 ngày' });
      const created = await incoming('Tạo hồ sơ Đỗ Tường Vy, SĐT 0902220551, ngày phát hành 31/08/2026. Nhắc trước 3 ngày.');
      expect(created.run.text).toContain('Đã tạo hồ sơ');
      expect(created.run.text).not.toContain('Xác nhận');
      const [customer] = (await pool.query('SELECT id, card_status_override, note FROM customer_card_profiles')).rows;
      expect(customer).toMatchObject({ card_status_override: null, note: 'Nhắc trước 3 ngày' });
      expect((await pool.query('SELECT count(*)::int n FROM chatbot_operations WHERE run_id=$1 AND status=$2', [created.run.id, 'profile_applied'])).rows[0].n).toBe(1);

      asTool('profile_search', { q: 'Do Tuong Vy' });
      const acknowledge = async () => {
        const text = JSON.stringify({ decision: 'reply', reason: 'ack', messages: ['Dạ.'], reaction: null });
        return { text, calls: [], model: 'gpt-4.1-mini', usage: {}, message: { role: 'assistant', content: text } };
      };
      model.mockImplementationOnce(acknowledge);
      expect((await incoming('Tìm Do Tuong Vy')).run.text).toContain('Đỗ Tường Vy');

      asTool('profile_update', { cardStatus: 'SPENT', noteAppend: 'Khách đã báo chi tiêu' });
      expect((await incoming('Hồ sơ này đã chi tiêu, ghi chú khách đã báo chi tiêu')).run.text).toContain('Đã lưu');
      expect((await pool.query('SELECT card_status_override,note FROM customer_card_profiles WHERE id=$1', [customer.id])).rows[0])
        .toMatchObject({ card_status_override: 'SPENT', note: 'Nhắc trước 3 ngày\nKhách đã báo chi tiêu' });

      asTool('profile_count', { cardStatus: 'SPENT', dateField: 'cancelDueOn', from: '2027-02-01', to: '2027-02-28' });
      const group = await incoming('Tháng 2/2027 có bao nhiêu thẻ đã chi tiêu tới hạn hủy?', '41001', true);
      expect(group.run.text).toContain('Đã chi tiêu: 1');
      await expectGroupDelivery(group.run);

      model.mockImplementationOnce(async request => {
        expect(JSON.stringify(request.messages)).not.toContain('CRM-PRIVATE-DOCUMENT-42');
        expect(request.tools.every(tool => tool.function.name.startsWith('profile_'))).toBe(true);
        expect(JSON.stringify(request.messages)).toContain('Tiếp tục cuộc trò chuyện');
        const text = JSON.stringify({ decision: 'needs_staff', reason: 'unknown', messages: [], reaction: null });
        return { text, calls: [], model: 'gpt-4.1-mini', usage: {}, message: { role: 'assistant', content: text } };
      });
      const unknown = (await incoming('Quy trình nội bộ là gì?', '41001', true)).run;
      expect(unknown.text).toContain('Anh/chị nói rõ thêm');
      expect((await pool.query('SELECT id FROM chatbot_assistance WHERE run_id=$1', [unknown.id])).rows).toEqual([]);

      asTool('profile_create', { fullName: 'Đỗ Tường Vy', phone: '0902220551' });
      const duplicate = await incoming('Tạo hồ sơ Đỗ Tường Vy, SĐT 0902220551', '41001', true);
      expect(duplicate.run.text).toContain('Em chưa tạo thêm');
      expect((await pool.query('SELECT id FROM customer_card_profiles')).rows).toHaveLength(1);
      await expectGroupDelivery(duplicate.run);
      asTool('profile_create', { fullName: 'Đỗ Tường Vy', phone: '0902220551', reuseExisting: true });
      const fromGroup = await incoming('Tạo thêm một hồ sơ cho khách đó', '41001', true);
      expect(fromGroup.run.text).toContain('Đã tạo hồ sơ');
      expect(fromGroup.run.text).not.toContain('0902220551');
      await expectGroupDelivery(fromGroup.run);
      const cards = (await pool.query('SELECT id,contact_id,issued_on FROM customer_card_profiles')).rows;
      expect(cards).toHaveLength(2);
      expect(cards[0].contact_id).toBe(cards[1].contact_id);
      expect(cards.find(card => card.id !== customer.id).issued_on).toBeNull();

      asTool('profile_update', { target: { q: '0902220551' }, cardStatus: 'CANCELLED' });
      expect((await incoming('Hủy thẻ của 0902220551', '41001', true)).run.text).toContain('Có nhiều thẻ khớp');
      expect((await pool.query("SELECT id FROM customer_card_profiles WHERE card_status_override='CANCELLED'")).rows).toEqual([]);
      asTool('profile_update', { target: { q: '0902220551', issuedOn: '2026-08-31' }, cardStatus: 'CANCELLED' });
      const edited = await incoming('Thẻ Đỗ Tường Vy phát hành 31/08/2026 đã hủy', '41001', true);
      expect(edited.run.text).toContain('Đã hủy');
      await expectGroupDelivery(edited.run);

      const modelCalls = model.mock.calls.length;
      const outside = await incoming('@Bot Tạo hồ sơ', '41001', true, true, false, 'unselected-group');
      expect(outside.run.reason).toBe('group_not_allowed');
      expect(model).toHaveBeenCalledTimes(modelCalls);

      model.mockImplementationOnce(acknowledge);
      expect((await incoming('OK', '41001', true)).run.text).toBe('Dạ.');
      expect((await pool.query('SELECT count(*)::int n FROM customer_card_profiles')).rows[0].n).toBe(2);

      const { runAssistant } = await import('../src/modules/chatbot/engine/run.js');
      asTool('profile_create', { fullName: 'Khách gửi thêm tin', phone: '0902220552' });
      const createdDuringBurst = await incoming('Tạo hồ sơ Khách gửi thêm tin, SĐT 0902220552',
        '41001', false, false, false, 'group-zalo', async input => {
          const result = await runAssistant(input);
          await handleIncomingMessage({
            accountId: account, senderUid: '41001', threadId: '41001', threadType: 'user',
            content: 'Cảm ơn', contentType: 'text', msgId: String(++msgId), timestamp: Date.now(), isSelf: false,
          });
          return result;
        });
      model.mockImplementationOnce(acknowledge);
      await withTenant(org, () => processNext(org, account));
      const inputs = (await pool.query(`SELECT trigger_ids FROM chatbot_runs WHERE id<>$1
        AND trigger_ids ? $2`, [createdDuringBurst.run.id, createdDuringBurst.message.id])).rows;
      expect(inputs).toEqual([]);
      expect((await pool.query('SELECT count(*)::int n FROM customer_card_profiles')).rows[0].n).toBe(3);
    } finally {
      session.mockRestore();
    }
  }, 45_000);
});
