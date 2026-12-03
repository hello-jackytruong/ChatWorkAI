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

it('approves the exact edited bubbles and selected customer reaction together, and dismisses an empty plan', async () => {
  const plan = {
    version: 1,
    messages: ['Một', 'Hai'],
    reaction: { kind: 'heart', targetMessageId: 'second' },
  };
  const targets = [
    { id: 'first', text: 'Xin chào' },
    { id: 'second', text: 'Hẹn gặp lại' },
  ];
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/control')
      ? { mode: 'draft', botId: 'b', epoch: 4 }
      : {
          drafts: [
            {
              id: 'pack',
              runId: 'r',
              revision: 2,
              epoch: 4,
              text: 'Một\nHai',
              status: 'draft',
              originalPlan: plan,
              replyPlan: plan,
              targets,
              replyBehavior: { splitMode: 'contextual', maxMessages: 2, reactionsEnabled: true },
            },
          ],
        },
  }));
  post.mockReset().mockResolvedValue({ data: {} });
  const w = mount(Control, { props: { conversationId: 'c' }, global: { stubs: { RouterLink: true } } });
  try {
    await flushPromises();
    expect(w.get('[data-test=add-message]').attributes('disabled')).toBeDefined();
    expect(w.findAll('[data-test=plan-preview]').at(-1)!.text()).toContain('Hẹn gặp lại');
    await w.findAll('textarea')[1].setValue('  Hai mới\n');
    await w.get('[name=reaction-kind]').setValue('like');
    await w.get('[name=reaction-target]').setValue('first');
    expect(w.findAll('[data-test=plan-preview]').at(-1)!.text()).toContain('Xin chào');
    await w.get('[data-test=approve]').trigger('click');
    await flushPromises();
    expect(post).toHaveBeenCalledWith('/chatbot/drafts/pack/approve', {
      expectedEpoch: 4,
      expectedRevision: 2,
      replyPlan: {
        version: 1,
        messages: ['Một', '  Hai mới\n'],
        reaction: { kind: 'like', targetMessageId: 'first' },
      },
    });
    await w.findAll('[data-test=remove-message]')[1].trigger('click');
    await w.get('[data-test=remove-message]').trigger('click');
    expect(w.findAll('[data-test=plan-preview]').at(-1)!.text()).toContain('Chỉ thả cảm xúc');
    await w.get('[data-test=approve]').trigger('click');
    await flushPromises();
    expect(post).toHaveBeenLastCalledWith(
      '/chatbot/drafts/pack/approve',
      expect.objectContaining({
        replyPlan: { version: 1, messages: [], reaction: { kind: 'like', targetMessageId: 'first' } },
      }),
    );
    await w.get('[name=reaction-kind]').setValue('');
    expect(w.find('[data-test=approve]').exists()).toBe(false);
    await w
      .findAll('button')
      .find((b) => b.text() === 'Bỏ nháp')!
      .trigger('click');
    await flushPromises();
    expect(post).toHaveBeenLastCalledWith('/chatbot/drafts/pack/dismiss', {
      expectedEpoch: 4,
      expectedRevision: 2,
    });
  } finally {
    w.unmount();
  }
});
it('reconciles a reaction against the observed target without asking for an outgoing message', async () => {
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/control')
      ? {
          mode: 'draft',
          botId: 'b',
          epoch: 4,
          deliveryStatus: 'unknown',
          deliveryId: 'u',
          pendingAction: { actionType: 'reaction', targetText: 'Cảm ơn', reactionKind: 'heart' },
        }
      : { drafts: [] },
  }));
  post.mockReset().mockResolvedValue({ data: {} });
  const w = mount(Control, { props: { conversationId: 'c' }, global: { stubs: { RouterLink: true } } });
  try {
    await flushPromises();
    expect(w.get('.tb-reconcile').text()).toContain('Cảm ơn');
    expect(w.get('.tb-reconcile').findAll('select')).toHaveLength(1);
    await w.get('.tb-reconcile input').setValue('Đã thấy tim trên tin khách');
    await w.get('.tb-reconcile').trigger('submit');
    expect(post).toHaveBeenCalledWith('/chatbot/deliveries/u/reconcile', {
      outcome: 'confirmed',
      note: 'Đã thấy tim trên tin khách',
    });
  } finally {
    w.unmount();
  }
});

it('refreshes an obsolete packet on conflict and never approves the replacement automatically', async () => {
  let revision = 1;
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/control')
      ? { mode: 'draft', botId: 'b', epoch: 3 }
      : {
          drafts: [
            {
              id: 'stale',
              revision,
              epoch: 3,
              status: 'draft',
              runId: 'r',
              targets: [],
              replyBehavior: { splitMode: 'single', reactionsEnabled: false },
              replyPlan: { version: 1, messages: ['Bản ' + revision], reaction: null },
              text: 'Bản ' + revision,
            },
          ],
        },
  }));
  post.mockReset().mockImplementation(async () => {
    revision++;
    throw { response: { status: 409 } };
  });
  const w = mount(Control, { props: { conversationId: 'c' }, global: { stubs: { RouterLink: true } } });
  try {
    await flushPromises();
    await w.get('textarea').setValue('Sửa trước khi duyệt');
    await w.get('[data-test=approve]').trigger('click');
    await flushPromises();
    expect(post).toHaveBeenCalledTimes(1);
    expect(w.get('textarea').element.value).toBe('Bản 2');
    expect(w.get('[role=alert]').text()).toContain('Dữ liệu đã thay đổi');
  } finally {
    w.unmount();
  }
});
