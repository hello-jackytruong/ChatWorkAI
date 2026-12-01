<template>
  <header class="pilot-heading" :class="{ 'is-bar': bar }">
    <div class="pilot-heading-title">
      <div class="pilot-heading-main">
        <h1>{{ title }}</h1>
        <slot name="meta" />
      </div>
      <p v-if="subtitle" class="pilot-heading-sub">{{ subtitle }}</p>
    </div>
    <div v-if="$slots.actions" class="pilot-heading-actions"><slot name="actions" /></div>
  </header>
</template>
<script setup lang="ts">
defineProps<{ title: string; subtitle?: string; bar?: boolean }>();
</script>
<style scoped>
.pilot-heading, .pilot-heading-main, .pilot-heading-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
}
.pilot-heading { justify-content: space-between; gap: 10px 16px; }
.pilot-heading.is-bar {
  padding: 10px 18px;
  background: var(--pilot-surface, var(--surface, #ffffff));
  border-bottom: 1px solid var(--pilot-border, var(--line, #e7eaf0));
  flex-shrink: 0;
}
.pilot-heading-title { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.pilot-heading h1 {
  font: inherit;
  font-size: clamp(1.08rem, 1.45vw, 1.38rem);
  font-weight: 750;
  letter-spacing: -.03em;
  line-height: 1.25;
  color: var(--pilot-ink, var(--ink, #141a24));
  margin: 0;
}
.pilot-heading-sub {
  margin: 0;
  font-size: 12px;
  color: var(--pilot-muted, var(--ink-3, #6b7488));
}
@media (max-width: 767px) {
  .pilot-heading.is-bar { padding: 10px 12px; }
  .pilot-heading-actions { width: 100%; }
}
</style>
