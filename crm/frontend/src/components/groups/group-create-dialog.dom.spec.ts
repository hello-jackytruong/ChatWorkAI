// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import GroupCreateDialog from './group-create-dialog.vue';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get } }));

const Autocomplete = defineComponent({
  name: 'VAutocomplete',
  props: ['items', 'modelValue'],
  emits: ['update:modelValue', 'update:search'],
  template: '<div />',
});
const TextField = defineComponent({
  name: 'VTextField',
  emits: ['update:modelValue'],
  template: '<input />',
});

afterEach(() => {
  get.mockReset();
});

it('keeps selected friends across searches and submits their Zalo UIDs', async () => {
  const lan = { userId: '123', displayName: 'Lan' };
  const minh = { userId: '456', zaloName: 'Minh' };
  get.mockResolvedValueOnce({ data: { data: [lan, minh] } });
  const dialog = mount(GroupCreateDialog, {
    props: { modelValue: true, accountId: 'nick-a', saving: false },
    global: {
      stubs: {
        VAutocomplete: Autocomplete,
        VTextField: TextField,
        VDialog: { template: '<div><slot /></div>' },
        VCard: { template: '<div><slot /></div>' },
        VCardTitle: true,
        VCardText: { template: '<div><slot /></div>' },
        VCardActions: { template: '<div><slot /></div>' },
        VIcon: true,
        VListItem: true,
        VSpacer: true,
        VBtn: { template: '<button><slot /></button>' },
      },
    },
  });
  try {
    await flushPromises();
    const picker = dialog.getComponent(Autocomplete);
    const firstFriend = picker.props('items')[0];
    expect(firstFriend).toMatchObject({ name: 'Lan', uid: '123' });
    picker.vm.$emit('update:modelValue', [firstFriend]);
    picker.vm.$emit('update:search', 'Minh');
    await flushPromises();
    expect(get).toHaveBeenCalledExactlyOnceWith('/zalo-accounts/nick-a/friends', expect.objectContaining({
      signal: expect.any(AbortSignal),
    }));
    expect(picker.props('modelValue')).toEqual([firstFriend]);
    picker.vm.$emit('update:modelValue', [firstFriend, picker.props('items')[1]]);
    dialog.getComponent(TextField).vm.$emit('update:modelValue', ' Nhóm chăm sóc ');
    await flushPromises();
    await dialog.findAll('button').at(-1)!.trigger('click');
    expect(dialog.emitted('create')).toEqual([[{ name: 'Nhóm chăm sóc', memberIds: ['123', '456'] }]]);

    get.mockResolvedValueOnce({ data: { data: [] } });
    await dialog.setProps({ accountId: 'nick-b' });
    expect(picker.props('modelValue')).toEqual([]);
    await dialog.findAll('button').at(-1)!.trigger('click');
    expect(dialog.emitted('create')).toHaveLength(1);
  } finally {
    dialog.unmount();
  }
});
