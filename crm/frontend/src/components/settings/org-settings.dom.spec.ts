// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, expect, it, vi } from 'vitest';
import OrgSettings from './OrgSettings.vue';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
const auth = vi.hoisted(() => ({ isOwner: true }));
beforeEach(() => { vi.resetAllMocks(); auth.isOwner = true; });
vi.mock('@/api/index', () => ({ api }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }));
vi.mock('@/composables/use-org-timezone', () => ({ formatInOrgTz: () => '12:00', refreshOrgTimezone: vi.fn() }));

function mountOrg() {
  return mount(OrgSettings, { global: { stubs: {
    VCard: { template: '<section><slot/></section>' }, VDialog: true, LoginPreview: true,
    VTextField: { props: ['modelValue','label'], emits: ['update:modelValue'], template: '<input :aria-label="label" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)"/>' },
    VBtn: { template: '<button><slot/></button>' }, VAlert: { template: '<div><slot/></div>' },
    VCardTitle: true, VCardText: true, VSpacer: true, VImg: true, VSelect: true, VAvatar: true, VIcon: true, VDivider: true, VProgressCircular: true, VProgressLinear: true,
  } } });
}

it('keeps the draft after a save error and sends only one concurrent save', async () => {
  api.get.mockResolvedValue({ data: { name: 'Original' } });
  let fail!: (reason: Error) => void;
  api.put.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  const wrapper = mountOrg();
  try {
    await flushPromises();
    const input = wrapper.get('input[aria-label="Tên tổ chức"]');
    expect((input.element as HTMLInputElement).value).toBe('Original');
    await input.setValue('Updated');
    expect(wrapper.getComponent({ name: 'LoginPreview' }).props('name')).toBe('Updated');
    const save = wrapper.findAll('button').find(b => b.text().includes('Lưu'))!;
    save.element.click(); save.element.click();
    expect(api.put).toHaveBeenCalledTimes(1);
    fail(new Error('offline')); await flushPromises();
    expect(wrapper.text()).toContain('Lỗi lưu');
    expect((input.element as HTMLInputElement).value).toBe('Updated');
  } finally { wrapper.unmount(); }
});

it('offers a retry and hides the editor until the saved profile has loaded', async () => {
  api.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ data: { name: 'Khôi phục' } });
  const wrapper = mountOrg();
  try {
    await flushPromises();
    expect(wrapper.find('input[aria-label="Tên tổ chức"]').exists()).toBe(false);
    await wrapper.get('button').trigger('click');
    await flushPromises();
    const input = wrapper.get('input[aria-label="Tên tổ chức"]');
    expect((input.element as HTMLInputElement).value).toBe('Khôi phục');
  } finally { wrapper.unmount(); }
});

it('saves the persisted branding fields and displays them on reopening', async () => {
  const stored = {
    name: 'Cơ sở', timezone: '+07:00', logoUrl: '/logo.png',
    slogan: 'Tận tâm', copyright: 'CRM', emailDomain: 'example.test',
  };
  api.get.mockImplementation(async () => ({ data: { ...stored } }));
  api.put.mockImplementation(async (_, values) => ({ data: Object.assign(stored, values) }));
  const wrapper = mountOrg();
  try {
    await flushPromises();
    await wrapper.get('input[aria-label="Tên tổ chức"]').setValue('Cơ sở mới');
    await wrapper.findAll('button').find(b => b.text().includes('Lưu'))!.trigger('click');
    await flushPromises();
    expect(api.put).toHaveBeenCalledWith('/organization', { ...stored, name: 'Cơ sở mới', slogan: 'Tận tâm' });
    expect(wrapper.text()).toContain('Đã lưu thành công');
  } finally { wrapper.unmount(); }
  const reopened = mountOrg();
  try {
    await flushPromises();
    expect(reopened.getComponent({ name: 'LoginPreview' }).props('name')).toBe('Cơ sở mới');
  } finally { reopened.unmount(); }
});

it('allows a read-only user to see the profile without edit actions', async () => {
  auth.isOwner = false;
  api.get.mockResolvedValue({ data: { name: 'Tổ chức' } });
  const wrapper = mountOrg();
  try {
    await flushPromises();
    expect(wrapper.get('input[aria-label="Tên tổ chức"]').attributes('disabled')).toBeDefined();
    expect(wrapper.findAll('button').some(b => b.text().includes('Lưu'))).toBe(false);
  } finally { wrapper.unmount(); }
});

it('keeps the draft while switching between general information and branding', async () => {
  api.get.mockResolvedValue({ data: { name: 'CRM' } });
  const wrapper = mountOrg();
  try {
    await flushPromises();
    await wrapper.get('input[aria-label="Tên tổ chức"]').setValue('CRM mới');
    const branding = wrapper.get('button[aria-controls="org-branding"]');
    expect(wrapper.get<HTMLElement>('#org-branding').element.style.display !== 'none').toBe(false);
    await branding.trigger('click');
    expect(wrapper.get<HTMLElement>('#org-branding').element.style.display !== 'none').toBe(true);
    expect(wrapper.get<HTMLElement>('#org-general').element.style.display !== 'none').toBe(false);
    await wrapper.get('button[aria-controls="org-general"]').trigger('click');
    expect((wrapper.get('input[aria-label="Tên tổ chức"]').element as HTMLInputElement).value).toBe('CRM mới');
  } finally { wrapper.unmount(); }
});
