<template>
  <div class="dossiers-page profile-stack">
    <RouterLink class="profile-link contacts-link" to="/contacts">Khách hàng</RouterLink>
    <PilotPageHeader :title="heading">
      <template #actions>
        <button v-if="!configuring && canConfigure" type="button" class="profile-button" @click="showSettings">
          Cấu hình dòng thẻ
        </button>
        <button v-if="!configuring && !mode && canCreate" type="button" class="profile-button profile-button-primary"
          @click="startCreate">
          Tạo hồ sơ
        </button>
      </template>
    </PilotPageHeader>

    <CardProductSettings v-if="configuring" class="dossier-surface"
      :can-create="canCreateProduct" :can-edit="canEditProduct" :choose-product="mode === 'create' || mode === 'edit'"
      @close="closeSettings" @choose="chooseProduct" @changed="loadProducts" />

    <section v-if="mode" v-show="!configuring" class="dossier-surface profile-stack">
      <button type="button" class="profile-button back-button" @click="backToList">Danh sách hồ sơ</button>
      <CustomerProfileForm v-if="mode === 'create' || (mode === 'edit' && selected)"
        :key="selected?.id || 'new'" :profile="selected || undefined" :products="activeProducts"
        :products-error="productsError" :chosen-product="chosenProduct"
        @cancel="cancelForm" @saved="onSaved" @retry-products="loadProducts" />
      <p v-else-if="detailLoading" role="status">Đang tải hồ sơ…</p>
      <div v-else-if="detailError" class="profile-error" role="alert">
        {{ detailError }}
        <button type="button" class="profile-button" @click="loadSelected()">Thử lại</button>
      </div>
      <CustomerProfileSummary v-else-if="selected" :profile="selected">
        <template #actions>
          <button v-if="canEdit && selected.canEdit" type="button" class="profile-button" @click="startEdit">Sửa hồ sơ</button>
          <RouterLink class="profile-link"
            :to="{ path: '/contacts', query: { focus: selected.contact.id, tab: 'card-profile' } }">
            Mở chi tiết khách hàng
          </RouterLink>
        </template>
      </CustomerProfileSummary>
    </section>

    <template v-else-if="!configuring">
      <section v-if="result" class="dossier-metrics" aria-label="Thống kê hồ sơ">
        <button type="button" class="dossier-metric" :aria-pressed="!applied.status" @click="filterStatus('')">
          <span>Tất cả hồ sơ</span><strong>{{ allStatusCount }}</strong>
        </button>
        <button v-for="(label, key) in profileStatusLabels" :key="key" type="button" class="dossier-metric"
          :aria-pressed="applied.status === key" @click="filterStatus(key)">
          <span>{{ label }}</span><strong>{{ result.counts[key] }}</strong>
        </button>
      </section>

      <form class="dossier-surface profile-stack" aria-label="Tìm và lọc hồ sơ" novalidate @submit.prevent="applyFilters">
        <div class="profile-grid dossier-filters">
          <label class="profile-field">
            Tìm hồ sơ
            <input v-model.trim="filters.q" name="q" type="search" placeholder="Tên hoặc số điện thoại"
              autocomplete="off" maxlength="240" />
          </label>
          <label class="profile-field">
            6 số cuối CCCD
            <input v-model="filters.cccdLast6" name="cccdLast6" inputmode="numeric" pattern="[0-9]{6}" autocomplete="off"
              title="Nhập đúng 6 chữ số cuối CCCD" />
          </label>
          <label class="profile-field">
            Trạng thái hồ sơ
            <select v-model="filters.status" name="status">
              <option value="">Tất cả trạng thái</option>
              <option v-for="(label, value) in profileStatusLabels" :key="value" :value="value">{{ label }}</option>
            </select>
          </label>
          <label class="profile-field">
            Dòng thẻ
            <select v-model="filters.cardProductId" name="cardProductId" :disabled="!products?.length">
              <option value="">Tất cả dòng thẻ</option>
              <option v-for="product in products" :key="product.id" :value="product.id">{{ product.name }}</option>
            </select>
          </label>
          <label class="profile-field">
            Trạng thái kích hoạt
            <select v-model="filters.activationStatus" name="activationStatus">
              <option value="">Tất cả trạng thái</option>
              <option v-for="(label, value) in activationStatusLabels" :key="value" :value="value">{{ label }}</option>
            </select>
          </label>
        </div>
        <label class="profile-field">
          Ghi nhận chi tiêu
          <select v-model="filters.spendingStatus" name="spendingStatus">
            <option value="">Tất cả</option>
            <option v-for="(label, value) in spendingStatusLabels" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <p v-if="result?.spendingCounts" class="profile-muted">
          Đã chi tiêu: {{ result.spendingCounts.SPENT }} · Chưa chi tiêu: {{ result.spendingCounts.NOT_SPENT }} ·
          Chưa có dữ liệu: {{ result.spendingCounts.UNKNOWN }}
        </p>
        <p v-if="filterError" role="alert" class="profile-error">{{ filterError }}</p>
        <div class="profile-actions">
          <button type="submit" class="profile-button profile-button-primary">Tìm kiếm</button>
          <button type="button" class="profile-button" @click="resetFilters">Xóa bộ lọc</button>
        </div>
        <div v-if="productsError" role="alert" class="profile-error">
          {{ productsError }} <button type="button" class="profile-button" @click="loadProducts">Thử lại dòng thẻ</button>
        </div>
      </form>

      <p v-if="loading" class="dossier-surface" role="status">Đang tải danh sách hồ sơ…</p>
      <div v-else-if="listError" class="dossier-surface profile-error" role="alert">
        {{ listError }} <button type="button" class="profile-button" @click="loadList">Thử lại</button>
      </div>
      <p v-else-if="!result?.items.length" class="dossier-surface" role="status">Không tìm thấy hồ sơ</p>
      <section v-else class="dossier-results" aria-label="Danh sách hồ sơ">
        <p class="dossier-match-count profile-muted" role="status">{{ result.total }} hồ sơ</p>
        <table class="dossier-table" aria-label="Hồ sơ mở thẻ">
          <thead>
            <tr>
              <th scope="col">Khách hàng</th><th scope="col">Số điện thoại</th><th scope="col">Dòng thẻ</th>
              <th scope="col">Trạng thái hồ sơ</th><th scope="col">Kích hoạt</th><th scope="col">Hạn kích hoạt</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in result.items" :key="item.id">
              <td class="dossier-customer">
                <RouterLink class="profile-link"
                  :to="{ path: customerProfilesPath, query: { profile: item.id } }">
                  {{ item.contact.fullName || 'Khách hàng' }}
                </RouterLink>
              </td>
              <td><span class="mobile-cell-label">Số điện thoại</span>{{ displayPhone(item.contact.phone) || '—' }}</td>
              <td><span class="mobile-cell-label">Dòng thẻ</span>{{ item.cardProductName || '—' }}</td>
              <td><span class="mobile-cell-label">Trạng thái hồ sơ</span><span class="dossier-badge" :data-status="item.status">{{ profileStatusLabels[item.status] }}</span></td>
              <td><span class="mobile-cell-label">Kích hoạt</span><span class="dossier-badge" :data-status="item.activationStatus">{{ activationStatusLabels[item.activationStatus] }}</span></td>
              <td><span class="mobile-cell-label">Hạn kích hoạt</span>{{ formatProfileDate(item.activationDueOn) }}</td>
            </tr>
          </tbody>
        </table>
        <nav v-if="totalPages > 1" class="dossier-pagination profile-actions" aria-label="Phân trang hồ sơ">
          <button type="button" class="profile-button" :disabled="page <= 1" @click="changePage(page - 1)">Trang trước</button>
          <span>Trang {{ page }} / {{ totalPages }}</span>
          <button type="button" class="profile-button" :disabled="page >= totalPages" @click="changePage(page + 1)">Trang sau</button>
        </nav>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { displayPhone } from '@/composables/use-phone-format';
