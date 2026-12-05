<template>
  <section class="profile-stack" aria-label="Hồ sơ mở thẻ của khách hàng">
    <p v-if="loading" role="status">Đang tải hồ sơ mở thẻ…</p>
    <div v-else-if="error" class="profile-error" role="alert">
      {{ error }}
      <button type="button" class="profile-button" @click="load()">Thử lại</button>
    </div>
    <CustomerProfileForm v-else-if="editing" :contact="contact" :profile="selected"
      :products="products" :products-error="productsError"
      @cancel="editing = false" @saved="onSaved" @retry-products="loadProducts" />
    <template v-else>
      <p v-if="!profiles.length">Khách hàng này chưa có hồ sơ mở thẻ.</p>
      <button v-if="canEdit && contact.phone" type="button" class="profile-button profile-button-primary"
        @click="edit()">Tạo hồ sơ</button>
      <p v-else-if="canEdit" class="profile-muted">Thêm số điện thoại chính trong thông tin khách hàng để tạo hồ sơ.</p>
      <CustomerProfileSummary v-for="profile in profiles" :key="profile.id" :profile="profile">
        <template #actions>
          <button v-if="canEdit" type="button" class="profile-button" @click="edit(profile)">Sửa hồ sơ</button>
        </template>
      </CustomerProfileSummary>
      <nav v-if="total > pageSize" class="profile-actions" aria-label="Phân trang hồ sơ">
        <button type="button" class="profile-button" :disabled="page === 1" @click="load(page - 1)">Trang trước</button>
        <button type="button" class="profile-button" :disabled="page * pageSize >= total" @click="load(page + 1)">Trang sau</button>
      </nav>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { listCardProducts, listCustomerProfiles, profileApiError, type CardProduct, type CustomerProfile, type ProfileContact } from '@/api/customer-profiles';
import CustomerProfileForm from './CustomerProfileForm.vue';
import CustomerProfileSummary from './CustomerProfileSummary.vue';
import './customer-profiles.css';

const props = defineProps<{ contact: ProfileContact }>();
const emit = defineEmits<{ saved: [] }>();
const auth = useAuthStore();
const canEditContact = ref(false);
const canEdit = computed(() => canEditContact.value && auth.canAccess('contact', 'edit'));
const selected = ref<CustomerProfile>();
const profiles = ref<CustomerProfile[]>([]);
const page = ref(1);
const total = ref(0);
const pageSize = 20;
const products = ref<CardProduct[] | null>(null);
const productsError = ref('');
const editing = ref(false);
const loading = ref(false);
const error = ref('');
let loadRequest: AbortController | undefined;

async function load(nextPage = page.value) {
  loadRequest?.abort();
  const request = new AbortController();
  loadRequest = request;
  loading.value = true;
  error.value = '';
  try {
    const response = await listCustomerProfiles({ contactId: props.contact.id, limit: pageSize, page: nextPage }, request.signal);
    if (!request.signal.aborted) {
      profiles.value = response.items;
      page.value = nextPage;
      total.value = response.total;
      canEditContact.value = response.canEditContact === true;
    }
  } catch (cause) {
    if (!request.signal.aborted) error.value = profileApiError(cause, 'Không tải được hồ sơ mở thẻ.').message;
  } finally {
    if (!request.signal.aborted) loading.value = false;
  }
}

function edit(profile?: CustomerProfile) {
  selected.value = profile;
  editing.value = true;
  void loadProducts();
}

async function loadProducts() {
  productsError.value = '';
  try {
    products.value = await listCardProducts();
  } catch (cause) {
    productsError.value = profileApiError(cause, 'Không tải được dòng thẻ.').message;
  }
}

function onSaved() {
  void load(selected.value ? page.value : 1);
  editing.value = false;
  emit('saved');
}

onMounted(() => load());
onBeforeUnmount(() => loadRequest?.abort());
</script>

<style scoped>
section > .profile-button { justify-self: start; }
</style>
