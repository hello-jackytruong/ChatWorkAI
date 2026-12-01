// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { it, expect, vi } from 'vitest';
import Documents from './chatbot/Documents.vue';
const { get, post, put } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get, post, put } }));
it('reviews the exact version and locator before publishing', async () => {
  const doc = { id: 'doc', title: 'Học phí', versionId: 'v1', revision: 1, state: 'ready' };
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/preview')
      ? { ...doc, chunks: [{ chunkId: 'row3', locator: 'Dòng 3', text: 'HSK3 · 3.000.000' }] }
      : { items: [doc] },
  }));
  post.mockResolvedValue({ data: {} });
  const w = mount(Documents, { global: { stubs: { RouterLink: true } } });
  await flushPromises();
  await w.get('[data-test=preview-v1]').trigger('click');
  await flushPromises();
  expect(w.text()).toContain('Dòng 3');
  expect(w.text()).toContain('3.000.000');
  await w.get('[data-test=publish]').trigger('click');
  await flushPromises();
  expect(post).toHaveBeenCalledWith('/chatbot/documents/versions/v1/publish', expect.any(Object));
});

it('saves cleared manual lesson scope explicitly with the expected revision', async () => {
  const { default: Lessons } = await import('./chatbot/Lessons.vue');
  const lesson = {
    id: 'l',
    revision: 3,
    kind: 'method',
    state: 'draft',
    text: 'Kiểm tra lịch',
    assistantId: 'a',
    accountId: 'nick',
    threadId: 'thread',
  };
  get.mockResolvedValue({ data: { items: [lesson] } });
  put.mockResolvedValue({ data: { ...lesson, accountId: null, threadId: null, revision: 4 } });
  const w = mount(Lessons);
  await flushPromises();
  await w.get('.cb-list button').trigger('click');
  await w.get('input[placeholder="Mọi tài khoản trong phạm vi"]').setValue('');
  await w.get('input[placeholder="Mọi hội thoại trong phạm vi"]').setValue('');
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(put).toHaveBeenCalledWith(
    '/chatbot/lessons/l',
    expect.objectContaining({ accountId: null, threadId: null, expectedRevision: 3 }),
  );
});
