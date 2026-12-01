// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { it, expect, vi } from 'vitest';
import History from './chatbot/History.vue';
const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get, post } }));
it('compares both simulations against the same original and exposes evidence', async () => {
  const run = {
    id: 'r',
    kind: 'customer',
    decision: 'reply',
    input: 'HSK3?',
    text: 'Giá cũ',
    threadId: 'c',
    steps: [{ kind: 'knowledge', name: 'search_documents', status: 'ok', detail: { locator: 'Dòng 7' } }],
  };
  const group = {
    key: 'customer:c',
    title: 'Khách thử',
    kind: 'customer',
    threadId: 'c',
    accountName: 'Nick thử',
    runCount: 1,
    decision: 'reply',
    createdAt: '2026-12-02T01:00:00Z',
  };
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/history/conversations')
      ? { items: [group] }
      : url.endsWith('/runs')
        ? { items: [run] }
        : run,
  }));
  post.mockImplementation(async (_url: string, body: { revision: string }) => ({
    data: { ...run, id: 'sim', text: body.revision === 'current' ? 'Giá mới' : 'Giá cũ' },
  }));
  const w = mount(History, { props: { runId: 'r' }, global: { stubs: { RouterLink: true, VIcon: true } } });
  await flushPromises();
  expect(w.text()).toContain('Khách thử');
  expect(w.text()).toContain('HSK3?');
  expect(w.get('.history-filter').attributes('open')).toBeUndefined();
  expect(w.text()).toContain('Dòng 7');
  await w.get('[data-test=compare]').trigger('click');
  await flushPromises();
  expect(post.mock.calls.map((c) => c.slice(0, 2))).toEqual([
    ['/chatbot/runs/r/replay', { revision: 'original' }],
    ['/chatbot/runs/r/replay', { revision: 'current' }],
  ]);
  expect(w.text()).toContain('Giá mới');
});
