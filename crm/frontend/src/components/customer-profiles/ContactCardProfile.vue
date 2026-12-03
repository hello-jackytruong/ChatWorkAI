<template>
  <section class="profile-stack" aria-label="Hồ sơ mở thẻ của khách hàng">
    <p v-if="loading" role="status">Đang tải hồ sơ mở thẻ…</p>
    <div v-else-if="error" class="profile-error" role="alert">
      {{ error }}
      <button type="button" class="profile-button" @click="load">Thử lại</button>
    </div>
    <CustomerProfileForm v-else-if="editing" :contact="contact" :profile="profile || undefined"
      :products="products" :products-error="productsError"
      @cancel="editing = false" @saved="onSaved" @retry-products="loadProducts" />
    <CustomerProfileSummary v-else-if="profile" :profile="profile">
      <template #actions>
        <button v-if="canEdit" type="button" class="profile-button" @click="edit">Sửa hồ sơ</button>
      </template>
    </CustomerProfileSummary>
    <template v-else>
      <p>Khách hàng này chưa có hồ sơ mở thẻ.</p>
      <button v-if="canEdit && contact.phone" type="button" class="profile-button profile-button-primary"
        @click="edit">Tạo hồ sơ</button>
      <p v-else-if="canEdit" class="profile-muted">Thêm số điện thoại chính trong thông tin khách hàng để tạo hồ sơ.</p>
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
const profile = ref<CustomerProfile | null>(null);
const products = ref<CardProduct[] | null>(null);
const productsError = ref('');
const editing = ref(false);
const loading = ref(false);
const error = ref('');
let loadRequest: AbortController | undefined;

async function load() {
  loadRequest?.abort();
  const request = new AbortController();
  loadRequest = request;
  loading.value = true;
  error.value = '';
  try {
    const response = await listCustomerProfiles({ contactId: props.contact.id, limit: 1 }, request.signal);
    if (!request.signal.aborted) {
      profile.value = response.items[0] ?? null;
      canEditContact.value = response.canEditContact === true;
    }
  } catch (cause) {
    if (!request.signal.aborted) error.value = profileApiError(cause, 'Không tải được hồ sơ mở thẻ.').message;
  } finally {
    if (!request.signal.aborted) loading.value = false;
  }
}

function edit() {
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

function onSaved(saved: CustomerProfile) {
  profile.value = saved;
  editing.value = false;
  emit('saved');
}

onMounted(load);
onBeforeUnmount(() => loadRequest?.abort());
</script>

<style scoped>
section > .profile-button { justify-self: start; }
</style>
