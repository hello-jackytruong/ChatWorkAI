<template>
  <div class="profile-stack">
    <h2 class="profile-name">{{ profile.contact.fullName || 'Khách hàng' }}</h2>
    <dl class="profile-grid dossier-data">
      <div><dt>Số điện thoại</dt><dd>{{ displayPhone(profile.contact.phone) || '—' }}</dd></div>
      <div><dt>Dòng thẻ</dt><dd>{{ profile.cardProductName || '—' }}</dd></div>
      <div><dt>Trạng thái thẻ</dt><dd>{{ cardStatusLabels[profile.cardStatus ?? 'UNISSUED'] }}</dd></div>
      <div><dt>Ngày phát hành</dt><dd>{{ formatProfileDate(profile.issuedOn) }}</dd></div>
      <div><dt>Hạn chi tiêu</dt><dd>{{ formatProfileDate(profile.spendDueOn ?? null) }}</dd></div>
      <div><dt>Hạn hủy</dt><dd>{{ formatProfileDate(profile.cancelDueOn ?? null) }}</dd></div>
      <div v-if="profile.note"><dt>Ghi chú</dt><dd class="profile-note">{{ profile.note }}</dd></div>
    </dl>
    <div v-if="$slots.actions" class="profile-actions"><slot name="actions" /></div>
  </div>
</template>

<script setup lang="ts">
import { cardStatusLabels, formatProfileDate, type CustomerProfile } from '@/api/customer-profiles';
import { displayPhone } from '@/composables/use-phone-format';
import './customer-profiles.css';

defineProps<{ profile: CustomerProfile }>();
</script>

<style scoped>
.profile-name { font-size: 18px; margin: 0; }
.dossier-data { margin: 0; }
.dossier-data div { min-width: 0; overflow-wrap: anywhere; }
dt { color: var(--pilot-muted, var(--ink-3)); font-size: 13px; }
dd { margin: 2px 0 0; font-size: 14px; font-weight: 650; }
.profile-note { white-space: pre-wrap; }
</style>
