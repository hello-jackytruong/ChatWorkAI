<script setup lang="ts">
import { ref } from 'vue';
import { api } from '@/api/index';
import { chatbot, dateLabel, pathId, stateNames, useOperation } from '@/api/chatbot';
import OperationStatus from './OperationStatus.vue';
const props = defineProps<{ accountId?: string; conversationId?: string }>();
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
function approve(p: Proposal) {
  void run(async () => {
    await api.post(chatbot + '/assistance/' + pathId(p.id) + '/approve', { accountId: p.accountId });
    await load();
    notice.value = 'Đã duyệt thao tác.';
  });
}
</script>
<template>
  <details @toggle="toggle">
    <summary>Yêu cầu hỗ trợ và kết bạn</summary>
    <div v-if="opened" class="cb-stack">
      <OperationStatus :busy :error :notice />
      <p v-if="!busy && !error && !proposals.length" class="cb-muted">Chưa có yêu cầu.</p>
      <article v-for="p in proposals" :key="p.id">
        <strong>{{ p.kind === 'friend' ? 'Lời mời kết bạn' : 'Câu hỏi cần người phụ trách' }}</strong>
        ·
        {{ stateNames[p.status] || p.status }}
        <p v-if="p.peerId" class="cb-muted">Người nhận · {{ p.peerId }}</p>
        <p class="cb-body">{{ p.question }}</p>
        <p v-if="p.answer" class="cb-body">Trả lời · {{ p.answer }}</p>
        <p class="cb-muted">Hết hạn · {{ dateLabel(p.expiresAt) }}</p>
        <div class="cb-actions">
          <button v-if="p.canApprove" :disabled="busy" @click="approve(p)">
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
