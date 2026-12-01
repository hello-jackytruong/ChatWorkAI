<script setup lang="ts">
defineProps<{ busy?: boolean; error?: string; notice?: string }>();
</script>
<template>
  <p v-if="error" class="cb-error" role="alert">{{ error }}</p>
  <p v-else-if="notice" class="cb-notice" role="status">{{ notice }}</p>
  <p v-else-if="busy" class="cb-muted" role="status">Đang xử lý…</p>
</template>
