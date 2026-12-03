<template>
  <section class="profile-stack" aria-label="Cấu hình dòng thẻ">
    <div class="profile-actions">
      <button type="button" class="profile-button" :disabled="saving" @click="$emit('close')">
        {{ chooseProduct ? 'Quay lại hồ sơ' : 'Quay lại danh sách' }}
      </button>
      <button v-if="canCreate && !draft && !loading && !error" type="button" class="profile-button profile-button-primary"
        @click="open()">
        Thêm dòng thẻ
      </button>
    </div>
    <form v-if="draft" class="profile-stack" @submit.prevent="save">
      <div class="profile-grid">
        <label class="profile-field">
          Tên dòng thẻ
          <input ref="nameInput" v-model.trim="draft.name" name="productName" maxlength="160" required />
        </label>
        <label class="profile-field">
          Số ngày kích hoạt
          <input v-model.number="draft.activationDays" name="activationDays" type="number" min="0" max="3650" step="1" required />
        </label>
        <label class="profile-field">
          Số tháng miễn phí thường niên
          <input v-model.number="draft.annualFeeWaiverMonths" name="annualFeeWaiverMonths" type="number" min="0" max="1200" step="1" required />
        </label>
      </div>
      <label class="product-active"><input v-model="draft.active" type="checkbox" /> Đang sử dụng</label>
      <p v-if="saveError" class="profile-error" role="alert">{{ saveError }}</p>
      <div class="profile-actions">
        <button type="submit" class="profile-button profile-button-primary" :disabled="saving">
          {{ saving ? 'Đang lưu…' : 'Lưu dòng thẻ' }}
        </button>
        <button type="button" class="profile-button" :disabled="saving" @click="draft = null">Hủy</button>
      </div>
    </form>
    <p v-if="loading" role="status">Đang tải dòng thẻ…</p>
    <div v-else-if="error" class="profile-error" role="alert">
      {{ error }} <button type="button" class="profile-button" @click="load">Thử lại</button>
    </div>
    <p v-else-if="!products.length" class="profile-muted">Chưa có cấu hình dòng thẻ.</p>
    <ul v-else class="product-list">
      <li v-for="product in products" :key="product.id" class="product-row">
        <div>
          <strong>{{ product.name }}</strong>
          <p class="profile-muted">
            Kích hoạt {{ product.activationDays }} ngày · Miễn thường niên {{ product.annualFeeWaiverMonths }} tháng ·
            {{ product.active ? 'Đang sử dụng' : 'Ngừng sử dụng' }}
          </p>
        </div>
        <div class="profile-actions">
          <button v-if="canEdit" type="button" class="profile-button"
            :aria-label="'Sửa ' + product.name" :disabled="saving" @click="open(product)">Sửa</button>
          <button v-if="chooseProduct && product.active" type="button" class="profile-button"
            :aria-label="'Chọn ' + product.name" :disabled="saving" @click="$emit('choose', product)">Chọn {{ product.name }}</button>
        </div>
      </li>
    </ul>
  </section>
</template>

<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue';
import { listCardProducts, profileApiError, saveCardProduct, type CardProduct } from '@/api/customer-profiles';
import './customer-profiles.css';

const props = defineProps<{ canCreate: boolean; canEdit: boolean; chooseProduct: boolean }>();
const emit = defineEmits<{ close: []; changed: []; choose: [product: CardProduct] }>();

const products = ref<CardProduct[]>([]);
const draft = ref<Omit<CardProduct, 'id'> | null>(null);
const editedId = ref<string>();
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const saveError = ref('');
const nameInput = ref<HTMLInputElement>();

async function load() {
  loading.value = true;
  error.value = '';
  try {
    products.value = await listCardProducts('includeInactive');
  } catch (cause) {
    error.value = profileApiError(cause, 'Không tải được cấu hình dòng thẻ.').message;
  } finally {
    loading.value = false;
  }
}

async function open(product?: CardProduct) {
  saveError.value = '';
  editedId.value = product?.id;
  draft.value = {
    name: product?.name ?? '',
    activationDays: product?.activationDays ?? 30,
    annualFeeWaiverMonths: product?.annualFeeWaiverMonths ?? 0,
    active: product?.active ?? true,
  };
  await nextTick();
  nameInput.value?.focus();
}

async function save() {
  if (!draft.value || saving.value || !(editedId.value ? props.canEdit : props.canCreate)) return;
  if (!nameInput.value?.form?.reportValidity()) return;
  saving.value = true;
  saveError.value = '';
  try {
    const saved = await saveCardProduct(draft.value, editedId.value);
    products.value = [...products.value.filter(product => product.id !== saved.id), saved]
      .sort((a, b) => a.name.localeCompare(b.name, 'vi'));
    emit('changed');
    draft.value = null;
    if (props.chooseProduct && saved.active) emit('choose', saved);
  } catch (cause) {
    saveError.value = profileApiError(cause, 'Không lưu được dòng thẻ. Vui lòng thử lại.').message;
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<style scoped>
.product-active { display: inline-flex; gap: 8px; align-items: center; min-height: 36px; }
.product-list { margin: 0; padding: 0; list-style: none; }
.product-row { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; justify-content: space-between; padding: 12px 0; border-top: 1px solid var(--pilot-border, var(--line)); }
.product-row div { min-width: 0; overflow-wrap: anywhere; }
</style>
