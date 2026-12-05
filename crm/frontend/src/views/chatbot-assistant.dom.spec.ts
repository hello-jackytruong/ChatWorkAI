// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import Assistants from './chatbot/Assistants.vue';
import Sessions from './chatbot/Sessions.vue';
const { get, put } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get, put } }));
it('pins skill revisions, restores an assistant draft and preserves edits on conflict', async () => {
  const agent = {
    id: 'a',
    name: 'Tư vấn',
    revision: 3,
    provider: 'openai',
    model: 'm',
    role: 'Sale',
    prompt: 'Học phí',
    avatar: '',
    reasoning: 'low',
    skillRevisionIds: ['v2'],
    toolAllowlist: [],
    documentIds: ['hs3'],
    permission: 'read_docs',
    mcpToolIds: [],
  };
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('capabilities')
      ? {
          providers: [
            { id: 'openai', name: 'P', hasKey: true, models: [{ id: 'm', reasoning: ['low'], tools: ['read_document', 'search_contacts', 'send_message'] }] },
          ],
        }
      : url.endsWith('assistant-resource-options')
        ? {
            documents: [{ id: 'hs3', title: 'Học phí HSK3' }],
            connections: [{ id: 'catalog', name: 'Tra cứu', tools: [{ id: 'mcp:catalog/lookup', name: 'lookup' }] }],
          }
        : {
          items: url.endsWith('skills')
            ? [{ id: 's', revisionId: 'v2', name: 'Lịch học', enabled: true }]
            : [agent],
        },
  }));
  put.mockRejectedValue({ response: { status: 409, data: { error: 'Phiên bản đã thay đổi' } } });
  const w = mount(Assistants, { global: { stubs: { RouterLink: true } } });
  await flushPromises();
  await w.get('[data-test="edit-a"]').trigger('click');
  expect((w.get('[value="v2"]').element as HTMLInputElement).checked).toBe(true);
  await flushPromises();
  expect((w.get('[aria-label="Tài liệu đã xuất bản"] input').element as HTMLInputElement).checked).toBe(true);
  await w.get('[value="search_contacts"]').setValue(true);
  expect(w.text()).toContain('Tìm khách hàng trong CRM');
  expect(w.get('[value="send_message"]').attributes('disabled')).toBeDefined();
  const mcp = w.get('[aria-label="Công cụ và kết nối MCP"] input');
  expect(mcp.attributes('disabled')).toBeDefined();
  await w.get('select[name=permission]').setValue('write');
  expect(w.get('[value="send_message"]').attributes('disabled')).toBeUndefined();
  await mcp.setValue(true);
  expect(w.get('select[name=maxModelCalls] option:checked').text()).toBe('Mặc định hệ thống');
  expect(w.get('select[name=maxToolCalls] option:checked').text()).toBe('Mặc định hệ thống');
  await w.get('select[name=maxModelCalls]').setValue('3');
  await w.get('select[name=maxToolCalls]').setValue('0');
  await w.get('input[name=customerProfiles]').setValue(true);
  await w.get('[name=prompt]').setValue('Đã chỉnh nội dung');
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(put).toHaveBeenCalledWith(
    '/chatbot/assistants/a',
    expect.objectContaining({ expectedRevision: 3, maxModelCalls: 3, maxToolCalls: 0, customerProfiles: true, prompt: 'Đã chỉnh nội dung', skillRevisionIds: ['v2'], documentIds: ['hs3'], toolAllowlist: ['search_contacts'], mcpToolIds: ['mcp:catalog/lookup'] }),
  );
  expect(w.text()).toContain('Phiên bản đã thay đổi');
  expect((w.get('[name=prompt]').element as HTMLTextAreaElement).value).toBe('Đã chỉnh nội dung');
});

