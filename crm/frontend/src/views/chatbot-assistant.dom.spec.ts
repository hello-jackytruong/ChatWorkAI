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
  await w.get('[name=prompt]').setValue('Đã chỉnh nội dung');
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(put).toHaveBeenCalledWith(
    '/chatbot/assistants/a',
    expect.objectContaining({ expectedRevision: 3, prompt: 'Đã chỉnh nội dung', skillRevisionIds: ['v2'], documentIds: ['hs3'], toolAllowlist: ['search_contacts'], mcpToolIds: ['mcp:catalog/lookup'] }),
  );
  expect(w.text()).toContain('Phiên bản đã thay đổi');
  expect((w.get('[name=prompt]').element as HTMLTextAreaElement).value).toBe('Đã chỉnh nội dung');
});

it('links a persisted private chat approval to the authenticated settings preview', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/assistants/sessions/:id?', component: Sessions },
    { path: '/assistants/history', component: { template: '<p>History</p>' } },
    { path: '/settings/dev/mcp', component: { template: '<p>MCP</p>' } },
  ] });
  get.mockImplementation(async (url: string) => ({ data: { items: url.endsWith('/available-assistants')
    ? [{ id: 'a', name: 'Trợ lý', publishedRevisionId: 'rev' }]
    : url.endsWith('/messages')
      ? [{ id: 'run', text: 'https://untrusted.example/approval', decision: 'reply', mcpApprovals: [{ approvalId: 'approval-1' }] }]
      : [{ id: 's', title: 'Chat riêng', createdAt: '2026-12-02T00:00:00.000Z' }],
  } }));
  await router.push('/assistants/sessions/s?assistantId=a');
  const wrapper = mount({ template: '<RouterView />' }, { global: { plugins: [router] } });
  await flushPromises();
  const link = wrapper.findAll('a').find(anchor => anchor.text() === 'Xem yêu cầu phê duyệt MCP');
  expect(link?.attributes('href')).toBe('/settings/dev/mcp?tab=approvals&approvalId=approval-1');
  expect(wrapper.find('a[href^="https://untrusted.example"]').exists()).toBe(false);
  wrapper.unmount();
});
