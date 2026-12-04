// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import CustomerProfilesView from './CustomerProfilesView.vue';
import ContactCardProfile from '@/components/customer-profiles/ContactCardProfile.vue';

const { get, post, patch, canAccess } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), patch: vi.fn(), canAccess: vi.fn(),
}));
vi.mock('@/api/index', () => ({ api: { get, post, patch } }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ canAccess }) }));
enableAutoUnmount(afterEach);

const product = { id: 'product-1', name: 'Visa', active: true, activationDays: 45, annualFeeWaiverMonths: 12 };
const profile = {
  id: 'profile-1', contact: { id: 'contact-1', fullName: 'Nguyễn Thị Lan', phone: '84901234567', email: null },
  canEdit: true,
  company: null, cccdLast6: '001234', cardProductId: product.id, cardProductName: product.name,
  creditLimit: null, submittedOn: null, approvedOn: '2026-11-01', issuedOn: null, activatedOn: null,
  status: 'APPROVED', activationDays: 30, annualFeeWaiverMonths: 6,
  activationDueOn: '2026-12-01', activationStatus: 'OVERDUE', daysUntilActivationDue: -2,
  annualFeeWaiverEndsOn: '2027-05-01',
};
const counts = { SUBMITTED: 23, NEEDS_INFO: 2, APPROVED: 1, REJECTED: 0 };

function mockApi(path: string) {
  if (path === '/card-products') return { data: { items: [product] } };
  if (path === '/customer-profiles/' + profile.id) return { data: profile };
  return { data: { items: [profile], total: 26, counts, spendingCounts: { UNKNOWN: 22, NOT_SPENT: 3, SPENT: 1 } } };
}

beforeEach(() => {
  vi.resetAllMocks();
  get.mockImplementation(async (path: string) => mockApi(path));
  post.mockImplementation(async (path: string) => path === '/customer-profiles/search' ? mockApi(path) : { data: profile });
  patch.mockResolvedValue({ data: { ...profile, company: 'Công ty Lan' } });
  canAccess.mockReturnValue(true);
});

async function mountPage(query = '') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/contacts', component: { template: '<div />' } },
      { path: '/contacts/customer-profiles', component: CustomerProfilesView },
    ],
  });
  await router.push('/contacts/customer-profiles' + query);
  const page = mount(CustomerProfilesView, { global: { plugins: [router] } });
  await flushPromises();
  return page;
}

function button(wrapper: VueWrapper, label: string) {
  const match = wrapper.findAll('button').find(item => item.text() === label);
  expect(match, label).toBeDefined();
  return match!;
}

it('shows API counts and combines filters from page one', async () => {
  const page = await mountPage();
  expect(page.get('[aria-label="Thống kê hồ sơ"]').text()).toContain('Đã lên hồ sơ23');
  expect(page.text()).toContain(profile.contact.fullName);
  expect(page.text()).toContain('Quá hạn');
  expect(page.text()).toContain('Chưa chi tiêu: 3');
  expect(page.text()).toContain('Chưa có dữ liệu: 22');
  await button(page, 'Trang sau').trigger('click');
  await flushPromises();
  expect(post).toHaveBeenLastCalledWith('/customer-profiles/search', expect.objectContaining({ page: 2 }), expect.anything());
  await page.get('[name="q"]').setValue('0901234567');
  await page.get('[name="cccdLast6"]').setValue('001234');
  await page.get('[name="status"]').setValue('APPROVED');
  await page.get('[name="cardProductId"]').setValue(product.id);
  await page.get('[name="activationStatus"]').setValue('OVERDUE');
  await page.get('[name="spendingStatus"]').setValue('NOT_SPENT');
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(post).toHaveBeenLastCalledWith('/customer-profiles/search', expect.objectContaining({
      q: '0901234567', cccdLast6: '001234', status: 'APPROVED',
      cardProductId: product.id, activationStatus: 'OVERDUE', spendingStatus: 'NOT_SPENT', page: 1,
  }), expect.anything());
});

it('renders errors and an empty list after retrying', async () => {
  post.mockRejectedValueOnce(new Error('Không kết nối'));
  const page = await mountPage();
  expect(page.get('[role="alert"]').text()).toContain('Không tải được danh sách hồ sơ');
  post.mockResolvedValueOnce({ data: { items: [], total: 0, counts: { SUBMITTED: 0, NEEDS_INFO: 0, APPROVED: 0, REJECTED: 0 } } });
  await button(page, 'Thử lại').trigger('click');
  await flushPromises();
  expect(page.text()).toContain('Không tìm thấy hồ sơ');
});

