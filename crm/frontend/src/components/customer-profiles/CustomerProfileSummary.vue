<template>
  <div class="profile-stack">
    <h2 class="profile-name">{{ profile.contact.fullName || 'Khách hàng' }}</h2>
    <dl class="profile-grid dossier-data">
      <div><dt>Số điện thoại</dt><dd>{{ displayPhone(profile.contact.phone) || '—' }}</dd></div>
      <div><dt>Email</dt><dd>{{ profile.contact.email || '—' }}</dd></div>
      <div><dt>Công ty</dt><dd>{{ profile.company || '—' }}</dd></div>
      <div><dt>6 số cuối CCCD</dt><dd>{{ profile.cccdLast6 || '—' }}</dd></div>
      <div><dt>Dòng thẻ</dt><dd>{{ profile.cardProductName || '—' }}</dd></div>
      <div><dt>Hạn mức</dt><dd>{{ profile.creditLimit == null ? '—' : money.format(profile.creditLimit) }}</dd></div>
      <div><dt>Trạng thái hồ sơ</dt><dd>{{ profileStatusLabels[profile.status] }}</dd></div>
      <div><dt>Trạng thái kích hoạt</dt><dd>{{ activationStatusLabels[profile.activationStatus] }}</dd></div>
      <div><dt>Ghi nhận chi tiêu</dt><dd>{{ spendingStatusLabels[profile.spendingStatus ?? 'UNKNOWN'] }}</dd></div>
      <div><dt>Ngày lên hồ sơ</dt><dd>{{ formatProfileDate(profile.submittedOn) }}</dd></div>
      <div><dt>Ngày duyệt</dt><dd>{{ formatProfileDate(profile.approvedOn) }}</dd></div>
      <div><dt>Ngày ra thẻ</dt><dd>{{ formatProfileDate(profile.issuedOn) }}</dd></div>
      <div><dt>Ngày kích hoạt thực tế</dt><dd>{{ formatProfileDate(profile.activatedOn) }}</dd></div>
      <div><dt>Thời gian kích hoạt</dt><dd>{{ profile.activationDays }} ngày</dd></div>
      <div><dt>Hạn kích hoạt</dt><dd>{{ formatProfileDate(profile.activationDueOn) }}</dd></div>
      <div v-if="profile.daysUntilActivationDue != null && profile.activationStatus === 'PENDING'">
        <dt>Ngày còn lại</dt><dd>{{ profile.daysUntilActivationDue }} ngày</dd>
      </div>
      <div v-if="profile.daysUntilActivationDue != null && profile.activationStatus === 'OVERDUE'">
        <dt>Số ngày quá hạn</dt><dd>{{ -profile.daysUntilActivationDue }} ngày</dd>
      </div>
      <div><dt>Miễn phí thường niên</dt><dd>{{ waiver }}</dd></div>
      <div><dt>Hết miễn thường niên</dt><dd>{{ formatProfileDate(profile.annualFeeWaiverEndsOn) }}</dd></div>
    </dl>
    <div v-if="$slots.actions" class="profile-actions"><slot name="actions" /></div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { activationStatusLabels, formatProfileDate, profileStatusLabels, spendingStatusLabels, type CustomerProfile } from '@/api/customer-profiles';
import { displayPhone } from '@/composables/use-phone-format';
import './customer-profiles.css';

const props = defineProps<{ profile: CustomerProfile }>();
const money = new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' });
const waiver = computed(() => {
  const months = props.profile.annualFeeWaiverMonths;
  return months == null ? '—' : months === 0 ? 'Không miễn' : `${months} tháng`;
});
</script>

<style scoped>
.profile-name { font-size: 18px; margin: 0; }
.dossier-data { margin: 0; }
.dossier-data div { min-width: 0; overflow-wrap: anywhere; }
dt { color: var(--pilot-muted, var(--ink-3)); font-size: 13px; }
dd { margin: 2px 0 0; font-size: 14px; font-weight: 650; }
</style>
