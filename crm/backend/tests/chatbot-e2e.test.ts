import { describe, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import { catalogApp } from './chatbot-assistant-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('bot account ownership and inbox ingestion', () => {
  const f = catalogApp({ bots: true });
  it('binds two bots to one nick and records live input once after activation', async () => {
    const profile = (
      await f.call('POST', '/assistants', { name: 'Tư vấn', provider: 'openai', model: 'gpt-4.1-mini' })
    ).json();
    expect(
      (await f.call('POST', '/assistants/' + profile.id + '/publish', { expectedRevision: profile.revision }))
        .statusCode,
    ).toBe(200);
    const request = {
      name: 'Bot',
      assistantId: profile.id,
      accountIds: [f.account()],
      mode: 'draft',
      config: { waitSeconds: 0 },
    };
    const results = await Promise.all([f.call('POST', '/bots', request), f.call('POST', '/bots', request)]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(new Set(results.map(r => r.json().bot.id)).size).toBe(2);
    const bot = results.find((r) => r.statusCode === 200)!.json().bot;
    expect(bot.enabled).toBe(false);
    const { handleIncomingMessage } = await import('../src/modules/chat/message-handler.js');
    const { withTenant } = await import('../src/shared/tenant/tenant-context.js');
    const account = f.account(),
      org = f.org(),
      timings: Record<string, number[]> = { off: [], draft: [] };
    const { zaloPool } = await import('../src/modules/zalo/zalo-pool.js');
    const session = vi.spyOn(zaloPool, 'getApi').mockReturnValue({} as never);
    try {
      for (const mode of ['off', 'draft']) {
        vi.stubEnv('CHATBOT_ENABLED', mode === 'draft' ? undefined : 'false');
        if (mode === 'draft') {
          const enable = await f.call('POST', '/bots/' + bot.id + '/enable', {
            expectedRevision: bot.revision,
          });
          expect(enable.statusCode, enable.body).toBe(200);
        }
        for (let i = 0; i < 24; i++) {
          const start = performance.now();
          const event = {
            accountId: account,
            msgId: (mode === 'off' ? '1000' : '2000') + i,
            threadId: 'group-fixture',
            senderUid: 'customer',
            senderName: 'Khách',
            groupName: 'Nhóm kiểm thử',
            threadType: 'group' as const,
            isSelf: false,
            timestamp: Date.now(),
            content: 'Chào',
            contentType: 'text',
          };
          const msg = await withTenant(org, () => handleIncomingMessage(event));
          expect(msg?.message.id).toBeTruthy();
          timings[mode].push(performance.now() - start);
        }
      }
      const pool = f.pool();
      expect((await pool.query('SELECT count(*)::int AS count FROM chatbot_ingress')).rows[0].count).toBe(24);
      expect((await pool.query('SELECT count(*)::int AS count FROM chatbot_deliveries')).rows[0].count).toBe(
        0,
      );
      const metrics = Object.fromEntries(
        Object.entries(timings).map(([mode, ms]) => {
          ms.sort((a, b) => a - b);
          return [mode, { n: ms.length, p50ms: +ms[11].toFixed(1), p95ms: +ms[22].toFixed(1) }];
        }),
      );
      process.stdout.write('chatbot_ingress_local ' + JSON.stringify(metrics) + '\n');
    } finally {
      session.mockRestore();
    }
  }, 90000);
});
