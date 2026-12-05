<template>
  <form class="profile-stack" @submit.prevent="submit">
    <div class="profile-grid" :class="{ 'profile-prefilled': contact?.fullName && contact.phone }">
      <label class="profile-field">
        Họ và tên
        <input ref="nameInput" v-model.trim="draft.fullName" name="fullName" autocomplete="name" maxlength="240"
          :readonly="Boolean(!profile && contact?.fullName)" required />
      </label>
      <label class="profile-field">
        Số điện thoại
        <input v-model.trim="draft.phone" name="phone" type="tel" autocomplete="tel" maxlength="40"
          :readonly="Boolean(!profile && contact)" required />
      </label>
    </div>
    <label class="profile-field">
      Dòng thẻ
      <select ref="productInput" v-model="draft.cardProductId" name="cardProductId" :disabled="!!productsError">
        <option value="">Chưa chọn dòng thẻ</option>
        <option v-if="savedProductMissing && profile" :value="profile.cardProductId">
          {{ profile.cardProductName || 'Dòng thẻ đã áp dụng' }} (đã áp dụng)
        </option>
        <option v-for="product in products" :key="product.id" :value="product.id">{{ product.name }}</option>
      </select>
    </label>
    <div v-if="productsError" class="profile-error" role="alert">
      {{ productsError }} <button type="button" class="profile-button" @click="$emit('retry-products')">Thử lại dòng thẻ</button>
    </div>
    <p v-else-if="products && !products.length && !profile" class="profile-muted">
      Chưa có dòng thẻ đang sử dụng. Có thể chọn dòng thẻ sau khi lưu.
    </p>
    <div class="profile-grid">
      <label class="profile-field">
        Ngày phát hành
        <input v-model="draft.issuedOn" name="issuedOn" type="date" min="0001-01-01" max="9999-06-30" />
      </label>
      <label class="profile-field">
        Trạng thái thẻ
        <select v-model="draft.cardStatus" name="cardStatus">
          <option value="">{{ draft.issuedOn ? cardStatusLabels.ISSUED : cardStatusLabels.UNISSUED }}</option>
          <option value="SPENT">{{ cardStatusLabels.SPENT }}</option>
          <option value="CANCELLED">{{ cardStatusLabels.CANCELLED }}</option>
        </select>
      </label>
      <p class="profile-muted">Hạn chi tiêu · {{ formatProfileDate(deadlines.spend) || '—' }}</p>
      <p class="profile-muted">Hạn hủy · {{ formatProfileDate(deadlines.cancel) || '—' }}</p>
    </div>
    <label class="profile-field">
      Ghi chú
      <textarea v-model.trim="draft.note" name="note" maxlength="4000" rows="3" />
    </label>
    <div v-if="error" class="profile-error" role="alert">
      {{ error.message }}
    </div>
    <div class="profile-actions">
      <button type="submit" class="profile-button profile-button-primary" :disabled="saving">
        {{ saving ? 'Đang lưu…' : 'Lưu hồ sơ' }}
      </button>
      <button type="button" class="profile-button" :disabled="saving" @click="$emit('cancel')">Hủy</button>
    </div>
  </form>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
import {
  cardStatusLabels, createCustomerProfile, formatProfileDate, profileApiError,
  updateCustomerProfile, type CardFields, type CardProduct, type CustomerProfile, type ProfileContact,
} from '@/api/customer-profiles';
import './customer-profiles.css';

const props = defineProps<{
  contact?: ProfileContact;
  profile?: CustomerProfile;
  products: CardProduct[] | null;
  productsError?: string;
  chosenProduct?: CardProduct | null;
}>();

const emit = defineEmits<{ saved: [profile: CustomerProfile]; cancel: []; 'retry-products': [] }>();

const existing = props.profile;
const contact = existing?.contact ?? props.contact;
const draft = reactive({
  fullName: contact?.fullName ?? '',
  phone: contact?.phone ?? '',
  cardProductId: existing?.cardProductId ?? '',
  issuedOn: existing?.issuedOn ?? '',
  cardStatus: existing?.cardStatus === 'SPENT' || existing?.cardStatus === 'CANCELLED' ? existing.cardStatus : '' as const,
  note: existing?.note ?? '',
});

const nameInput = ref<HTMLInputElement>();
const productInput = ref<HTMLSelectElement>();
const saving = ref(false);
const error = ref<ReturnType<typeof profileApiError> | null>(null);
const savedProductMissing = computed(() => existing?.cardProductId &&
  !props.products?.some(product => product.id === existing.cardProductId));
const deadlines = computed(() => {
  if (!draft.issuedOn) return { spend: null, cancel: null };
  const issued = new Date(draft.issuedOn + 'T00:00:00Z');
  const spend = new Date(issued);
  spend.setUTCDate(spend.getUTCDate() + 28);
  const cancel = new Date(issued);
  // Day zero of the following month gives the last day of the target month.
  cancel.setUTCMonth(cancel.getUTCMonth() + 7, 0);
  cancel.setUTCDate(Math.min(issued.getUTCDate(), cancel.getUTCDate()));
  return { spend: spend.toISOString().slice(0, 10), cancel: cancel.toISOString().slice(0, 10) };
});

watch(() => props.chosenProduct, async (product) => {
  if (product) {
    draft.cardProductId = product.id;
    await nextTick();
    productInput.value?.focus();
  }
});

watch(() => props.products, (products) => {
  if (products && draft.cardProductId !== existing?.cardProductId &&
    !products.some(product => product.id === draft.cardProductId)) draft.cardProductId = '';
});

onMounted(() => {
  if (!existing && !contact?.fullName) nameInput.value?.focus();
  else if (existing) nameInput.value?.form?.querySelector<HTMLElement>('input:not([readonly])')?.focus();
  else productInput.value?.focus({ preventScroll: true });
});

async function submit() {
  if (saving.value || !nameInput.value?.form?.reportValidity()) return;
  error.value = null;
  const fields: CardFields = {
    cardProductId: draft.cardProductId || null,
    issuedOn: draft.issuedOn || null,
    cardStatus: draft.cardStatus || null,
    note: draft.note || null,
  };

  saving.value = true;
  try {
    if (!existing) {
      const optional = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));
      emit('saved', await createCustomerProfile({
        ...optional, fullName: draft.fullName, phone: draft.phone,
        ...(contact && { contactId: contact.id }),
      }));
      return;
    }

    const original = { ...existing, cardStatus: existing.cardStatus === 'ISSUED' ? null : existing.cardStatus };
    const changes = Object.fromEntries((Object.keys(fields) as (keyof CardFields)[])
      .filter(key => fields[key] !== (original[key] ?? null)).map(key => [key, fields[key]]));
    const contactChanges = {
      ...(draft.fullName !== existing.contact.fullName && { fullName: draft.fullName }),
      ...(draft.phone !== existing.contact.phone && { phone: draft.phone }),
    };
    const payload = { ...changes, ...(Object.keys(contactChanges).length > 0 && { contact: contactChanges }) };
    emit('saved', Object.keys(payload).length ? await updateCustomerProfile(existing.id, payload) : existing);
  } catch (cause) {
    error.value = profileApiError(cause, 'Không lưu được hồ sơ. Vui lòng thử lại.');
  } finally {
    saving.value = false;
  }
}
</script>

<style scoped>
.profile-muted { margin: 0; }
@media (max-width: 600px) {
  .profile-prefilled { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
