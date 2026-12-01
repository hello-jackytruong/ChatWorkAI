<template>
  <!-- M53 2026-05-30: AI suggestion card — hiện dưới bubble AI nếu có entities.
       Sale tick từng field rồi bấm Áp dụng. Default UN-checked tránh AI hallucinate. -->
  <div class="ai-suggest-card">
    <div class="ai-suggest-header">
      <div class="ai-suggest-title">💡 Em đề xuất cập nhật thông tin KH</div>
      <span v-if="confidencePercent !== null" class="confidence-badge">
        Độ tin cậy {{ confidencePercent }}%
      </span>
    </div>

    <table class="suggest-table">
      <tr
        v-for="row in rows"
        :key="row.field"
        :class="{ 'row-will-overwrite': row.isExisting && checked[row.field] }"
      >
        <td>
          <input
            type="checkbox"
            v-model="checked[row.field]"
            :disabled="applying"
            :title="row.isExisting ? 'KH đã có giá trị này — tick để GHI ĐÈ bằng giá trị AI mới' : 'Tick để áp dụng lên Contact'"
          />
        </td>
        <td class="field-label">{{ row.label }}</td>
        <td class="field-value">
          <span class="value-inline">
            <span v-if="row.isExisting" class="existing-pill">✓ Đã có</span>
            <span v-if="row.isExisting && checked[row.field]" class="overwrite-pill" title="Sẽ ghi đè giá trị cũ">⚠ Sẽ ghi đè</span>
            <span class="value-text">{{ row.displayValue }}</span>
          </span>
        </td>
      </tr>
      <tr v-if="!rows.length">
        <td colspan="3" class="empty-row">Không có thông tin để gợi ý</td>
      </tr>
    </table>

    <div class="suggest-actions">
      <button class="btn-skip" :disabled="applying" @click="onSkip">✗ Bỏ qua</button>
      <button
        class="btn-apply"
        :disabled="!hasChecked || applying"
        @click="onApply"
      >
        <span v-if="applying">⏳ Đang áp dụng...</span>
        <span v-else>✓ Áp dụng ({{ checkedCount }} chọn)</span>
      </button>
    </div>

    <div v-if="errorMessage" class="error-row">{{ errorMessage }}</div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, reactive } from 'vue';
import { api } from '@/api/index';

interface PropertyNeed {
  type?: string;
  budgetMin?: number;
  budgetMax?: number;
  purpose?: string;
  decisionTimeline?: string;
  area?: string;
}

interface Entities {
  fullName?: string;
  gender?: 'M' | 'F' | null;
  birthYear?: number;
  occupation?: string;
  incomeRange?: string | null;
  province?: string;
  district?: string;
  ward?: string;
  propertyNeed?: PropertyNeed;
  leadSource?: string;
  tags?: string[];
  confidenceScore?: number;
  missingFields?: string[];
}

const props = defineProps<{
  entities: Entities | Record<string, unknown>;
  contactId: string;
  messageId: string;
  existingContact?: Record<string, unknown> | null;
}>();

const emit = defineEmits<{
  applied: [acceptedFields: Array<{ field: string; value: unknown }>];
}>();

const entities = computed(() => props.entities as Entities);

const confidencePercent = computed(() => {
  const s = entities.value.confidenceScore;
  return typeof s === 'number' ? Math.round(s * 100) : null;
});

const PROPERTY_TYPE_LABEL: Record<string, string> = {
  '1PN': 'Căn 1PN',
  '2PN': 'Căn 2PN',
  '3PN': 'Căn 3PN',
  biet_thu: 'Biệt thự',
  nha_pho: 'Nhà phố',
  shophouse: 'Shophouse',
};
const PROPERTY_PURPOSE_LABEL: Record<string, string> = {
  o_lien: 'Ở liền',
  dau_tu: 'Đầu tư',
  vua_o_vua_thue: 'Vừa ở vừa cho thuê',
};
const TIMELINE_LABEL: Record<string, string> = {
  '1_thang': '1 tháng',
  '3_thang': '3 tháng',
  '6_thang': '6 tháng',
  chua_ro: 'Chưa rõ',
};
const LEAD_SOURCE_LABEL: Record<string, string> = {
  facebook: 'Facebook',
  zalo: 'Zalo',
  gioi_thieu: 'Giới thiệu',
  hotline: 'Hotline',
  website: 'Website',
  khac: 'Khác',
};
const INCOME_LABEL: Record<string, string> = {
  '0-10': '0-10 triệu',
  '10-20': '10-20 triệu',
  '20-50': '20-50 triệu',
  '50+': '50 triệu+',
};

interface SuggestionRow {
  field: string;
  label: string;
  value: unknown;
  displayValue: string;
  isExisting: boolean;
}