it('filters by inactive products used in visible dossiers without offering them for new dossiers', async () => {
  const retired = { ...product, id: 'product-retired', name: 'Thẻ đã ngừng', active: false };
  canAccess.mockImplementation((resource: string) => resource === 'contact');
  get.mockImplementation(async (path: string) => path === '/card-products'
    ? { data: { items: [product, retired] } }
    : mockApi(path));
  const page = await mountPage();
  expect(get).toHaveBeenCalledWith('/card-products', expect.objectContaining({ params: { includeUsedInactive: true } }));
  expect(page.get('[name="cardProductId"]').text()).toContain(retired.name);
  expect(page.get('table').text()).not.toContain(retired.name);
  await button(page, 'Tạo hồ sơ').trigger('click');
  expect(page.get('[name="cardProductId"]').text()).toContain(product.name);
  expect(page.get('[name="cardProductId"]').text()).not.toContain(retired.name);
});

it('creates with just a name and phone, then opens the saved dossier', async () => {
  const page = await mountPage();
  await button(page, 'Tạo hồ sơ').trigger('click');
  await page.get('[name="fullName"]').setValue(profile.contact.fullName);
  await page.get('[name="phone"]').setValue('0901234567');
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(post).toHaveBeenCalledWith('/customer-profiles', { fullName: profile.contact.fullName, phone: '0901234567' });
  expect(page.get('a[href="/contacts?focus=contact-1&tab=card-profile"]').text()).toBe('Mở chi tiết khách hàng');
  expect(page.text()).toContain('01/12/2026');
  expect(page.text()).toContain('01/05/2027');
});

it('keeps an unsaved draft after a conflict, links the readable dossier and rejects a full CCCD', async () => {
  const page = await mountPage();
  await button(page, 'Tạo hồ sơ').trigger('click');
  await page.get('[name="fullName"]').setValue(profile.contact.fullName);
  await page.get('[name="phone"]').setValue('0901234567');
  await page.get('[name="cccdLast6"]').setValue('012345678901');
  await page.get('form').trigger('submit');
  expect(post).not.toHaveBeenCalledWith('/customer-profiles', expect.anything());
  expect(page.get('[role="alert"]').text()).toContain('6 chữ số');
  await page.get('[name="cccdLast6"]').setValue('001234');
  await page.get('[name="cardProductId"]').setValue(product.id);
  expect(page.text()).toContain('45 ngày');
  expect(page.text()).toContain('12 tháng');
  post.mockRejectedValueOnce({ response: { status: 409, data: { error: 'Số điện thoại đã có hồ sơ', existingProfileId: profile.id } } });
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(post).toHaveBeenCalledWith('/customer-profiles', expect.objectContaining({ cccdLast6: '001234' }));
  expect(page.get('[role="alert"]').text()).toContain('Số điện thoại đã có hồ sơ');
  expect(page.get('a[href="/contacts/customer-profiles?profile=profile-1"]').text()).toBe('Mở hồ sơ đã có');
  expect((page.get('[name="cccdLast6"]').element as HTMLInputElement).value).toBe('001234');
});

it('keeps the original policy when editing a dossier and sends only dossier fields', async () => {
  const page = await mountPage('?profile=profile-1');
  expect(page.text()).toContain('30 ngày');
  expect(page.text()).toContain('6 tháng');
  await button(page, 'Sửa hồ sơ').trigger('click');
  expect(page.text()).toContain('30 ngày');
  expect(page.text()).toContain('6 tháng');
  expect(page.get('[name="phone"]').attributes('readonly')).toBeDefined();
  await page.get('[name="company"]').setValue('Công ty Lan');
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(patch).toHaveBeenCalledWith('/customer-profiles/profile-1', { company: 'Công ty Lan' });
  expect(page.text()).toContain('Công ty Lan');
});

