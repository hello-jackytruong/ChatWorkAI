<template>
  <form class="profile-stack" novalidate @submit.prevent="submit" @invalid.capture="revealInvalidField">
    <div class="profile-grid" :class="{ 'profile-prefilled': contact?.fullName && contact.phone }">
      <label class="profile-field">
        Họ và tên
        <input ref="nameInput" v-model.trim="draft.fullName" name="fullName" autocomplete="name" maxlength="240"
          :readonly="Boolean(profile || contact?.fullName)" required />
      </label>
      <label class="profile-field">
        Số điện thoại
        <input v-model.trim="draft.phone" name="phone" type="tel" autocomplete="tel" maxlength="40"
          :readonly="Boolean(profile || contact)" required />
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
    <p v-if="draft.cardProductId || profile" class="profile-muted">
      Kích hoạt trong {{ policy.activationDays }} ngày.
      {{ policy.annualFeeWaiverMonths == null ? '' :
        policy.annualFeeWaiverMonths === 0 ? 'Không miễn thường niên.' :
        `Miễn phí thường niên ${policy.annualFeeWaiverMonths} tháng.` }}
    </p>
    <details :open="Boolean(profile)">
      <summary>Thông tin bổ sung</summary>
      <div class="profile-stack supplemental-fields">
        <div class="profile-grid">
          <label class="profile-field">
            Email
            <input v-model.trim="draft.email" name="email" type="email" autocomplete="email" maxlength="254"
              :readonly="Boolean(profile || contact)" />
          </label>
          <label class="profile-field">
            Công ty
            <input v-model.trim="draft.company" name="company" maxlength="240" />
          </label>
          <label class="profile-field">
            6 số cuối CCCD
            <input v-model="draft.cccdLast6" name="cccdLast6" inputmode="numeric" pattern="[0-9]{6}" autocomplete="off"
              title="Nhập đúng 6 chữ số cuối CCCD" />
          </label>
          <label class="profile-field">
            Hạn mức (VND)
            <input v-model.number="draft.creditLimit" name="creditLimit" type="number" min="0" max="9007199254740991" step="1" />
          </label>
          <label class="profile-field">
            Trạng thái hồ sơ
            <select v-model="draft.status" name="status">
              <option v-for="(label, value) in profileStatusLabels" :key="value" :value="value">{{ label }}</option>
            </select>
          </label>
          <label class="profile-field">
            Ghi nhận chi tiêu
            <select v-model="draft.spendingStatus" name="spendingStatus">
              <option v-for="(label, value) in spendingStatusLabels" :key="value" :value="value">{{ label }}</option>
            </select>
          </label>
          <label v-for="(label, key) in dateLabels" :key="key" class="profile-field">
            {{ label }}
            <input v-model="draft[key]" :name="key" type="date" :required="key === 'approvedOn' && draft.status === 'APPROVED'" />
          </label>
        </div>
        <p v-if="profile" class="profile-muted">
          Hạn kích hoạt đã lưu {{ formatProfileDate(profile.activationDueOn) }} ·
          Hết miễn thường niên đã lưu {{ formatProfileDate(profile.annualFeeWaiverEndsOn) }}
        </p>
      </div>
    </details>
    <div v-if="error" class="profile-error" role="alert">
      {{ error.message }}
      <RouterLink v-if="error.existingProfileId" class="profile-link"
        :to="{ path: customerProfilesPath, query: { profile: error.existingProfileId } }">
        Mở hồ sơ đã có
      </RouterLink>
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
  createCustomerProfile, customerProfilesPath, formatProfileDate, profileApiError, profileStatusLabels,
  spendingStatusLabels, updateCustomerProfile,
  type CardProduct, type CustomerProfile, type ProfileContact, type ProfileFields, type ProfileStatus,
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

const dateLabels = {
  submittedOn: 'Ngày lên hồ sơ',
  approvedOn: 'Ngày duyệt',
  issuedOn: 'Ngày ra thẻ',
  activatedOn: 'Ngày kích hoạt',
} as const;

