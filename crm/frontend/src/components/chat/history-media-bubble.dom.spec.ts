// @vitest-environment jsdom
import { mount, flushPromises } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HistoryMediaBubble from './HistoryMediaBubble.vue';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get } }));

describe('historical album bubble', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it('keeps an expired slot and caption while loading a stored sibling through authenticated CRM API', async () => {
    const objectURL = vi.fn().mockReturnValue('blob:private-photo');
    const revoke = vi.fn();
    class MockURL extends URL {
      static createObjectURL = objectURL;
      static revokeObjectURL = revoke;
    }
    vi.stubGlobal('URL', MockURL);
    get.mockResolvedValue({ data: new Blob(['sample'], { type: 'image/png' }) });
    const wrapper = mount(HistoryMediaBubble, { props: {
      messageId: 'message-a', kind: 'image', caption: 'Chứng từ của khách',
      items: [
        { slot: 0, state: 'expired', name: 'Ảnh đầu', size: null, mime: null },
        { slot: 1, state: 'ready', name: 'Ảnh sau', size: 6, mime: 'image/png' },
      ],
    } });
    try {
      expect(wrapper.text()).toContain('Ảnh đã hết hạn');
      expect(wrapper.text()).toContain('Chứng từ của khách');
      expect(wrapper.findAll('button')).toHaveLength(1);
      expect(get).not.toHaveBeenCalled();
      await wrapper.get('button').trigger('click');
      await flushPromises();
      expect(get).toHaveBeenCalledWith('/chat/history-media/message-a/1',
        expect.objectContaining({ responseType: 'blob' }));
      expect(wrapper.get('img').attributes('src')).toBe('blob:private-photo');
      expect(wrapper.text()).toContain('Ảnh đã hết hạn');
    } finally { wrapper.unmount(); }
    expect(revoke).toHaveBeenCalledWith('blob:private-photo');
  });
});
