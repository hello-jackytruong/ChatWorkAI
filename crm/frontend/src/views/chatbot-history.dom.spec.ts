// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, it, expect, vi } from 'vitest';
import History from './chatbot/History.vue';
import RunReviewActions from '@/components/chatbot/RunReviewActions.vue';
import type { Run } from '@/api/chatbot';
const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get, post } }));
beforeEach(() => vi.clearAllMocks());
it('uses the saved assistant revision for a draft trial and shows the proposed actions', async () => {
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/assistants/assistant')) return { data: { revision: 5 } };
    if (url.endsWith('/draft-replay-operations/job')) return { data: { operationId: 'job', status: 'completed', runId: 'trial' } };
    if (url.endsWith('/draft-replay-runs/trial/trace')) return { data: {
      decision: 'reply', draftRevision: 5,
      answer: { replyPlan: { version: 1, messages: [], reaction: { kind: 'like', targetMessageId: 'customer-msg' } } },
      input: { messages: [{ id: 'customer-msg', text: 'Ok' }] },
    } };
    return { data: { items: [] } };
  });
  post.mockResolvedValue({ data: { operationId: 'job', status: 'accepted' } });
  const entry = { id: 'origin', assistantId: 'assistant', botId: 'bot', threadId: 'conversation', kind: 'customer' } as Run;
  const w = mount(RunReviewActions, { props: { entry, canTryDraft: true }, global: { stubs: { RouterLink: true } } });
  await flushPromises();
  await w.get('[data-test=try-saved-draft]').trigger('click');
  await flushPromises();
  expect(post).toHaveBeenCalledExactlyOnceWith(
    '/chatbot/bots/bot/draft-replay-operations',
    { originRunId: 'origin', expectedRevision: 5, idempotencyKey: expect.any(String) },
    expect.objectContaining({ signal: expect.anything() }),
  );
  expect(w.get('[data-test=saved-draft-preview]').text()).toContain('Thử bản nháp v5');
  expect(w.get('[data-test=plan-preview]').text()).toContain('👍 · Ok');
});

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

it('shows all ten message receipts and the separate unknown reaction without borrowing target read state', async () => {
  const messages = Array.from({ length: 10 }, (_, i) => 'Phần ' + (i + 1));
  const group = { key: 'customer:c', kind: 'customer', threadId: 'c', title: 'Khách', runCount: 1 };
  const run = {
    id: 'r',
    kind: 'customer',
    threadId: 'c',
    decision: 'reply',
    inputs: [{ id: 'm', senderType: 'contact', content: 'Ổn rồi' }],
    replyPlan: { version: 1, messages, reaction: { kind: 'heart', targetMessageId: 'm' } },
    deliveries: [
      ...messages.map((text, position) => ({ position, actionType: 'text', status: 'accepted', text })),
      {
        position: 10,
        actionType: 'reaction',
        reactionKind: 'heart',
        targetMessageId: 'm',
        status: 'unknown',
        readAt: '2026-01-01T00:00:00Z',
      },
    ],
  };
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/history/conversations')
      ? { items: [group] }
      : url.endsWith('/runs')
        ? { items: [run] }
        : url.endsWith('/cases')
          ? { items: [] }
          : run,
  }));
  const w = mount(History, { props: { runId: 'r' }, global: { stubs: { RouterLink: true, VIcon: true } } });
  await flushPromises();
  const answer = w.get('.history-answer');
  expect(answer.findAll('[data-test=delivery]')).toHaveLength(11);
  expect(answer.text()).toContain('10/10 tin');
  expect(answer.findAll('[data-test=delivery]').at(-1)!.text()).toMatch(/❤️.*Ổn rồi.*Chưa rõ kết quả/s);
  expect(answer.findAll('[data-test=delivery]').at(-1)!.text()).not.toContain('Đã đọc');
  await w.get('[name=expectedMessageCount]').setValue('0');
  await w.get('[name=expectedReaction]').setValue('like');
  await w.get('[name=expectedReactionTarget]').setValue('1');
  await w
    .get('[name=expectedReactionTarget]')
    .element.closest('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await flushPromises();
  expect(post).toHaveBeenCalledWith(
    '/chatbot/runs/r/cases',
    expect.objectContaining({
      expectedMessageCount: '0',
      expectedReaction: 'like',
      expectedReactionTarget: '1',
    }),
  );
});

it.each([1, 3] as const)('previews a v%i synthetic reaction against simulation input without a receipt', async (version) => {
  const { default: Evidence } = await import('@/components/chatbot/RunEvidence.vue');
  const reaction = { kind: 'heart' as const, targetMessageId: 'simulation:m1' };
  const w = mount(Evidence, {
    props: {
      run: {
        id: 'trial',
        kind: 'simulation',
        decision: 'reply',
        input: 'Cảm ơn nhé',
        replyPlan: version === 3
          ? { version, messages: [], reaction, actions: [{ ref: 'react', type: 'reaction', ...reaction }] }
          : { version, messages: [], reaction },
      },
    },
  });
  expect(w.get('[data-test=plan-preview]').text()).toContain('❤️ · Cảm ơn nhé');
  expect(w.find('[data-test=delivery]').exists()).toBe(false);
  expect(post).not.toHaveBeenCalled();
  w.unmount();
});

it('renders ordered history previews only when evidence is available', async () => {
  const group = { key: 'customer:c', kind: 'customer', threadId: 'c', title: 'Khách', runCount: 2 };
  const pdf = { id: 'pub', assetId: 'pdf', version: 'revision', kind: 'file' as const, name: 'Bảng học phí.pdf' };
  const run: Run = {
    id: 'r', kind: 'customer', threadId: 'c', decision: 'reply', createdAt: '2026-12-02T01:00:00Z',
    replyPlan: { version: 3, messages: ['Em gửi thông tin ạ.'], reaction: null, media: [pdf], actions: [
      { ref: 'pdf', type: 'file', items: [pdf] },
      { ref: 'text', type: 'text', text: 'Em gửi thông tin ạ.', relatedMedia: ['pdf'], afterDelivery: true },
    ] },
  };
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/media/0')) throw { response: { status: 404 } };
    return { data: url.endsWith('/history/conversations') ? { items: [group] }
      : url.endsWith('/runs') ? { items: [
        { ...run, id: 'hidden', evidenceAvailable: false, createdAt: '2026-12-02T02:00:00Z' }, run,
      ] }
      : url.endsWith('/cases') ? { items: [] } : run };
  });
  const w = mount(History, { props: { runId: 'r' }, global: { stubs: { RouterLink: true, VIcon: true } } });
  try {
    await flushPromises();
    const [visible, hidden] = w.findAll('.history-answer');
    expect(visible.findAll('[data-step-ref]').map(step => step.attributes('data-step-ref'))).toEqual(['pdf', 'text']);
    expect(hidden.text()).toContain('Nội dung không còn khả dụng');
    expect(hidden.text()).not.toContain(pdf.name);
    await visible.get('[data-step-ref=pdf] button').trigger('click');
    await flushPromises();
    expect(get).toHaveBeenCalledWith('/chatbot/runs/r/media/0', { responseType: 'blob' });
    expect(visible.text()).toContain('Tư liệu không còn khả dụng');
    expect(post).not.toHaveBeenCalled();
  } finally {
    w.unmount();
  }
});