import PilotPageHeader from '@/components/ui/PilotPageHeader.vue';
import CardProductSettings from '@/components/customer-profiles/CardProductSettings.vue';
import CustomerProfileForm from '@/components/customer-profiles/CustomerProfileForm.vue';
import CustomerProfileSummary from '@/components/customer-profiles/CustomerProfileSummary.vue';
import {
  activationStatusLabels, customerProfilesPath, formatProfileDate, getCustomerProfile, listCardProducts,
  profileApiError, profileStatusLabels, searchCustomerProfiles, spendingStatusLabels,
  type ActivationStatus, type CardProduct, type CustomerProfile, type ProfileList, type ProfileStatus, type SpendingStatus,
} from '@/api/customer-profiles';
import '@/components/customer-profiles/customer-profiles.css';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const canEdit = computed(() => auth.canAccess('contact', 'edit'));
const canCreate = computed(() => canEdit.value || auth.canAccess('contact', 'create'));
const canCreateProduct = computed(() => auth.canAccess('settings', 'create'));
const canEditProduct = computed(() => auth.canAccess('settings', 'edit'));
const canConfigure = computed(() => canCreateProduct.value || canEditProduct.value);

const limit = 20;
const page = ref(1);
const emptyFilters = {
  q: '',
  cccdLast6: '',
  status: '' as ProfileStatus | '',
  cardProductId: '',
  activationStatus: '' as ActivationStatus | '',
  spendingStatus: '' as SpendingStatus | '',
};
const filters = reactive({ ...emptyFilters });
const applied = ref({ ...emptyFilters });
const result = ref<ProfileList | null>(null);
const totalPages = computed(() => Math.max(1, Math.ceil((result.value?.total ?? 0) / limit)));
const allStatusCount = computed(() => Object.values(result.value?.counts ?? {}).reduce((total, count) => total + count, 0));
const loading = ref(false);
const filterError = ref('');
const listError = ref('');
let listRequest: AbortController | undefined;