const rows = computed<SuggestionRow[]>(() => {
  const e = entities.value;
  const existing = props.existingContact ?? {};
  const result: SuggestionRow[] = [];

  const add = (field: string, label: string, value: unknown, display?: string) => {
    if (value === undefined || value === null || value === '') return;
    const isExisting = Boolean((existing as Record<string, unknown>)[field]);
    result.push({
      field,
      label,
      value,
      displayValue: display ?? String(value),
      isExisting,
    });
  };

  if (e.fullName) add('fullName', 'Họ tên', e.fullName);
  if (e.gender === 'M') add('gender', 'Giới tính', 'male', 'Nam (Anh)');
  if (e.gender === 'F') add('gender', 'Giới tính', 'female', 'Nữ (Chị)');
  if (e.birthYear) {
    const age = new Date().getFullYear() - e.birthYear;
    add('birthYear', 'Năm sinh', e.birthYear, `${e.birthYear} (${age} tuổi)`);
  }
  if (e.occupation) add('occupation', 'Nghề nghiệp', e.occupation);
  if (e.incomeRange) add('incomeRange', 'Thu nhập', e.incomeRange, INCOME_LABEL[e.incomeRange] ?? e.incomeRange);
  if (e.province) add('province', 'Tỉnh/TP', e.province);
  if (e.district) add('district', 'Quận/Huyện', e.district);
  if (e.ward) add('ward', 'Phường/Xã', e.ward);
  if (e.leadSource) add('source', 'Nguồn lead', e.leadSource, LEAD_SOURCE_LABEL[e.leadSource] ?? e.leadSource);

  // M55.3 2026-05-30: tags AI → row checkable, BE merge với tags hiện có (dedup)
  if (e.tags && Array.isArray(e.tags) && e.tags.length > 0) {
    add('tags', 'Tags', e.tags, e.tags.join(', '));
  }

  // M55.3 2026-05-30: propertyNeed → row checkable, BE lưu vào Contact.metadata.propertyNeed
  // + tóm tắt vào Contact.notes. KHÔNG còn info-only nữa.
  if (e.propertyNeed) {
    const pn = e.propertyNeed;
    const parts: string[] = [];
    if (pn.type) parts.push(PROPERTY_TYPE_LABEL[pn.type] ?? pn.type);
    if (pn.budgetMin || pn.budgetMax) {
      const b = pn.budgetMax ? `${pn.budgetMin}-${pn.budgetMax} tỷ` : `${pn.budgetMin} tỷ`;
      parts.push(b);
    }
    if (pn.purpose) parts.push(PROPERTY_PURPOSE_LABEL[pn.purpose] ?? pn.purpose);
    if (pn.area) parts.push(`tại ${pn.area}`);
    if (pn.decisionTimeline) parts.push(`(${TIMELINE_LABEL[pn.decisionTimeline] ?? pn.decisionTimeline})`);
    if (parts.length > 0) {
      result.push({
        field: 'propertyNeed',
        label: 'Nhu cầu BĐS',
        value: pn, // gửi nguyên object cho BE serialize vào metadata
        displayValue: parts.join(' '),
        isExisting: false, // checkable, default UN-checked như field khác
      });
    }
  }

  return result;
});

const checked = reactive<Record<string, boolean>>({});

const checkedCount = computed(() => Object.values(checked).filter(Boolean).length);
const hasChecked = computed(() => checkedCount.value > 0);

const applying = ref(false);
const errorMessage = ref<string | null>(null);
const collapsed = ref(false);

async function onApply() {
  if (!hasChecked.value || applying.value) return;
  applying.value = true;
  errorMessage.value = null;
  try {
    const acceptedFields = rows.value
      .filter((r) => checked[r.field] && !r.field.startsWith('_'))
      .map((r) => ({ field: r.field, value: r.value }));

    await api.patch(`/contacts/${props.contactId}/apply-ai-suggestion`, {
      messageId: props.messageId,
      acceptedFields,
    });
    emit('applied', acceptedFields);
    collapsed.value = true;
    // Reset checked
    for (const k of Object.keys(checked)) checked[k] = false;
  } catch (e: any) {
    errorMessage.value = e?.response?.data?.error || e?.message || 'Lỗi áp dụng';
  } finally {
    applying.value = false;
  }
}

function onSkip() {
  // Just collapse for now — TODO: log rejected to BE for AI tuning
  collapsed.value = true;
  for (const k of Object.keys(checked)) checked[k] = false;
}
</script>

