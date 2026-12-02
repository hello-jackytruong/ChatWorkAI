<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { api } from '@/api/index';
import { chatbot, dateLabel, pathId, stateNames, useOperation } from '@/api/chatbot';
import OperationStatus from './OperationStatus.vue';
const props = defineProps<{ accountId?: string; conversationId?: string; compact?: boolean }>();
interface Proposal {
  id: string;
  kind: 'staff' | 'friend';
  status: string;
  question: string;
  answer?: string;
  accountId: string;
  conversationId?: string;
  peerId?: string;
  expiresAt: string;
  runId?: string;
  canApprove: boolean;
}
const rootEl = ref<HTMLDetailsElement | null>(null);
const proposals = ref<Proposal[]>([]),
  opened = ref(false),
  { busy, error, notice, run } = useOperation();
async function load() {
  proposals.value = (
    await api.get(chatbot + '/assistance', {
      params: { accountId: props.accountId, conversationId: props.conversationId },
    })
  ).data.items;
}
function toggle(event: Event) {
  opened.value = (event.target as HTMLDetailsElement).open;
  if (opened.value) void run(load);
}
function closePopover() {
  if (rootEl.value?.open) rootEl.value.open = false;
  opened.value = false;
}
function onDocClick(e: MouseEvent) {
  if (!props.compact || !opened.value || !rootEl.value) return;
  if (!rootEl.value.contains(e.target as Node)) closePopover();
}
onMounted(() => document.addEventListener('click', onDocClick));
onBeforeUnmount(() => document.removeEventListener('click', onDocClick));
function approve(p: Proposal) {
  void run(async () => {
    await api.post(chatbot + '/assistance/' + pathId(p.id) + '/approve', { accountId: p.accountId });
    await load();
    notice.value = 'Đã duyệt thao tác.';
  });
}
</script>
<template>
  <details
    ref="rootEl"
    class="cb-queue"
    :class="{ 'cb-queue--compact': compact }"
    @toggle="toggle"
  >
    <summary class="cb-queue-summary">
      <span>{{ compact ? 'Hỗ trợ & kết bạn' : 'Yêu cầu hỗ trợ và kết bạn' }}</span>
      <span v-if="proposals.length" class="cb-queue-count">{{ proposals.length }}</span>
    </summary>
    <div v-if="opened" class="cb-queue-panel cb-stack">
      <div v-if="compact" class="cb-queue-panel-head">
        <strong>Yêu cầu hỗ trợ &amp; kết bạn</strong>
        <button type="button" class="cb-queue-close" aria-label="Đóng" @click="closePopover">✕</button>
      </div>
      <OperationStatus :busy :error :notice />
      <p v-if="!busy && !error && !proposals.length" class="cb-muted">Chưa có yêu cầu.</p>
      <article v-for="p in proposals" :key="p.id" class="cb-queue-item">
        <div class="cb-queue-item-head">
          <strong>{{ p.kind === 'friend' ? 'Lời mời kết bạn' : 'Câu hỏi cần người phụ trách' }}</strong>
          <span class="cb-badge">{{ stateNames[p.status] || p.status }}</span>
        </div>
        <p v-if="p.peerId" class="cb-muted">Người nhận · {{ p.peerId }}</p>
        <p class="cb-body">{{ p.question }}</p>
        <p v-if="p.answer" class="cb-body">Trả lời · {{ p.answer }}</p>
        <p class="cb-muted">Hết hạn · {{ dateLabel(p.expiresAt) }}</p>
        <div class="cb-actions">
          <button v-if="p.canApprove" type="button" class="primary" :disabled="busy" @click="approve(p)">
            {{ p.kind === 'friend' ? 'Duyệt nhận lời mời' : 'Duyệt gửi câu hỏi' }}
          </button>
          <RouterLink
            v-if="p.runId"
            class="cb-btn"
            :to="{ path: '/assistants/history', query: { runId: p.runId } }"
          >
            Xem lượt nguồn
          </RouterLink>
        </div>
      </article>
    </div>
  </details>
</template>
<style scoped>
.cb-queue {
  position: relative;
}
.cb-queue-summary {
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  font-weight: 600;
  color: var(--ink-2, #475066);
  user-select: none;
}
.cb-queue-summary::-webkit-details-marker {
  display: none;
}
.cb-queue:not(.cb-queue--compact) .cb-queue-summary::before {
  content: '▸';
  font-size: 11px;
  color: var(--ink-3, #6b7488);
  transition: transform 0.14s ease;
}
.cb-queue:not(.cb-queue--compact)[open] .cb-queue-summary::before {
  transform: rotate(90deg);
}
.cb-queue--compact .cb-queue-summary {
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #ffffff);
  font-size: 12px;
  white-space: nowrap;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.cb-queue--compact .cb-queue-summary:hover,
.cb-queue--compact[open] .cb-queue-summary {
  background: var(--surface-3, #f1f4f9);
  border-color: color-mix(in srgb, var(--brand, #1786be) 36%, var(--line, #e7eaf0));
  color: var(--ink, #141a24);
}
.cb-queue-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 17px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--brand-soft, #e4f1f8);
  color: var(--brand-700, #0b5880);
  font-size: 11px;
  font-weight: 700;
}
.cb-queue-panel {
  margin-top: 8px;
}
.cb-queue--compact .cb-queue-panel {
  position: absolute;
  bottom: calc(100% + 6px);
  right: 0;
  z-index: 40;
  width: min(360px, calc(100vw - 24px));
  max-height: 280px;
  overflow: auto;
  margin-top: 0;
  padding: 12px;
  border-radius: 12px;
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #ffffff);
  box-shadow: 0 10px 28px rgba(15, 23, 42, 0.14);
}
.cb-queue-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line-2, #eef1f6);
  font-size: 12.5px;
  color: var(--ink, #141a24);
}
.cb-queue-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  min-height: 24px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--ink-3, #6b7488);
  cursor: pointer;
}
.cb-queue-close:hover {
  background: var(--surface-3, #f1f4f9);
  color: var(--ink, #141a24);
}
.cb-queue-item {
  padding: 10px;
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 10px;
  background: var(--surface-2, #f7f9fc);
  display: grid;
  gap: 6px;
}
.cb-queue-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
@media (max-width: 767px) {
  .cb-queue--compact .cb-queue-panel {
    right: auto;
    left: 0;
  }
}
:global([data-theme="dark"]) .cb-queue--compact .cb-queue-panel {
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}
:global([data-theme="dark"]) .cb-queue-count {
  color: var(--brand-700, #7dd3fc);
}
</style>
