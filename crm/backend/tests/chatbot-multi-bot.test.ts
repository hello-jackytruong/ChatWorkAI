import { describe, expect, it } from 'vitest';
import { catalogApp } from './chatbot-assistant-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('multiple duty bots', () => {
  const fixture = catalogApp({ bots: true });

  it('keeps one winner per conversation and routes a shared nick by target and priority', async () => {
    const org = fixture.org();
    const account = fixture.account();
    const assistant = (await fixture.call('POST', '/assistants', {
      name: 'Trợ lý trực', provider: 'openai', model: 'gpt-4.1-mini',
    })).json();
    expect((await fixture.call('POST', '/assistants/' + assistant.id + '/publish', {
      expectedRevision: assistant.revision,
    })).statusCode).toBe(200);
    const create = async (name: string, config: object) => {
      const response = await fixture.call('POST', '/bots', {
        name, assistantId: assistant.id, accountIds: [account], mode: 'human', config, confirmRisk: true,
      });
      expect(response.statusCode, response.body).toBe(200);
      const bot = response.json().bot;
      await fixture.pool().query("UPDATE chatbot_bots SET enabled=true, enabled_at=now() WHERE id=$1", [bot.id]);
      return bot.id as string;
    };
    const fallback = await create('Trực chung', { audience: 'nhom', defaultForNick: true });
    const selected = { audience: 'chon', people: [{ accountId: account, chatId: '42' }],
      groups: [{ accountId: account, chatId: 'group42' }], defaultForNick: false };
    const targeted = await create('Trực riêng', { ...selected, routingPriority: 8 });
    const backup = await create('Trực riêng phụ', { ...selected, audience: 'all', routingPriority: 3, replyWhen: 'always', });
    const { binding, readThread, threadFor, transaction } = await import('../src/modules/chatbot/store.js');
    await fixture.pool().query(`INSERT INTO conversations(id,org_id,zalo_account_id,"threadType",external_thread_id)
      VALUES ('specific-bot-conv',$1,$2,'group','group42')`, [org, account]);
    await transaction(org, async tx => {
      await threadFor(tx, org, account, 'specific-bot-conv', 'group42');
      expect((await binding(tx, org, account, { chatId: '42', group: false }))?.id).toBe(targeted);
      expect((await binding(tx, org, account, { chatId: '43', group: false }))?.id).toBe(fallback);
      expect((await readThread(tx, org, 'specific-bot-conv'))?.botId).toBe(targeted);
    });
    await fixture.pool().query('UPDATE chatbot_bots SET enabled=false WHERE id=$1', [targeted]);
    await transaction(org, async tx => {
      expect((await readThread(tx, org, 'specific-bot-conv'))?.botId).toBe(backup);
    });
  });
});