async function loadList() {
  listRequest?.abort();
  const request = new AbortController();
  listRequest = request;
  loading.value = true;
  listError.value = '';
  const { q, cccdLast6, status, cardProductId, activationStatus, spendingStatus } = applied.value;
  try {
    const data = await searchCustomerProfiles({
      page: page.value,
      limit,
      q: q || undefined,
      cccdLast6: cccdLast6 || undefined,
      status: status || undefined,
      cardProductId: cardProductId || undefined,
      activationStatus: activationStatus || undefined,
      spendingStatus: spendingStatus || undefined,
    }, request.signal);
    if (request.signal.aborted) return;
    result.value = data;
    if (page.value > totalPages.value) changePage(totalPages.value);
  } catch (cause) {
    if (request.signal.aborted) return;
    listError.value = profileApiError(cause, 'Không tải được danh sách hồ sơ.').message;
    result.value = null;
  } finally {
    if (!request.signal.aborted) loading.value = false;
  }
}

function changePage(nextPage: number) {
  page.value = nextPage;
  void loadList();
}

function applyFilters() {
  filterError.value = '';
  if (filters.cccdLast6 && !/^[0-9]{6}$/.test(filters.cccdLast6)) {
    filterError.value = 'Nhập đúng 6 chữ số cuối CCCD.';
    return;
  }
  applied.value = { ...filters };
  changePage(1);
}

function filterStatus(status: ProfileStatus | '') {
  filters.status = status;
  applied.value = { ...applied.value, status };
  changePage(1);
}

function resetFilters() {
  Object.assign(filters, emptyFilters);
  applyFilters();
}

const products = ref<CardProduct[] | null>(null);
const activeProducts = computed(() => products.value?.filter(product => product.active) ?? null);
const productsError = ref('');
let productsRequest: AbortController | undefined;

async function loadProducts() {
  productsRequest?.abort();
  const request = new AbortController();
  productsRequest = request;
  productsError.value = '';
  try {
    const items = await listCardProducts('includeUsedInactive', request.signal);
    if (!request.signal.aborted) products.value = items;
  } catch (cause) {
    if (!request.signal.aborted) productsError.value = profileApiError(cause, 'Không tải được dòng thẻ.').message;
  }
}

const mode = ref<'create' | 'read' | 'edit' | null>(null);
const configuring = ref(false);
const chosenProduct = ref<CardProduct | null>(null);
const selected = ref<CustomerProfile | null>(null);
const detailLoading = ref(false);
const detailError = ref('');
const selectedId = computed(() => typeof route.query.profile === 'string' ? route.query.profile : '');
const heading = computed(() => {
  if (configuring.value) return 'Cấu hình dòng thẻ';
  if (mode.value === 'create') return 'Tạo hồ sơ';
  if (mode.value === 'edit') return 'Sửa hồ sơ';
  return mode.value === 'read' ? 'Chi tiết hồ sơ' : 'Hồ sơ khách hàng';
});
let detailRequest: AbortController | undefined;

async function loadSelected() {
  detailRequest?.abort();
  detailError.value = '';
  if (!selectedId.value) {
    selected.value = null;
    detailLoading.value = false;
    mode.value = null;
    return;
  }
  mode.value = 'read';
  if (selected.value?.id === selectedId.value) return;
  selected.value = null;
  detailLoading.value = true;
  const request = new AbortController();
  detailRequest = request;
  try {
    const data = await getCustomerProfile(selectedId.value, request.signal);
    if (!request.signal.aborted) selected.value = data;
  } catch (cause) {
    if (!request.signal.aborted) detailError.value = profileApiError(cause, 'Không tải được hồ sơ.').message;
  } finally {
    if (!request.signal.aborted) detailLoading.value = false;
  }
}