const existing = props.profile;
const contact = existing?.contact ?? props.contact;
const draft = reactive({
  fullName: contact?.fullName ?? '',
  phone: contact?.phone ?? '',
  email: contact?.email ?? '',
  company: existing?.company ?? '',
  cccdLast6: existing?.cccdLast6 ?? '',
  cardProductId: existing?.cardProductId ?? '',
  creditLimit: existing?.creditLimit ?? '' as number | '',
  status: existing?.status ?? 'SUBMITTED' as ProfileStatus,
  spendingStatus: existing?.spendingStatus ?? 'UNKNOWN',
  submittedOn: existing?.submittedOn ?? '',
  approvedOn: existing?.approvedOn ?? '',
  issuedOn: existing?.issuedOn ?? '',
  activatedOn: existing?.activatedOn ?? '',
});

const nameInput = ref<HTMLInputElement>();
const productInput = ref<HTMLSelectElement>();
const saving = ref(false);
const error = ref<ReturnType<typeof profileApiError> | null>(null);
const savedProductMissing = computed(() => existing?.cardProductId &&
  !props.products?.some(product => product.id === existing.cardProductId));
const policy = computed(() => {
  if (existing && draft.cardProductId === (existing.cardProductId ?? '')) return existing;
  return props.products?.find(product => product.id === draft.cardProductId) ?? {
    activationDays: 30,
    annualFeeWaiverMonths: null,
  };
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

function revealInvalidField(event: Event) {
  const target = event.target;
  const details = target instanceof HTMLElement ? target.closest('details') : null;
  if (details) details.open = true;
}

async function submit() {
  if (saving.value) return;
  error.value = null;
  if (draft.cccdLast6 && !/^[0-9]{6}$/.test(draft.cccdLast6)) {
    error.value = { message: 'Nhập đúng 6 chữ số cuối CCCD.', existingProfileId: undefined };
    return;
  }
  if (!nameInput.value?.form?.reportValidity()) return;

  const fields: ProfileFields = {
    company: draft.company || null,
    cccdLast6: draft.cccdLast6 || null,
    cardProductId: draft.cardProductId || null,
    creditLimit: draft.creditLimit === '' ? null : draft.creditLimit,
    status: draft.status,
    submittedOn: draft.submittedOn || null,
    approvedOn: draft.approvedOn || null,
    issuedOn: draft.issuedOn || null,
    activatedOn: draft.activatedOn || null,
  };
  if (draft.spendingStatus !== (existing?.spendingStatus ?? 'UNKNOWN')) {
    fields.spendingStatus = draft.spendingStatus;
  }

  if (!existing && (!draft.fullName || !draft.phone)) {
    error.value = { message: 'Vui lòng nhập họ tên và số điện thoại.', existingProfileId: undefined };
    return;
  }

  saving.value = true;
  try {
    if (existing) {
      const changes = Object.fromEntries(
        (Object.keys(fields) as Array<keyof ProfileFields>).filter(key => fields[key] !== existing[key]).map(key => [key, fields[key]]),
      );
      emit('saved', Object.keys(changes).length ? await updateCustomerProfile(existing.id, changes) : existing);
    } else {
      const optional = Object.fromEntries(Object.entries(fields).filter(([key, value]) =>
        value !== null && !(key === 'status' && value === 'SUBMITTED'),
      ));
      emit('saved', await createCustomerProfile({
        ...optional,
        fullName: draft.fullName, phone: draft.phone,
        ...(!contact && draft.email && { email: draft.email }),
        ...(contact && { contactId: contact.id }),
      }));
    }
  } catch (cause) {
    error.value = profileApiError(cause, 'Không lưu được hồ sơ. Vui lòng thử lại.');
  } finally {
    saving.value = false;
  }
}
</script>

<style scoped>
summary { cursor: pointer; font-weight: 650; padding: 8px 0; }
.profile-muted { margin: 0; }
.supplemental-fields { margin-top: 6px; }
@media (max-width: 600px) {
  .profile-prefilled { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  summary { min-height: 44px; padding-block: 12px; }
}
</style>
