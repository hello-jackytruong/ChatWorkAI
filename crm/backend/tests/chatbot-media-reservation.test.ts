import { describe, expect, it, vi } from 'vitest';
import { catalogApp } from './chatbot-assistant-fixture.js';
import type { ReplyMedia, ReplyPlan } from '../src/modules/chatbot/reply-behavior.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('media queue reservations', () => {
  const f = catalogApp({ bots: true });
  it('reserves once under concurrent decisions and keeps unknown attempts blocked', async () => {
    const org = f.org(), accountId = f.account(), pool = f.pool();
    const assistant = (await f.call('POST', '/assistants', {
      name: 'Catalog', model: 'gpt-4.1-mini', provider: 'openai',
    })).json();
    await f.call('POST', '/assistants/' + assistant.id + '/publish', { expectedRevision: assistant.revision });
    const { bot } = (await f.call('POST', '/bots', { name: 'Inbox', assistantId: assistant.id, accountIds: [accountId] })).json();
    await pool.query("INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES('conv',$1,$2,'peer')", [org, accountId]);
    await pool.query("INSERT INTO chatbot_threads(id,org_id,account_id,external_id,conversation_id) VALUES('thr',$1,$2,'peer','conv')", [org, accountId]);
    const { enqueueReplyPlan } = await import('../src/modules/chatbot/reply-queue.js');
    const { transaction, readThread } = await import('../src/modules/chatbot/store.js');
    const context = { org, accountId, botId: bot.id, botRevision: bot.revision, conversationId: 'conv',
      threadId: 'thr', epoch: 0, mediaAutoPurposes: ['schedule', 'file'], triggerIds: ['new'] };
    const image: ReplyMedia = { id: 'pub', assetId: 'asset', version: 'rev', kind: 'image', name: 'Lịch',
      purpose: 'schedule', subject: 'hsk3', hash: 'a' };
    const file: ReplyMedia = { ...image, id: 'pdf', assetId: 'f', kind: 'file', name: 'Tài liệu.pdf', purpose: 'file', hash: 'b' };
    const plan: ReplyPlan = { version: 2, messages: ['Chào bạn'], media: [image, file], reaction: null };
    const queue = (runId: string, payload = plan) => transaction(org, async tx => {
      await readThread(tx, org, 'conv', true);
      return enqueueReplyPlan(tx, { ...context, runId }, payload);
    });

    try {
      vi.stubEnv('CHATBOT_MEDIA_ENABLED', 'false');
      expect(await queue('off')).toEqual([]);
      vi.stubEnv('CHATBOT_MEDIA_ENABLED', undefined);
      vi.stubEnv('CHATBOT_MEDIA_AUTO_ENABLED', '0');
      expect(await queue('auto-off')).toEqual([]);
      vi.stubEnv('CHATBOT_MEDIA_AUTO_ENABLED', undefined);
      const results = await Promise.all([queue('one'), queue('two')]);
      expect(results.map(result => result.length).sort()).toEqual([0, 3]);
      const winning = results[0].length ? 'one' : 'two';
      expect(await queue(winning)).toEqual(results.find(result => result.length > 0));
      await expect(queue(winning, { ...plan, media: [{ ...image, version: 'changed' }, file] })).rejects.toThrow();
      const jobs = (await pool.query(
        'SELECT action_type,position FROM chatbot_deliveries WHERE run_id=$1 ORDER BY position', [winning],
      )).rows;
      expect(jobs).toEqual([
        { action_type: 'text', position: 0 }, { action_type: 'image_album', position: 1 }, { action_type: 'file', position: 2 },
      ]);
      await pool.query("UPDATE chatbot_deliveries SET status='unknown' WHERE run_id=$1 AND action_type='image_album'", [winning]);
      expect(await queue('three', { ...plan, media: [{ ...image, resend: true }] })).toEqual([]);
      expect(await queue('new-version-in-flight', { ...plan, media: [
        { ...image, version: 'new-version', hash: 'replacement', resend: true },
      ] })).toEqual([]);
      await pool.query("INSERT INTO media_assets(id,org_id,kind,name,updated_at) VALUES('manual',$1,'image','Ảnh gửi tay',now())", [org]);
      await pool.query(`INSERT INTO media_usage_events(id,org_id,media_asset_id,event_type,conversation_id,meta)
        VALUES('manual-event',$1,'manual','sent_chat','conv','{"confirmedMedia":true,"originalHash":"manual-hash"}')`, [org]);
      expect(await queue('duplicate-manual', { ...plan, media: [{ ...image, scopeKey: 'manual-only', hash: 'manual-hash' }] })).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