watch(selectedId, loadSelected, { immediate: true });
onMounted(() => {
  void loadList();
  void loadProducts();
});
onBeforeUnmount(() => {
  listRequest?.abort();
  detailRequest?.abort();
  productsRequest?.abort();
});

function startCreate() {
  chosenProduct.value = null;
  mode.value = 'create';
}
function startEdit() {
  chosenProduct.value = null;
  mode.value = 'edit';
}
function showSettings() {
  configuring.value = true;
}
function closeSettings() {
  configuring.value = false;
  void nextTick(() => document.querySelector<HTMLElement>('.dossiers-page header button')?.focus());
}
function chooseProduct(product: CardProduct) {
  const options = [...(products.value ?? [])];
  const index = options.findIndex(option => option.id === product.id);
  if (index === -1) options.push(product);
  else options[index] = product;
  products.value = options;
  chosenProduct.value = { ...product };
  configuring.value = false;
}
function cancelForm() {
  mode.value = selected.value ? 'read' : null;
}
function backToList() {
  if (selectedId.value) void router.push({ path: customerProfilesPath });
  else cancelForm();
}
function onSaved(profile: CustomerProfile) {
  selected.value = profile;
  mode.value = 'read';
  if (selectedId.value !== profile.id) {
    void router.replace({ path: customerProfilesPath, query: { profile: profile.id } });
  }
  void loadList();
}
</script>

<style scoped>
.dossiers-page { padding: 16px 20px 24px; background: var(--pilot-surface-muted, var(--surface-2)); min-height: 100%; }
.contacts-link { justify-self: start; font-size: 13px; }
.dossier-surface, .dossier-results, .dossier-metric { background: var(--pilot-surface, var(--surface)); border: 1px solid var(--pilot-border, var(--line)); border-radius: var(--ui-r-card, 12px); }
.dossier-surface { padding: 16px; }
.dossier-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(145px, 100%), 1fr)); gap: 8px; }
.dossier-metric { display: grid; text-align: start; align-content: space-between; gap: 4px; padding: 10px 12px; min-height: 64px; cursor: pointer; }
.dossier-metric span { font-size: 13px; color: var(--pilot-muted, var(--ink-3)); }
.dossier-metric strong { font-size: 18px; }
.dossier-metric[aria-pressed="true"] { border-color: var(--pilot-accent, var(--brand)); }
.dossier-filters { grid-template-columns: repeat(auto-fit, minmax(min(160px, 100%), 1fr)); }
.back-button { justify-self: start; }
.dossier-table { width: 100%; border-collapse: collapse; text-align: start; }
.dossier-match-count { padding: 10px 12px 0; }
.dossier-table :is(th, td) { padding: 12px; border-bottom: 1px solid var(--pilot-border, var(--line)); overflow-wrap: anywhere; }
.dossier-table th { color: var(--pilot-muted, var(--ink-3)); font-size: 13px; text-align: start; }
.dossier-table td { font-size: 14px; }
.dossier-customer { font-weight: 650; }
.dossier-badge { display: inline-block; padding: 2px 8px; border-radius: 12px; background: var(--pilot-surface-muted, var(--surface-2)); font-size: 12px; }
.dossier-badge:is([data-status="APPROVED"], [data-status="ACTIVATED"]) { color: rgb(var(--v-theme-success)); }
.dossier-badge:is([data-status="REJECTED"], [data-status="OVERDUE"]) { color: rgb(var(--v-theme-error)); }
.mobile-cell-label { display: none; }
.dossier-pagination { justify-content: center; padding: 10px; font-size: 13px; }
@media (max-width: 767px) {
  .dossiers-page { padding: 12px 12px 24px; }
  .dossier-surface { padding: 12px; }
  .dossier-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dossier-metric:first-child { grid-column: 1 / -1; }
  .dossier-results { background: transparent; border: none; }
  .dossier-table, .dossier-table tbody { display: grid; gap: 8px; }
  .dossier-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .dossier-table tr { display: grid; gap: 6px; padding: 12px; background: var(--pilot-surface, var(--surface)); border: 1px solid var(--pilot-border, var(--line)); border-radius: var(--ui-r-card, 12px); }
  .dossier-table td { display: flex; justify-content: space-between; gap: 10px; align-items: baseline; padding: 0; border: 0; }
  .dossier-customer a { min-height: 44px; display: inline-flex; align-items: center; }
  .mobile-cell-label { display: inline; color: var(--pilot-muted, var(--ink-3)); font-size: 12px; }
}
</style>
