// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import MediaPublications from '@/components/chatbot/MediaPublications.vue';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get, post } }));

it('selects nick by name and keeps the scope of media saved from that nick', async () => {
  const savedPhoto = { id: 'photo', name: 'Ảnh buổi học', kind: 'image', sourceAccountId: 'nick-1' };
  get.mockReset().mockImplementation(async (url: string) => {
    if (url.endsWith('/media-accounts')) return { data: { accounts: [{ id: 'nick-1', name: 'Gienny' }] } };
    if (url.endsWith('/media-sources')) return { data: {
      items: [savedPhoto, { id: 'private', name: 'Ảnh riêng', kind: 'image', sourceAccountId: 'private-nick' }],
      albums: [],
    } };
    return { data: { items: [] } };
  });
  post.mockReset().mockResolvedValue({});
  const ui = mount(MediaPublications, { props: { assistantId: 'agent' } });
  try {
    await ui.get('button').trigger('click');
    await flushPromises();
    const scope = ui.get<HTMLSelectElement>('select[name=media-scope]');
    expect(scope.findAll('option').map(option => option.text())).toEqual(['Dùng chung cho trợ lý', 'Gienny']);
    await ui.findAll('button').find(button => button.text() === 'Tìm ảnh và tệp')!.trigger('click');
    await flushPromises();
    expect(get).toHaveBeenCalledWith('/chatbot/assistants/agent/media-sources',
      { params: { accountId: undefined, q: '', limit: 30 } });
    expect(ui.text()).not.toContain('Ảnh riêng');
    await ui.get('input[type=checkbox]').setValue(true);
    expect(scope.element.value).toBe('nick-1');
    expect(scope.attributes('disabled')).toBeDefined();
    expect(ui.get<HTMLTextAreaElement>('textarea[name=description]').element.value).toBe('Ảnh buổi học');
    await ui.get('form').trigger('submit');
    await flushPromises();
    expect(post).toHaveBeenCalledWith('/chatbot/assistants/agent/media-publications', expect.objectContaining({
      accountId: 'nick-1', description: 'Ảnh buổi học', items: [{ assetId: 'photo', required: false, description: 'Ảnh buổi học' }],
    }));
  } finally {
    ui.unmount();
  }
});

it('links a chat-sourced album intact and scopes its publication to the source nick', async () => {
  get.mockReset().mockImplementation(async (url: string) => {
    if (url.endsWith('/media-accounts')) return { data: { accounts: [{ id: 'nick-1', name: 'Gienny' }] } };
    if (url.endsWith('/media-sources')) return { data: {
      items: [], albums: [{ id: 'album', name: 'Ảnh lớp thứ Bảy', sourceAccountId: 'nick-1' }],
    } };
    return { data: { items: [] } };
  });
  post.mockReset().mockResolvedValue({});
  const ui = mount(MediaPublications, { props: { assistantId: 'agent' } });
  try {
    await ui.get('button').trigger('click');
    await flushPromises();
    await ui.findAll('button').find(button => button.text() === 'Tìm ảnh và tệp')!.trigger('click');
    await flushPromises();
    await ui.get('select[name=media-album]').setValue('album');
    expect(ui.get('select[name=media-scope]').attributes('disabled')).toBeDefined();
    await ui.get('form').trigger('submit');
    await flushPromises();
    expect(post.mock.lastCall?.[1]).toMatchObject({
      albumId: 'album', accountId: 'nick-1', description: 'Ảnh lớp thứ Bảy',
    });
    expect(post.mock.lastCall?.[1]).not.toHaveProperty('items');
  } finally {
    ui.unmount();
  }
});

it('picks from assistant-scoped sources and publishes using the selected order', async () => {
  get.mockReset().mockImplementation(async (url: string) => url.endsWith('/media-sources')
    ? { data: { items: [{ id: 'image', name: 'Ảnh lớp', kind: 'image' }, { id: 'pdf', name: 'Mô tả.pdf', kind: 'file' }], albums: [] } }
    : url.endsWith('/media-accounts') ? { data: { accounts: [] } } : { data: { items: [] } });
  post.mockResolvedValue({});
  const ui = mount(MediaPublications, { props: { assistantId: 'agent' } });
  await ui.get('button').trigger('click');
  await flushPromises();
  await ui.findAll('button').find(button => button.text() === 'Tìm ảnh và tệp')!.trigger('click');
  await flushPromises();
  const checks = ui.findAll('input[type=checkbox]');
  await checks[1].setValue(true);
  await checks[0].setValue(true);
  await ui.get('form').trigger('submit');
  await flushPromises();
  expect(get).toHaveBeenCalledWith('/chatbot/assistants/agent/media-sources', expect.any(Object));
  expect(post).toHaveBeenCalledWith('/chatbot/assistants/agent/media-publications', expect.objectContaining({
    items: [{ assetId: 'pdf', required: false, description: 'Mô tả.pdf' }, { assetId: 'image', required: false, description: 'Ảnh lớp' }],
  }));
  ui.unmount();
});

it('fills a scoped PDF suggestion and preserves a description edited while the file is being read', async () => {
  const pdf = { id: 'pdf', name: 'Lịch học.pdf', kind: 'file', mimeType: 'application/pdf', sourceAccountId: 'nick' };
  let finish: ((value: { data: { description: string } }) => void) | undefined;
  get.mockReset().mockImplementation(async (url: string) => {
    if (url.endsWith('/media-accounts')) return { data: { accounts: [{ id: 'nick', name: 'Nick tư vấn' }] } };
    if (url.endsWith('/media-sources')) return { data: { items: [pdf], albums: [] } };
    if (url.endsWith('/description')) return new Promise(resolve => { finish = resolve; });
    return { data: { items: [] } };
  });
  const ui = mount(MediaPublications, { props: { assistantId: 'agent' } });
  try {
    await ui.get('button').trigger('click');
    await flushPromises();
    const button = (name: string) => ui.findAll('button').find(item => item.text() === name)!;
    await button('Tìm ảnh và tệp').trigger('click');
    await flushPromises();
    await ui.get('input[type=checkbox]').setValue(true);
    const description = ui.get<HTMLTextAreaElement>('textarea[name=description]');
    await button('Gợi ý từ nội dung PDF').trigger('click');
    expect(get).toHaveBeenCalledWith('/chatbot/assistants/agent/media-sources/pdf/description', { params: { accountId: 'nick' } });
    finish?.({ data: { description: 'Lịch khai giảng.' } });
    await flushPromises();
    expect(description.element.value).toBe('Lịch khai giảng.');
    await button('Gợi ý từ nội dung PDF').trigger('click');
    await description.setValue('Lịch đã chỉnh.');
    finish?.({ data: { description: 'Đề xuất đến muộn.' } });
    await flushPromises();
    expect(description.element.value).toBe('Lịch đã chỉnh.');
  } finally {
    ui.unmount();
  }
});
