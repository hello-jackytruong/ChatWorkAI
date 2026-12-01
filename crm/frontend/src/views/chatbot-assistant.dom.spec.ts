// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import Assistants from './chatbot/Assistants.vue';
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
            { id: 'openai', name: 'P', hasKey: true, models: [{ id: 'm', reasoning: ['low'], tools: ['read_document'] }] },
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
  const mcp = w.get('[aria-label="Công cụ và kết nối MCP"] input');
  expect(mcp.attributes('disabled')).toBeDefined();
  await w.get('select[name=permission]').setValue('write');
  await mcp.setValue(true);
  await w.get('[name=prompt]').setValue('Đã chỉnh nội dung');
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(put).toHaveBeenCalledWith(
    '/chatbot/assistants/a',
    expect.objectContaining({ expectedRevision: 3, prompt: 'Đã chỉnh nội dung', skillRevisionIds: ['v2'], documentIds: ['hs3'], mcpToolIds: ['mcp:catalog/lookup'] }),
  );
  expect(w.text()).toContain('Phiên bản đã thay đổi');
  expect((w.get('[name=prompt]').element as HTMLTextAreaElement).value).toBe('Đã chỉnh nội dung');
});
