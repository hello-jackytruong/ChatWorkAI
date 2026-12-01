<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { api } from '@/api/index';
import { chatbot, dateLabel, errorText, modes, pathId, stateNames, type Mode } from '@/api/chatbot';
import { stageChatbotText } from '@/composables/chatbot-draft-transfer';
import AssistanceQueue from './AssistanceQueue.vue';
import '@/assets/chatbot.css';
interface Control {
  mode: Mode;
  override: Mode | null;
  epoch: number;
  botId: string | null;
  holdUntil?: string | null;
  enabled?: boolean;
  deliveryStatus?: string | null;
  deliveryId?: string | null;
  receipts?: { id: string; remote: string; sentAt: string }[];
}
interface Draft {
  id: string;
  runId: string;
  revision: number;
  epoch: number;
  text: string;
  status: string;
}
const props = defineProps<{ conversationId: string }>();
const control = ref<Control | null>(null),
  drafts = ref<Draft[]>([]),
  edits = ref<Record<string, string>>({}),
  busy = ref(false),
  error = ref(''),
  notice = ref('');
let version = 0,
  read = 0,
  lastHold = 0,
  timer: ReturnType<typeof setInterval> | undefined;
let pendingHold: Promise<boolean> | null = null,
  loading: Promise<void> | null = null;
const resolution = ref<'confirmed' | 'not_sent'>('confirmed'),
  proofMessage = ref(''),
  proofNote = ref('');