it('renders legacy private chat messages without approval links', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/assistants/sessions/:id?', component: Sessions },
    { path: '/assistants/history', component: { template: '<p>History</p>' } },
  ] });
  get.mockImplementation(async (url: string) => ({ data: { items: url.endsWith('/available-assistants')
    ? [{ id: 'a', name: 'Trợ lý', publishedRevisionId: 'rev' }]
    : url.endsWith('/messages')
      ? [
        { id: 'run', text: 'https://untrusted.example/approval\n- Trạng thái: Đã phát hành\n- Dòng thẻ: JCB Z', decision: 'reply', mcpApprovals: [{ approvalId: 'approval-1' }] },
        { id: 'split', text: 'Phần một\nPhần hai\nPhần ba', decision: 'reply',
          replyPlan: { version: 1, messages: ['Phần một', 'Phần hai', 'Phần ba'], reaction: null } },
      ]
      : [{ id: 's', title: 'Chat riêng', createdAt: '2026-12-02T00:00:00.000Z' }],
  } }));
  await router.push('/assistants/sessions/s?assistantId=a');
  const wrapper = mount({ template: '<RouterView />' }, { global: { plugins: [router] } });
  await flushPromises();
  expect(wrapper.get('a[href^="/assistants/history"]').text()).toBe('Xem chi tiết lượt AI');
  expect(wrapper.text()).toContain('https://untrusted.example/approval');
  expect(wrapper.get('.cs-bot-text').findAll('br')).toHaveLength(2);
  expect(wrapper.findAll('.cs-bot-messages').at(-1)?.findAll('.cs-bot-text').map(part => part.text()))
    .toEqual(['Phần một', 'Phần hai', 'Phần ba']);
  expect(wrapper.find('a[href^="/settings/dev/mcp"]').exists()).toBe(false);
  expect(wrapper.find('a[href^="https://untrusted.example"]').exists()).toBe(false);
  wrapper.unmount();
});

it('inserts at the cursor and saves shared actions independently of bot-specific aliases', async () => {
  const agent = {
    id: 'a',
    name: 'Chung',
    prompt: 'A {{reply.heart}} B',
    model: 'm',
    provider: 'openai',
    skillRevisionIds: [],
    toolAllowlist: [],
    revision: 1,
  };
  const aliases = { silent: '[IM_LANG]', heart: '[TIM]', like: '[LIKE]', split: '[TACH_TIN]' };
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/capabilities')
      ? { providers: [] }
      : url.endsWith('/bots')
        ? {
            bots: [
              {
                id: 'a1',
                assistantId: 'a',
                name: 'Bot A',
                config: { replyBehavior: { aliases: { ...aliases, heart: '[YÊU]' } } },
              },
              {
                id: 'b1',
                assistantId: 'a',
                name: 'Bot B',
                config: { replyBehavior: { aliases: { ...aliases, heart: '[LIKE]', like: '[YÊU]' } } },
              },
            ],
          }
        : url.endsWith('/assistants')
          ? { items: [agent] }
          : url.endsWith('assistant-resource-options')
            ? { documents: [], connections: [] }
            : { items: [] },
  }));
  put.mockRejectedValue({ response: { status: 409 } });
  const w = mount(Assistants, { props: { id: 'a' }, global: { stubs: { RouterLink: true } } });
  await flushPromises();
  const field = w.get<HTMLTextAreaElement>('[name=prompt]');
  expect(field.element.value).toBe('A [TIM] B');
  await w.get('[name=aliasBot]').setValue('a1');
  expect(field.element.value).toBe('A [YÊU] B');
  field.element.setSelectionRange(2, 2);
  await w.get('[data-test=insert-split]').trigger('click');
  expect(field.element.value).toBe('A [TACH_TIN][YÊU] B');
  await field.setValue(field.element.value + ' [YÊU] [YÊUX]');
  await w.get('[name=aliasBot]').setValue('b1');
  expect(field.element.value).toBe('A [TACH_TIN][LIKE] B [LIKE] [YÊUX]');
  await w.get('form').trigger('submit');
  expect(put).toHaveBeenCalledWith(
    '/chatbot/assistants/a',
    expect.objectContaining({ prompt: 'A {{reply.split}}{{reply.heart}} B {{reply.heart}} [YÊUX]' }),
  );
});