<style scoped>
.ai-suggest-card {
  margin-top: 8px;
  background: var(--surface, #ffffff);
  border: 1px solid var(--line, #dddddd);
  border-radius: var(--ui-r-card, 12px);
  padding: 12px 14px;
  font-size: 13px;
  line-height: 1.4;
  color: var(--ink-2, #333840);
  box-shadow: none;
}

.ai-suggest-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line-2, #eeeeee);
}
.ai-suggest-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--ink, #181d26);
  letter-spacing: 0;
}

.confidence-badge {
  font-size: 10.5px;
  padding: 2px 9px;
  border-radius: 9999px;
  background: var(--success-soft, #e3ede4);
  color: var(--success, #0a2e0e);
  font-weight: 600;
  border: 1px solid rgba(18, 183, 106, 0.35);
}

/* ── Table ── */
.suggest-table {
  width: 100%;
  border-collapse: collapse;
}
.suggest-table tr {
  border-bottom: 1px solid var(--line-2, #f0f1f3);
  transition: background 0.12s ease;
}
.suggest-table tr:last-child { border-bottom: none; }
.suggest-table tr:hover { background: var(--surface-3, #f8fafc); }

.suggest-table td {
  padding: 7px 8px;
  vertical-align: middle;
  font-size: 13px;
  line-height: 1.4;
}
.suggest-table td:first-child {
  width: 44px;
  padding-right: 0;
  text-align: center;
}

.suggest-table input[type="checkbox"] {
  width: 20px;
  height: 20px;
  accent-color: var(--brand, #1385bd);
  cursor: pointer;
  margin: 0;
  border-radius: 4px;
  vertical-align: middle;
  display: inline-block;
}
.suggest-table input[type="checkbox"]:disabled { cursor: not-allowed; opacity: 0.5; }

.field-label {
  width: 140px;
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-3, #41454d);
  letter-spacing: 0.16px;
  line-height: 1.4;
  vertical-align: middle;
}
.field-value {
  font-size: 13px;
  font-weight: 400;
  color: var(--ink, #181d26);
  line-height: 1.4;
  vertical-align: middle;
}
.value-inline {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  vertical-align: middle;
}
.value-inline .existing-pill,
.value-inline .overwrite-pill {
  margin-right: 0;
}
.value-text {
  line-height: 1.4;
}

/* ── Pills ── */
.existing-pill {
  display: inline-block;
  font-size: 10px;
  padding: 2px 8px;
  border-radius: 9999px;
  background: var(--surface-3, #f0f1f3);
  color: var(--ink-2, #41454d);
  margin-right: 8px;
  font-weight: 500;
}
.overwrite-pill {
  display: inline-block;
  font-size: 10px;
  padding: 2px 8px;
  border-radius: 9999px;
  background: var(--warning-soft, #fdf3df);
  color: #7a5818;
  margin-right: 8px;
  font-weight: 500;
  border: 1px solid rgba(245, 165, 36, 0.4);
}
.suggest-table tr.row-will-overwrite {
  background: var(--warning-soft, #fdf8e0);
}

.empty-row {
  color: var(--ink-4, #9297a0);
  text-align: center;
  font-style: normal;
  padding: 18px !important;
  font-size: 13px;
}

/* ── Actions ── */
.suggest-actions {
  display: flex;
  gap: 8px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line-2, #eeeeee);
  justify-content: flex-end;
}

.btn-apply {
  height: var(--ui-h-sm, 30px);
  padding: 0 14px;
  border-radius: var(--ui-r-ctrl, 8px);
  border: none;
  background: var(--brand, #1385bd);
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.12s ease;
}
.btn-apply:hover:not(:disabled) { background: var(--brand-600, #0f6fa0); }
.btn-apply:disabled {
  background: var(--surface-3, #e0e2e6);
  color: var(--ink-4, #9297a0);
  cursor: not-allowed;
}

.btn-skip {
  height: var(--ui-h-sm, 30px);
  padding: 0 14px;
  border-radius: var(--ui-r-ctrl, 8px);
  background: var(--surface, #ffffff);
  color: var(--ink, #181d26);
  font-size: 12px;
  font-weight: 500;
  border: 1px solid var(--line, #dddddd);
  cursor: pointer;
  transition: background 0.12s ease;
}
.btn-skip:hover:not(:disabled) { background: var(--surface-3, #f8fafc); }

.error-row {
  margin-top: 10px;
  padding: 8px 12px;
  background: var(--error-soft, #fde8e8);
  color: var(--error, #991b1b);
  border-radius: var(--ui-r-ctrl, 8px);
  font-size: 13px;
}
:global([data-theme="dark"]) .confidence-badge { color: #86efac; }
:global([data-theme="dark"]) .overwrite-pill { color: #fcd34d; }
:global([data-theme="dark"]) .error-row { color: #fca5a5; }
</style>