async function reconcile() {
  const id = control.value?.deliveryId;
  if (!id || !proofNote.value.trim() || busy.value) return;
  const v = version;
  busy.value = true;
  error.value = notice.value = '';
  try {
    await api.post(chatbot + '/deliveries/' + pathId(id) + '/reconcile', {
      outcome: resolution.value,
      note: proofNote.value.trim(),
      ...(resolution.value === 'confirmed' && { messageId: proofMessage.value.trim() }),
    });
    if (v === version) {
      notice.value = 'Đã lưu kết quả đối soát.';
      proofNote.value = proofMessage.value = '';
      await refresh();
    }
  } catch (e) {
    if (v === version) error.value = errorText(e);
  } finally {
    if (v === version) busy.value = false;
  }
}
const thread = (id = props.conversationId) => chatbot + '/threads/' + pathId(id);
async function refresh() {
  const v = version,
    seq = ++read,
    id = props.conversationId;
  try {
    const { data } = await api.get<Control>(thread(id) + '/control');
    if (v !== version || seq !== read) return;
    control.value = data;
    if (!data.botId) {
      drafts.value = [];
      return;
    }
    const result = await api.get<{ drafts: Draft[] }>(thread(id) + '/drafts');
    if (v !== version || seq !== read) return;
    const next = result.data.drafts || [];
    const updated: Record<string, string> = {};
    for (const d of next)
      updated[d.id] = drafts.value.find((old) => old.id === d.id && old.revision === d.revision)
        ? (edits.value[d.id] ?? d.text)
        : d.text;
    edits.value = updated;
    drafts.value = next;
  } catch (e) {
    if (v !== version || seq !== read) return;
    const status = (e as { response?: { status?: number } }).response?.status;
    if (status === 403 || status === 404) {
      control.value = null;
      drafts.value = [];
      edits.value = {};
    }
    if (status !== 404) error.value = errorText(e);
  }
}
watch(
  () => props.conversationId,
  () => {
    version++;
    proofNote.value = proofMessage.value = '';
    lastHold = 0;
    pendingHold = null;
    control.value = null;
    drafts.value = [];
    edits.value = {};
    notice.value = error.value = '';
    busy.value = false;
    loading = refresh();
  },
  { immediate: true },
);
onMounted(() => {
  timer = setInterval(() => {
    if (!document.hidden && !busy.value && control.value?.botId) void refresh();
  }, 8000);
});
onBeforeUnmount(() => {
  version++;
  clearInterval(timer);
});
async function compose() {
  const v = version;
  await loading;
  if (v !== version) return false;
  if (!control.value?.botId || control.value.enabled === false) return true;
  if (pendingHold) return pendingHold;
  if (Date.now() - lastHold < 5000) return true;
  pendingHold = (async () => {
    try {
      const { data } = await api.post<Control>(thread() + '/compose-intent', {});
      if (v !== version) return false;
      ++read;
      lastHold = Date.now();
      control.value = data;
      void refresh();
      return true;
    } catch (e) {
      if (v === version) error.value = errorText(e);
      return false;
    } finally {
      if (v === version) pendingHold = null;
    }
  })();
  return pendingHold;
}
defineExpose({ compose });
async function change(mode: Mode | null) {
  if (!control.value || busy.value) return;
  const v = version;
  busy.value = true;
  error.value = notice.value = '';
  ++read;
  try {
    const { data } = await api.patch<Control>(thread() + '/control', {
      mode,
      expectedEpoch: control.value.epoch,
    });
    if (v !== version) return;
    control.value = data;
    await refresh();
  } catch (e) {
    if (v === version) {
      error.value = errorText(e);
      await refresh();
    }
  } finally {
    if (v === version) busy.value = false;
  }
}
async function resolve(d: Draft, op: 'approve' | 'dismiss') {
  if (busy.value) return;
  const v = version;
  busy.value = true;
  error.value = notice.value = '';
  ++read;
  try {
    await api.post(chatbot + '/drafts/' + pathId(d.id) + '/' + op, {
      ...(op === 'approve' && { text: edits.value[d.id] }),
      expectedRevision: d.revision,
      expectedEpoch: d.epoch,
    });
    if (v !== version) return;
    notice.value = op === 'approve' ? 'Đã duyệt và đưa vào hàng chờ gửi.' : 'Đã bỏ bản nháp.';
    await refresh();
  } catch (e) {
    if (v === version) {
      error.value = errorText(e);
      await refresh();
    }
  } finally {
    if (v === version) busy.value = false;
  }
}
</script>
<template>
  <aside
    v-if="control?.botId || control?.deliveryStatus || error"
    class="cb-inline thread-bot"
    aria-label="Điều khiển bot trong hội thoại"
  >
    <template v-if="control">
      <div v-if="control.botId" class="cb-row">
        <strong>{{ modes[control.mode] }}</strong>
        <small v-if="control.enabled === false">Bot đang tắt</small>
        <button
          v-if="control.override !== 'human'"
          data-test="takeover"
          :disabled="busy"
          @click="change('human')"
        >
          Tiếp quản
        </button>
        <button
          v-if="control.override"
          :disabled="busy"
          @click="change(null)"
          title="Trở về chế độ mặc định của tài khoản"
        >
          Giao lại
        </button>
        <details>
          <summary>Chế độ</summary>
          <div class="cb-row">
            <button v-for="(label, key) in modes" :key="key" :disabled="busy" @click="change(key)">
              {{ label }}
            </button>
          </div>
        </details>
        <RouterLink class="cb-btn" :to="{ path: '/assistants/history', query: { threadId: conversationId } }">
          Xem lượt AI
        </RouterLink>
      </div>
      <AssistanceQueue :key="conversationId" :conversation-id="conversationId" />
      <small v-if="control.holdUntil && new Date(control.holdUntil) > new Date()">
        Nhân viên giữ lượt đến {{ dateLabel(control.holdUntil) }}.
      </small>
      <small v-if="control.deliveryStatus">
        Giao nhận · {{ stateNames[control.deliveryStatus] || control.deliveryStatus }}
      </small>
      <form
        v-if="control.deliveryStatus === 'unknown' && control.deliveryId"
        class="cb-fields"
        @submit.prevent="reconcile"
      >
        <strong>Đối soát lượt gửi chưa rõ</strong>
        <label>
          Kết quả kiểm tra
          <select v-model="resolution">
            <option value="confirmed">Đã tìm thấy tin đã gửi</option>
            <option value="not_sent">Đã kiểm tra và xác nhận chưa gửi</option>
          </select>
        </label>
        <label v-if="resolution === 'confirmed'">
          Tin gửi khớp trong CRM
          <select required v-model="proofMessage">
            <option value="">
              {{ control.receipts?.length ? 'Chọn tin đã kiểm tra trên Zalo' : 'Chưa tìm thấy tin khớp' }}
            </option>
            <option v-for="receipt in control.receipts" :key="receipt.id" :value="receipt.id">
              {{ dateLabel(receipt.sentAt) }} · {{ receipt.remote }}
            </option>
          </select>
        </label>
        <label>
          Bằng chứng đối soát
          <input v-model.trim="proofNote" required />
        </label>
        <div><button :disabled="busy">Lưu kết quả đối soát</button></div>
      </form>
      <details v-for="d in drafts.filter((d) => d.status === 'draft')" :key="d.id" open>
        <summary>Nháp chờ duyệt · v{{ d.revision }}</summary>
        <textarea
          data-test="draft-text"
          aria-label="Nội dung nháp cần duyệt"
          v-model="edits[d.id]"
          rows="2"
          :disabled="busy"
        />
        <div class="cb-row">
          <button
            data-test="approve"
            class="primary"
            :disabled="busy || !edits[d.id]?.trim()"
            @click="resolve(d, 'approve')"
          >
            Duyệt gửi
          </button>
          <button :disabled="busy" @click="resolve(d, 'dismiss')">Bỏ nháp</button>
          <RouterLink class="cb-btn" :to="{ path: '/assistants/history', query: { runId: d.runId } }">
            Xem nguồn
          </RouterLink>
          <RouterLink
            class="cb-btn"
            @click="stageChatbotText('lesson', d.id, edits[d.id] || d.text)"
            :to="{
              path: '/assistants/lessons',
              query: { threadId: conversationId, runId: d.runId, draftId: d.id },
            }"
          >
            Soạn bài học
          </RouterLink>
        </div>
      </details>
    </template>
    <p class="cb-error" v-if="error" role="alert">{{ error }}</p>
    <p class="cb-notice" v-if="notice" role="status">{{ notice }}</p>
  </aside>
</template>
<style scoped>
.thread-bot {
  padding: 7px 14px;
  border-top: 1px solid var(--line, #dce2ea);
  background: var(--surface, #fff);
  font-size: 12px;
  max-height: 34vh;
  overflow: auto;
  flex-shrink: 0;
}
.thread-bot details > summary {
  cursor: pointer;
}
.thread-bot textarea {
  margin: 5px 0;
}
.thread-bot small {
  color: var(--ink-3, #637184);
}
</style>
