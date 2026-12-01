// @vitest-environment jsdom
import { mount, flushPromises } from '@vue/test-utils';
import { it, expect, vi } from 'vitest';
import Control from '@/components/chatbot/ThreadControl.vue';
const { get, patch, post } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get, patch, post } }));
it('only reads on open, takes over using the epoch, approves the edited draft once', async () => {
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/control')
      ? { mode: 'draft', epoch: 4, botId: 'b', override: null }
      : { drafts: [{ id: 'd', runId: 'r', revision: 2, epoch: 4, text: 'Chào bạn', status: 'draft' }] },
  }));
  patch.mockResolvedValue({ data: { mode: 'human', epoch: 5, botId: 'b', override: 'human' } });
  post.mockResolvedValue({ data: {} });
  const w = mount(Control, { props: { conversationId: 'c' }, global: { stubs: { RouterLink: true } } });
  try {
    await flushPromises();
    expect(post).not.toHaveBeenCalled();
    await w.get('[data-test=draft-text]').setValue('Chào anh');
    await w.get('[data-test=approve]').trigger('click');
    await flushPromises();
    expect(post).toHaveBeenCalledWith('/chatbot/drafts/d/approve', {
      text: 'Chào anh',
      expectedEpoch: 4,
      expectedRevision: 2,
    });
    await w.get('[data-test=takeover]').trigger('click');
    await flushPromises();
    expect(patch).toHaveBeenCalledWith('/chatbot/threads/c/control', { mode: 'human', expectedEpoch: 4 });
  } finally {
    w.unmount();
  }
});

it('shares a pending compose hold and keeps later typing from repeatedly advancing the epoch', async () => {
  const response = { mode: 'auto', epoch: 6, botId: 'b', override: null };
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/control') ? response : { drafts: [] },
  }));
  post.mockReset();
  let resolve!: (v: unknown) => void;
  post.mockReturnValue(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const w = mount(Control, { props: { conversationId: 'thread' }, global: { stubs: { RouterLink: true } } });
  try {
    await flushPromises();
    const a = w.vm.compose(),
      b = w.vm.compose();
    await flushPromises();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/chatbot/threads/thread/compose-intent', {});
    resolve({ data: { ...response, epoch: 7 } });
    expect(await Promise.all([a, b])).toEqual([true, true]);
    expect(await w.vm.compose()).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
  } finally {
    w.unmount();
  }
});
