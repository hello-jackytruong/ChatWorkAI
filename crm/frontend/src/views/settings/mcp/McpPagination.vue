<template>
  <nav v-if="page > 1 || hasNext" class="mcp-pager" aria-label="Phân trang">
    <button type="button" :disabled="loading || page === 1" @click="$emit('previous')">Trang trước</button>
    <span aria-live="polite">Trang {{ page }}</span>
    <button type="button" :disabled="loading || !hasNext" @click="$emit('next')">Trang sau</button>
  </nav>
</template>

<script setup lang="ts">
defineProps<{ page: number; hasNext: boolean; loading: boolean }>();
defineEmits<{ previous: []; next: [] }>();
</script>
