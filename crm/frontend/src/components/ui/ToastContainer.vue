<template>
  <Teleport to="body">
    <div class="toast-container">
      <TransitionGroup name="toast">
        <div
          v-for="t in items"
          :key="t.id"
          class="toast"
          :class="t.type"
        >
          <span class="toast-icon">
            <v-icon size="17">
              {{ t.type === 'success' ? 'mdi-check-circle-outline' : t.type === 'error' ? 'mdi-alert-circle-outline' : t.type === 'warning' ? 'mdi-alert-outline' : 'mdi-information-outline' }}
            </v-icon>
          </span>
          <span class="toast-msg" @click="!t.action && dismiss(t.id)">{{ t.message }}</span>
          <button
            v-if="t.action"
            class="toast-action"
            @click="onAction(t)"
          >{{ t.action.label }}</button>
          <button
            class="toast-close"
            title="Đóng"
            aria-label="Đóng thông báo"
            @click="dismiss(t.id)"
          >
            <v-icon size="15">mdi-close</v-icon>
          </button>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { useToast, type ToastItem } from '@/composables/use-toast';

const { items, dismiss } = useToast();

async function onAction(t: ToastItem) {
  if (!t.action) return;
  try {
    await t.action.handler();
  } catch (err) {
    console.error('[toast-action] handler error', err);
  }
}
</script>

<style scoped>
.toast-container {
  position: fixed;
  top: 18px; right: 18px;
  display: flex; flex-direction: column; gap: 8px;
  z-index: 9999;
  pointer-events: none;
  max-width: calc(100vw - 24px);
}
.toast {
  background: var(--surface, #ffffff);
  color: var(--ink, #141a24);
  padding: 11px 13px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 500;
  box-shadow: var(--sh-lg, 0 8px 24px rgba(0, 0, 0, 0.14));
  pointer-events: auto;
  min-width: 260px;
  max-width: 400px;
  border: 1px solid var(--line, #e7eaf0);
  border-left: 4px solid var(--ink-4, #97a0b3);
  word-wrap: break-word;
  display: flex;
  align-items: center;
  gap: 10px;
}
.toast.success { border-left-color: var(--success, #12b76a); }
.toast.success .toast-icon { color: var(--success, #12b76a); }
.toast.warning { border-left-color: var(--warning, #f5a524); }
.toast.warning .toast-icon { color: var(--warning, #f5a524); }
.toast.error   { border-left-color: var(--error, #f04438); }
.toast.error .toast-icon { color: var(--error, #f04438); }
.toast.info .toast-icon { color: var(--brand, #1786be); }

.toast-icon { flex-shrink: 0; display: inline-flex; align-items: center; }
.toast-msg { flex: 1; cursor: pointer; line-height: 1.4; }
.toast-action {
  background: var(--brand-soft, #e4f1f8);
  color: var(--brand-700, #0b5880);
  border: none;
  padding: 4px 10px;
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
  flex-shrink: 0;
}
.toast-action:hover { background: var(--brand, #1786be); color: #fff; }
.toast-close {
  background: transparent;
  border: 0;
  color: var(--ink-3, #6b7488);
  cursor: pointer;
  padding: 2px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
}
.toast-close:hover { background: var(--surface-3, #f1f4f9); color: var(--ink, #141a24); }
@media (max-width: 600px) {
  .toast-container { top: auto; bottom: 72px; right: 12px; left: 12px; }
  .toast { max-width: 100%; }
}
</style>
