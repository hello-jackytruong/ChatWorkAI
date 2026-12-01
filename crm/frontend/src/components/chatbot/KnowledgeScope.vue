<script setup lang="ts">
defineProps<{ disabled?: boolean }>();
const assistantId = defineModel<string>('assistantId', { default: '' });
const accountId = defineModel<string>('accountId', { default: '' });
const threadId = defineModel<string>('threadId', { default: '' });
</script>
<template>
  <fieldset :disabled="disabled" class="cb-stack">
    <legend>Phạm vi truy cập</legend>
    <div class="cb-grid">
      <label>
        ID trợ lý
        <input v-model.trim="assistantId" placeholder="Toàn tổ chức" />
      </label>
      <label>
        ID tài khoản Zalo
        <input v-model.trim="accountId" placeholder="Mọi tài khoản trong phạm vi" />
      </label>
      <label>
        ID hội thoại CRM
        <input v-model.trim="threadId" placeholder="Mọi hội thoại trong phạm vi" />
      </label>
    </div>
  </fieldset>
</template>