it('previews an attached legacy bot with only its applicable rules and preserves the shared draft', async () => {
  const agent = {
    id: 'a',
    name: 'Trợ lý',
    prompt: 'Chào khách. Kết lời {{reply.heart}}. Xưng em.',
    skillRevisionIds: [],
    toolAllowlist: [],
    revision: 1,
  };
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/capabilities')
      ? { providers: [] }
      : url.endsWith('/bots')
        ? { bots: [{ id: 'legacy', name: 'Bot cũ', assistantId: 'a', config: {} }] }
        : url.endsWith('/assistants')
          ? { items: [agent] }
          : url.endsWith('assistant-resource-options')
            ? { documents: [], connections: [] }
            : { items: [] },
  }));
  const w = mount(Assistants, { props: { id: 'a' }, global: { stubs: { RouterLink: true } } });
  await flushPromises();
  await w.get('[name=aliasBot]').setValue('legacy');
  expect(w.get('[data-test=prompt-preview]').text()).toBe('Chào khách. Xưng em.');
  expect(w.get<HTMLTextAreaElement>('[name=prompt]').element.value).toBe('Chào khách. Kết lời [TIM]. Xưng em.');
});

it('adds a selected template to editable instructions without overwriting or publishing', async () => {
  const agent = {
    id: 'a',
    name: 'Trợ lý',
    prompt: 'Chỉ trả lời về khóa học.',
    skillRevisionIds: [],
    toolAllowlist: [],
    revision: 1,
  };
  get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/capabilities') ? { providers: [] }
      : url.endsWith('/assistants') ? { items: [agent] }
      : url.endsWith('/assistant-prompt-templates') ? { items: [
        { id: 'one', name: 'Một', description: 'Mẫu một', instructions: 'Giữ nguyên.' },
        { id: 'two', name: 'Hai', description: 'Mẫu hai', instructions: 'Khi kết lời có thể {{reply.heart}}.' },
        { id: 'contextual-customer-support', name: 'Tư vấn theo ngữ cảnh', description: '', instructions: 'Giữ nhịp hội thoại.' },
      ] }
      : url.endsWith('assistant-resource-options') ? { documents: [], connections: [] }
      : { items: [] },
  }));
  put.mockClear();
  put.mockRejectedValue({ response: { status: 409 } });
  const w = mount(Assistants, { props: { id: 'a' }, global: { stubs: { RouterLink: true } } });
  await flushPromises();
  const input = w.get<HTMLTextAreaElement>('[name=prompt]');
  expect(input.element.value).toBe(agent.prompt);
  const details = w.get<HTMLDetailsElement>('[data-test=prompt-templates]');
  details.element.open = true;
  await details.trigger('toggle');
  await flushPromises();
  await w.get('[name=promptTemplate]').setValue('contextual-customer-support');
  expect(w.get('.prompt-template-preview').text()).toContain('tiếp tục yêu cầu đang chờ');
  expect(w.get('.prompt-template-preview').text()).toContain('Tra giá và lịch trong Tài liệu còn hiệu lực');
  await w.get('[name=promptTemplate]').setValue('two');
  expect(w.get('.prompt-template-preview').text()).toBe('Khi kết lời có thể [TIM].');
  await w.get('[data-test=insert-prompt-template]').trigger('click');
  expect(input.element.value).toBe(agent.prompt + '\n\nKhi kết lời có thể [TIM].');
  expect(put).not.toHaveBeenCalled();
  await input.setValue(input.element.value.replace('Khi kết lời', 'Chỉ khi phù hợp'));
  await w.get('form').trigger('submit');
  expect(put).toHaveBeenCalledWith('/chatbot/assistants/a', expect.objectContaining({
    prompt: agent.prompt + '\n\nChỉ khi phù hợp có thể {{reply.heart}}.',
  }));
});
