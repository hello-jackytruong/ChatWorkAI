// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, shallowMount } from '@vue/test-utils';
import ContactsView from './ContactsView.vue';
import MobileContactView from './MobileContactView.vue';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api', () => ({ api: { get } }));
vi.mock('vue-router', () => ({ useRouter: () => ({}), useRoute: () => ({ query: {} }) }));
vi.mock('@/composables/use-friend-socket', () => ({ useFriendSocket: () => {} }));
enableAutoUnmount(afterEach);
beforeEach(() => {
  const entries = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
  });
});
afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren(); });

const customer = {
  phone: null, source: null, status: null, nextAppointment: null, notes: null,
  tags: [], leadScore: 0, lastActivity: null, mergedInto: null,
  id: 'lan', fullName: 'Nguyễn Thị Lan', crmName: 'Khách hàng có tên rất dài '.repeat(6),
  lastInboundAt: '2026-01-01T12:00:00Z', lastInboundPreview: 'Nội dung riêng tư', redacted: true,
};
async function mountDesktop() {
  get.mockImplementation(async (path: string) => ({
    data: path === '/contacts' ? { contacts: [customer], total: 1 } : {},
  }));
  const wrapper = shallowMount(ContactsView, {
    attachTo: document.body,
    global: { stubs: {
      VMenu: { template: '<div><slot name="activator" :props="{}" /></div>' },
      VList: true, VListItem: true, VListItemTitle: true, VListSubheader: true,
      VIcon: true, VDivider: true, VAvatar: true,
      RouterLink: { template: '<a><slot /></a>' },
      PilotPageHeader: { template: '<header><slot name="actions" /><slot name="meta" /></header>' },
    } },
  });
  await flushPromises();
  return wrapper;
}

it('masks private previews including hover text', async () => {
  const wrapper = await mountDesktop();
  expect(wrapper.get('[data-contact-id="lan"]').text()).toContain(customer.crmName.trim());
  expect(wrapper.get('[data-contact-id="lan"]').html()).not.toContain(customer.lastInboundPreview);
});

it('places creation actions in the page header and keeps list controls together', async () => {
  const wrapper = await mountDesktop();
  const toolbar = wrapper.get('[aria-label="Công cụ khách hàng"]');
  expect(wrapper.get('header a').text()).toBe('Hồ sơ khách hàng');
  expect(toolbar.find('[name="contacts-search"]').exists()).toBe(true);
  expect(toolbar.find('[title="Công cụ dữ liệu & tùy chọn cột"]').exists()).toBe(true);
  await wrapper.get('header .btn-primary').trigger('click');
  expect(wrapper.findAllComponents({ name: 'CustomerProfileDialog' }).find(dialog => dialog.props('mode') === 'create')?.props('modelValue')).toBe(true);
  await wrapper.get('header .btn-quick-add').trigger('click');
  expect(wrapper.getComponent({ name: 'AddCustomerQuickDialog' }).props('modelValue')).toBe(true);
});

it('returns keyboard focus to the header button after closing a creation dialog', async () => {
  const wrapper = await mountDesktop();
  const create = wrapper.get<HTMLButtonElement>('header .btn-primary');
  create.element.focus();
  await create.trigger('click');
  const dialog = wrapper.findAllComponents({ name: 'CustomerProfileDialog' }).find(item => item.props('mode') === 'create')!;
  const close = document.createElement('button');
  document.body.append(close);
  close.focus();
  dialog.vm.$emit('update:modelValue', false);
  await flushPromises();
  expect(document.activeElement).toBe(create.element);
});

it('opens details by keyboard and restores focus, scroll and filters on Escape', async () => {
  const wrapper = await mountDesktop();
  const filterButton = wrapper.get('[aria-controls="contacts-filters"]');
  expect(filterButton.attributes('aria-expanded')).toBe('false');
  await filterButton.trigger('click');
  expect(filterButton.text()).toContain('1');
  await wrapper.get('select[title="Zalo"]').setValue('false');
  expect(filterButton.text()).toContain('2');
  await filterButton.trigger('click');
  expect(wrapper.find('#contacts-filters').isVisible()).toBe(false);
  await wrapper.get('.view-btn[title^="Chi tiết"]').trigger('click');
  const row = wrapper.get('[data-contact-id="lan"]');
  const list = wrapper.get('.scroll-wrap').element;
  list.scrollTop = 90;
  await row.trigger('keydown.enter');
  const pane = wrapper.get('.detail-pane');
  expect(document.activeElement).toBe(pane.element);
  await pane.trigger('keydown.esc');
  expect(wrapper.find('.detail-pane').exists()).toBe(false);
  expect(document.activeElement).toBe(row.element);
  expect(list.scrollTop).toBe(90);
  expect((wrapper.get('select[title="Zalo"]').element as HTMLSelectElement).value).toBe('false');
});

it('keeps mobile cards and the mobile profile while offering quick and full creation', async () => {
  get.mockResolvedValue({ data: { contacts: [customer], total: 1 } });
  const wrapper = shallowMount(MobileContactView, { global: { stubs: {
    VTextField: true, VChip: true, VProgressCircular: true, VImg: true, VIcon: true, VAvatar: true,
    VCard: { template: '<button><slot /></button>' }, VBtn: { template: '<button><slot /></button>' },
    RouterLink: { template: '<a><slot /></a>' },
    PilotPageHeader: { template: '<header><slot name="actions" /></header>' },
  } } });
  await flushPromises();
  const filterButton = wrapper.get('[aria-controls="mobile-contacts-filters"]');
  await filterButton.trigger('click');
  await wrapper.get('select[aria-label="Trạng thái khách hàng"]').setValue('interested');
  expect(filterButton.text()).toContain('1');
  expect(wrapper.get('header [aria-label="Thêm khách hàng"]').element).toBeTruthy();
  expect(wrapper.get('header a').text()).toBe('Hồ sơ khách hàng');
  const card = wrapper.get('.contact-card');
  expect(card.text()).toContain('Chưa có SĐT');
  await card.trigger('click');
  expect(wrapper.getComponent({ name: 'ContactDetailDialog' }).props('contact')).toMatchObject({ id: 'lan' });
  await wrapper.get('[aria-label="Thêm khách hàng nhanh"]').trigger('click');
  expect(wrapper.getComponent({ name: 'AddCustomerQuickDialog' }).props('modelValue')).toBe(true);
  await wrapper.get('[aria-label="Thêm khách hàng"]').trigger('click');
  expect(wrapper.getComponent({ name: 'ContactDetailDialog' }).props('contact')).toBeNull();
  // Quick-create can link to an existing customer outside the filtered list.
  const duplicate = { ...customer, id: 'other-customer' };
  await wrapper.setProps({ focusContact: duplicate, focusCardProfile: true });
  expect(wrapper.getComponent({ name: 'ContactDetailDialog' }).props('contact')).toMatchObject({ id: duplicate.id });
  expect(wrapper.getComponent({ name: 'ContactDetailDialog' }).props('initialTab')).toBe('card-profile');
});