it('saves a manual spending observation as a focused update', async () => {
  patch.mockResolvedValueOnce({ data: { ...profile, spendingStatus: 'SPENT' } });
  const page = await mountPage('?profile=profile-1');
  await button(page, 'Sửa hồ sơ').trigger('click');
  await page.get('[name="spendingStatus"]').setValue('SPENT');
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(patch).toHaveBeenCalledWith('/customer-profiles/profile-1', { spendingStatus: 'SPENT' });
  expect(page.text()).toContain('Đã chi tiêu');
});

it('respects Contact and settings grants', async () => {
  canAccess.mockImplementation((resource: string, action: string = 'access') => resource === 'contact' && action === 'access');
  const page = await mountPage();
  expect(page.text()).not.toContain('Tạo hồ sơ');
  expect(page.text()).not.toContain('Cấu hình dòng thẻ');
  const detail = await mountPage('?profile=profile-1');
  expect(detail.text()).not.toContain('Sửa hồ sơ');
});

it('hides record actions when a user with the edit grant has view-only access to a specific contact', async () => {
  get.mockImplementation(async (path: string) => {
    if (path === '/customer-profiles') return { data: { items: [], total: 0, counts, canEditContact: false } };
    if (path === '/customer-profiles/profile-1') return { data: { ...profile, canEdit: false } };
    return mockApi(path);
  });
  const detail = await mountPage('?profile=profile-1');
  expect(detail.text()).toContain(profile.contact.fullName);
  expect(detail.text()).not.toContain('Sửa hồ sơ');
  const section = mount(ContactCardProfile, { props: { contact: profile.contact } });
  await flushPromises();
  expect(section.text()).toContain('chưa có hồ sơ mở thẻ');
  expect(section.text()).not.toContain('Tạo hồ sơ');
});

it('prefills identity when creating a dossier from an editable Contact', async () => {
  get.mockImplementation(async (path: string) => {
    if (path === '/customer-profiles') return { data: { items: [], total: 0, counts, canEditContact: true } };
    return mockApi(path);
  });
  const section = mount(ContactCardProfile, { props: { contact: profile.contact } });
  await flushPromises();
  expect(get).toHaveBeenCalledWith('/customer-profiles', expect.objectContaining({
    params: { contactId: profile.contact.id, limit: 1 },
  }));
  await button(section, 'Tạo hồ sơ').trigger('click');
  expect((section.get('[name="fullName"]').element as HTMLInputElement).value).toBe(profile.contact.fullName);
  expect(section.get('[name="phone"]').attributes('readonly')).toBeDefined();
  await section.get('form').trigger('submit');
  await flushPromises();
  expect(post).toHaveBeenCalledWith('/customer-profiles', {
    contactId: profile.contact.id, fullName: profile.contact.fullName, phone: profile.contact.phone,
  });
  expect(section.text()).toContain('01/12/2026');
});

it('opens product configuration from a draft and returns with the selected product', async () => {
  const page = await mountPage();
  await button(page, 'Tạo hồ sơ').trigger('click');
  await page.get('[name="fullName"]').setValue(profile.contact.fullName);
  await button(page, 'Cấu hình dòng thẻ').trigger('click');
  await flushPromises();
  expect(get).toHaveBeenCalledWith('/card-products', expect.objectContaining({ params: { includeInactive: true } }));
  await button(page, 'Chọn Visa').trigger('click');
  await flushPromises();
  expect((page.get('[name="fullName"]').element as HTMLInputElement).value).toBe(profile.contact.fullName);
  expect((page.get('[name="cardProductId"]').element as HTMLSelectElement).value).toBe(product.id);
});

it('protects card configuration actions with the matching settings grant', async () => {
  canAccess.mockImplementation((resource: string, action: string = 'access') =>
    resource === 'contact' || (resource === 'settings' && action === 'edit'));
  const page = await mountPage();
  await button(page, 'Cấu hình dòng thẻ').trigger('click');
  await flushPromises();
  expect(page.text()).not.toContain('Thêm dòng thẻ');
  await page.get('[aria-label="Sửa Visa"]').trigger('click');
  await page.get('input[type="checkbox"]').setValue(false);
  patch.mockResolvedValueOnce({ data: { ...product, active: false } });
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(patch).toHaveBeenLastCalledWith('/card-products/product-1', {
    name: product.name, activationDays: 45, annualFeeWaiverMonths: 12, active: false,
  });
  expect(page.text()).toContain('Ngừng sử dụng');
});
