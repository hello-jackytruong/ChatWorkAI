<template>
  <header class="mobile-thread-nav">
    <button type="button" ref="backButton" aria-label="Quay lại danh sách hội thoại" @click="$emit('back')">
      <v-icon size="18">mdi-arrow-left</v-icon>
      <span>Hội thoại</span>
    </button>
  </header>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';

defineEmits<{ back: [] }>();
const backButton = ref<HTMLButtonElement | null>(null);
onMounted(() => backButton.value?.focus());
</script>

<style scoped>
.mobile-thread-nav {
  display: flex;
  align-items: center;
  height: 36px;
  padding: 0 8px;
  background: var(--pilot-surface, #ffffff);
  border-bottom: 1px solid var(--pilot-border, #e7eaf0);
  flex-shrink: 0;
}
.mobile-thread-nav button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 0;
  background: transparent;
  padding: 4px 8px;
  border-radius: 6px;
  min-height: 32px;
  font-size: 13px;
  color: var(--pilot-accent, #1786be);
  font-weight: 600;
  font-family: inherit;
}
.mobile-thread-nav button:hover {
  background: var(--pilot-accent-softer, #f2f8fc);
}
</style>
