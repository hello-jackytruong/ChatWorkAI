<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { api } from '@/api/index';
import { chatbot, dateLabel, errorText, modes, pathId, stateNames, type DraftReplyApproval, type Mode, type ReplyBehavior, type ReplyPlan, type ReplyTarget } from '@/api/chatbot';
import { stageChatbotText } from '@/composables/chatbot-draft-transfer';
import DraftPlanEditor from './DraftPlanEditor.vue';
import AssistanceQueue from './AssistanceQueue.vue';
import '@/assets/chatbot.css';
interface RecoveryItem {
  deliveryId: string;
  attemptId: string;
  index: number;
  name: string;
}
interface Control {
  mode: Mode;
  override: Mode | null;
  epoch: number;
  botId: string | null;
  holdUntil?: string | null;
  enabled?: boolean;
  deliveryStatus?: string | null;
  deliveryId?: string | null;
  pendingAction?: {
    actionType: 'text' | 'reaction' | 'image_album' | 'file';
    reactionKind?: 'heart' | 'like';
    targetText?: string | null;
    attemptId?: string;
    updatedAt?: string;
    expectedMedia?: number;
    mediaNames?: string[];
    mediaReceipt?: { items: { remoteId: string; index?: number }[] };
  } | null;
  receipts?: { id: string; remote: string; sentAt: string; albumKey?: string; albumIndex?: number | null }[];
  recoveryItems?: RecoveryItem[];
}
interface Draft {
  id: string;
  runId: string;
  originalPlan?: ReplyPlan | null;
  replyPlan?: ReplyPlan | null;
  targets?: ReplyTarget[];
  replyBehavior?: ReplyBehavior | null;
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
const resolution = ref<'confirmed' | 'not_sent' | 'partial'>('confirmed'),
  proofMessage = ref(''),
  mediaMessages = ref<string[]>([]),
  missingIndexes = ref<number[]>([]),
  missingEvidence = ref<Record<number, string>>({}),
  proofNote = ref(''),
  modeOpen = ref(false),
  modeMenuRef = ref<HTMLElement | null>(null);
const mediaAction = computed(() => {
  const action = control.value?.pendingAction;
  return action?.actionType === 'file' || action?.actionType === 'image_album' ? action : null;
});
const knownMedia = computed(() => mediaAction.value?.mediaReceipt?.items ?? []);
const unconfirmedEchoes = computed(() =>
  (control.value?.receipts ?? []).filter(receipt => !knownMedia.value.some(item => item.remoteId === receipt.remote)));

watch(
  [() => control.value?.deliveryId, () => control.value?.pendingAction?.attemptId],
  () => {
    proofMessage.value = proofNote.value = '';
    mediaMessages.value = [];
    missingIndexes.value = [];
    missingEvidence.value = {};
    resolution.value = 'confirmed';
  },
);
const modeHints: Record<Mode, string> = {
  human: 'Bot tạm dừng, nhân viên trực tiếp trả lời',
  draft: 'Bot soạn nháp để nhân viên duyệt trước khi gửi',
  auto: 'Bot tự động đọc và phản hồi khách hàng',
};

function selectMode(mode: Mode) {
  modeOpen.value = false;
  void change(mode);
}
function closeModeMenuOnOutside(e: MouseEvent) {
  if (modeOpen.value && modeMenuRef.value && !modeMenuRef.value.contains(e.target as Node)) {
    modeOpen.value = false;
  }
}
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
      ...(mediaAction.value ? {
        attemptId: mediaAction.value.attemptId,
        messageIds: resolution.value === 'not_sent' ? [] : mediaMessages.value,
        ...(resolution.value === 'partial' && missingIndexes.value.length ? {
          missingIndexes: missingIndexes.value,
          missingEvidence: missingIndexes.value.map(index => ({ index, note: missingEvidence.value[index]?.trim() ?? '' })),
        } : {}),
      } : resolution.value === 'confirmed' && control.value?.pendingAction?.actionType !== 'reaction'
        ? { messageId: proofMessage.value.trim() } : {}),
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
async function recover(item: RecoveryItem) {
  if (busy.value) return;
  const v = version;
  busy.value = true;
  error.value = notice.value = '';
  try {
    await api.post(chatbot + '/deliveries/' + pathId(item.deliveryId) + '/media-recovery', {
      attemptId: item.attemptId, index: item.index,
    });
    if (v === version) {
      notice.value = 'Đã xếp hàng gửi bù tư liệu.';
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
  document.addEventListener('click', closeModeMenuOnOutside);
  timer = setInterval(() => {
    if (!document.hidden && !busy.value && control.value?.botId) void refresh();
  }, 8000);
});
onBeforeUnmount(() => {
  version++;
  clearInterval(timer);
  document.removeEventListener('click', closeModeMenuOnOutside);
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
async function resolve(d: Draft, op: 'approve' | 'dismiss', plan?: DraftReplyApproval) {
  if (busy.value) return;
  const v = version;
  busy.value = true;
  error.value = notice.value = '';
  ++read;
  try {
    await api.post(chatbot + '/drafts/' + pathId(d.id) + '/' + op, {
      ...(op === 'approve' && (plan ? { replyPlan: plan.version === 2
        ? { ...plan, media: plan.media?.map(({ id, assetId }) => ({ id, assetId })) ?? [] }
        : plan } : { text: edits.value[d.id] })),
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
    class="thread-bot"
    aria-label="Điều khiển bot trong hội thoại"
  >
    <template v-if="control">
      <!-- Top compact dock bar -->
      <div class="tb-bar">
        <div v-if="control.botId" class="tb-left">
          <div ref="modeMenuRef" class="tb-mode-wrap">
            <button
              type="button"
              class="tb-mode-trigger"
              :class="`is-${control.mode}`"
              :disabled="busy"
              :aria-expanded="modeOpen"
              aria-haspopup="menu"
              title="Chuyển chế độ trực của trợ lý"
              @click="modeOpen = !modeOpen"
            >
              <span class="tb-dot" :class="`tb-dot--${control.mode}`" aria-hidden="true"></span>
              <span class="tb-mode-name">{{ modes[control.mode] }}</span>
              <span class="tb-chevron" aria-hidden="true">▾</span>
            </button>
            <div v-if="modeOpen" class="tb-mode-menu" role="menu" aria-label="Chọn chế độ bot">
              <div class="tb-menu-title">Chế độ phản hồi</div>
              <button
                v-for="(label, key) in modes"
                :key="key"
                type="button"
                role="menuitemradio"
                class="tb-mode-option"
                :class="{ 'is-selected': control.mode === key }"
                :aria-checked="control.mode === key"
                :disabled="busy"
                @click="selectMode(key)"
              >
                <span class="tb-option-main">
                  <span class="tb-dot" :class="`tb-dot--${key}`" aria-hidden="true"></span>
                  <span class="tb-option-label">{{ label }}</span>
                </span>
                <span class="tb-option-hint">{{ modeHints[key] }}</span>
              </button>
            </div>
          </div>

          <span v-if="control.enabled === false" class="tb-status-pill tb-status-pill--off">
            Bot đang tắt
          </span>
          <span
            v-else-if="control.holdUntil && new Date(control.holdUntil) > new Date()"
            class="tb-status-pill tb-status-pill--hold"
          >
            Giữ lượt · {{ dateLabel(control.holdUntil) }}
          </span>
          <span v-if="control.deliveryStatus" class="tb-status-pill">
            Giao nhận · {{ stateNames[control.deliveryStatus] || control.deliveryStatus }}
          </span>

          <div class="tb-quick-actions">
            <button
              v-if="control.override !== 'human'"
              type="button"
              class="tb-btn tb-btn--ghost"
              data-test="takeover"
              :disabled="busy"
              @click="change('human')"
            >
              Tiếp quản
            </button>
            <button
              v-if="control.override"
              type="button"
              class="tb-btn tb-btn--ghost"
              :disabled="busy"
              title="Trở về chế độ mặc định của tài khoản"
              @click="change(null)"
            >
              Giao lại
            </button>
          </div>
        </div>

        <div class="tb-right">
          <AssistanceQueue :key="conversationId" :conversation-id="conversationId" compact />
          <RouterLink
            v-if="control.botId"
            class="tb-btn tb-btn--link"
            :to="{ path: '/assistants/history', query: { threadId: conversationId } }"
          >
            Xem lượt AI
          </RouterLink>
        </div>
      </div>

      <!-- Scrollable secondary panel for reconciliation & pending drafts -->
      <div
        v-if="
          (control.deliveryStatus === 'unknown' && control.deliveryId) ||
          !!control.recoveryItems?.length ||
          drafts.some((d) => d.status === 'draft')
        "
        class="tb-scroll-area"
      >
        <form
          v-if="control.deliveryStatus === 'unknown' && control.deliveryId"
          class="tb-card tb-reconcile"
          @submit.prevent="reconcile"
        >
          <div class="tb-card-head">
            <strong>Đối soát lượt gửi chưa rõ</strong>
            <p v-if="control.pendingAction?.actionType === 'reaction'" class="cb-body">
              {{ control.pendingAction.reactionKind === 'heart' ? '❤️' : '👍' }} · {{ control.pendingAction.targetText ?? 'Tin đích không còn khả dụng' }}
            </p>
            <p v-if="mediaAction" class="cb-body">
              {{ mediaAction.actionType === 'file' ? 'Tệp' : 'Ảnh / album' }}
              · Zalo đã xác nhận {{ knownMedia.length }}/{{ mediaAction.expectedMedia }} mục
            </p>
            <p v-if="knownMedia.length" class="cb-muted">
              Mã Zalo đã xác nhận · {{ knownMedia.map(item => item.remoteId).join(', ') }}
            </p>
          </div>
          <div class="tb-reconcile-grid">
            <label class="tb-field">
              <span>Kết quả kiểm tra</span>
              <select v-model="resolution">
                <option value="confirmed">{{ control.pendingAction?.actionType === 'reaction' ? 'Đã thấy cảm xúc trên tin khách' : 'Đã tìm thấy tin đã gửi' }}</option>
                <option v-if="mediaAction && (mediaAction.expectedMedia ?? 0) > 1" value="partial">Đã gửi một phần</option>
                <option value="not_sent" :disabled="knownMedia.length > 0">Đã kiểm tra và xác nhận chưa gửi</option>
              </select>
            </label>
            <label v-if="!mediaAction && resolution === 'confirmed' && control.pendingAction?.actionType !== 'reaction'" class="tb-field">
              <span>Tin gửi khớp trong CRM</span>
              <select required v-model="proofMessage">
                <option value="">
                  {{ control.receipts?.length ? 'Chọn tin đã kiểm tra trên Zalo' : 'Chưa tìm thấy tin khớp' }}
                </option>
                <option v-for="receipt in control.receipts" :key="receipt.id" :value="receipt.id">
                  {{ dateLabel(receipt.sentAt) }} · {{ receipt.remote }}
                </option>
              </select>
            </label>
            <fieldset v-if="mediaAction && resolution !== 'not_sent' && unconfirmedEchoes.length" class="tb-media-evidence">
              <legend>Chọn thêm tin đã xác minh trên Zalo</legend>
              <label v-for="receipt in unconfirmedEchoes" :key="receipt.id">
                <input v-model="mediaMessages" type="checkbox" :value="receipt.id" />
                {{ dateLabel(receipt.sentAt) }} · {{ receipt.remote }}
                <span v-if="receipt.albumKey"> · Album {{ receipt.albumKey }}</span>
              </label>
            </fieldset>
            <fieldset v-if="mediaAction && resolution === 'partial' && mediaAction.mediaNames?.length" class="tb-media-evidence">
              <legend>Mục chắc chắn còn thiếu</legend>
              <template v-for="(name, index) in mediaAction.mediaNames" :key="index">
                <label>
                  <input v-model="missingIndexes" type="checkbox" :value="index" :disabled="knownMedia.some(item => item.index === index)" />
                  {{ name }}
                </label>
                <label v-if="missingIndexes.includes(index)" class="tb-field">
                  <span>Bằng chứng thiếu {{ name }}</span>
                  <input v-model.trim="missingEvidence[index]" required maxlength="1000" />
                </label>
              </template>
              <p class="cb-muted">Chỉ chọn nếu đã xác minh được từng mục.</p>
            </fieldset>
            <label class="tb-field">
              <span>Bằng chứng đối soát</span>
              <input v-model.trim="proofNote" required placeholder="Ghi chú xác minh..." />
            </label>
          </div>
          <div class="tb-card-actions">
            <button type="submit" class="tb-btn tb-btn--primary" :disabled="busy">
              Lưu kết quả đối soát
            </button>
          </div>
        </form>

        <section v-if="control.recoveryItems?.length" class="tb-card" aria-label="Tư liệu đã xác minh chưa gửi">
          <div class="tb-card-head"><strong>Tư liệu đã xác minh chưa gửi</strong></div>
          <div class="tb-card-actions">
            <button v-for="item in control.recoveryItems" :key="`${item.deliveryId}-${item.index}`"
              type="button" class="tb-btn" :disabled="busy" @click="recover(item)">
              Gửi bù {{ item.name }}
            </button>
          </div>
        </section>

        <details
          v-for="d in drafts.filter((d) => d.status === 'draft')"
          :key="d.id"
          class="tb-card tb-draft"
          open
        >
          <summary class="tb-draft-summary">
            <span class="tb-draft-badge">Nháp AI chờ duyệt</span>
            <span class="tb-draft-rev">v{{ d.revision }}</span>
          </summary>
          <DraftPlanEditor v-if="d.replyPlan" :key="d.id + '/' + d.revision + '/' + d.epoch"
            :saved="d.replyPlan" :original="d.originalPlan" :targets="d.targets ?? []" :behavior="d.replyBehavior" :busy
            :media-base="chatbot + '/drafts/' + pathId(d.id) + '/media'"
            @approve="resolve(d, 'approve', $event)" />
          <textarea v-else-if="d.text != null"
            data-test="draft-text"
            aria-label="Nội dung nháp cần duyệt"
            v-model="edits[d.id]"
            rows="2"
            :disabled="busy"
          />
          <div class="tb-card-actions">
            <button
              type="button"
              v-if="!d.replyPlan && d.text != null"
              data-test="approve"
              class="tb-btn tb-btn--primary primary"
              :disabled="busy || !edits[d.id]?.trim()"
              @click="resolve(d, 'approve')"
            >
              Duyệt gửi
            </button>
            <button type="button" class="tb-btn tb-btn--ghost" :disabled="busy" @click="resolve(d, 'dismiss')">
              Bỏ nháp
            </button>
            <RouterLink
              class="tb-btn tb-btn--ghost"
              :to="{ path: '/assistants/history', query: { runId: d.runId } }"
            >
              Xem nguồn
            </RouterLink>
            <RouterLink
              class="tb-btn tb-btn--ghost"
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
      </div>
    </template>

    <p v-if="error" class="tb-alert tb-alert--error" role="alert">{{ error }}</p>
    <p v-else-if="notice" class="tb-alert tb-alert--notice" role="status">{{ notice }}</p>
  </aside>
</template>
<style scoped>
.thread-bot {
  position: relative;
  padding: 6px 14px;
  border-top: 1px solid var(--line, #e7eaf0);
  background: var(--surface-2, #f7f9fc);
  font-size: 12px;
  color: var(--ink, #141a24);
  flex-shrink: 0;
  z-index: 5;
}
.tb-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.tb-left,
.tb-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.tb-quick-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tb-mode-wrap {
  position: relative;
}
.tb-mode-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #ffffff);
  color: var(--ink, #141a24);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.tb-mode-trigger:hover:not(:disabled) {
  background: var(--surface-3, #f1f4f9);
  border-color: color-mix(in srgb, var(--brand, #1786be) 36%, var(--line, #e7eaf0));
}
.tb-mode-trigger.is-auto {
  border-color: rgba(16, 185, 129, 0.35);
}
.tb-mode-trigger.is-draft {
  border-color: rgba(245, 158, 11, 0.4);
}
.tb-chevron {
  font-size: 11px;
  color: var(--ink-3, #6b7488);
}
.tb-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
}
.tb-dot--auto {
  background: #10b981;
  box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.2);
}
.tb-dot--draft {
  background: #f59e0b;
  box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.2);
}
.tb-dot--human {
  background: var(--ink-3, #6b7488);
}
.tb-mode-menu {
  position: absolute;
  bottom: calc(100% + 6px);
  left: 0;
  z-index: 50;
  width: min(290px, calc(100vw - 24px));
  padding: 6px;
  border-radius: 11px;
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #ffffff);
  box-shadow: 0 12px 28px rgba(15, 23, 42, 0.14);
  display: grid;
  gap: 2px;
}
.tb-menu-title {
  padding: 4px 8px 6px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ink-3, #6b7488);
}
.tb-mode-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: 7px 9px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--ink, #141a24);
  text-align: left;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}
.tb-mode-option:hover:not(:disabled) {
  background: var(--surface-3, #f1f4f9);
}
.tb-mode-option.is-selected {
  background: var(--brand-softer, #f2f8fc);
  border-color: color-mix(in srgb, var(--brand, #1786be) 32%, transparent);
}
.tb-option-main {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 600;
}
.tb-option-hint {
  font-size: 11px;
  color: var(--ink-3, #6b7488);
  padding-left: 14px;
}
.tb-status-pill {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  background: var(--surface-3, #f1f4f9);
  border: 1px solid var(--line, #e7eaf0);
  color: var(--ink-2, #475066);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.tb-status-pill--off {
  background: rgba(239, 68, 68, 0.1);
  border-color: rgba(239, 68, 68, 0.25);
  color: #b91c1c;
}
.tb-status-pill--hold {
  background: rgba(245, 158, 11, 0.12);
  border-color: rgba(245, 158, 11, 0.3);
  color: #b45309;
}
.tb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--line, #e7eaf0);
  background: var(--surface, #ffffff);
  color: var(--ink-2, #475066);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.tb-btn:hover:not(:disabled) {
  background: var(--surface-3, #f1f4f9);
  color: var(--ink, #141a24);
  border-color: color-mix(in srgb, var(--brand, #1786be) 32%, var(--line, #e7eaf0));
}
.tb-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.tb-btn--primary {
  background: var(--brand, #1786be);
  border-color: var(--brand, #1786be);
  color: #ffffff;
}
.tb-btn--primary:hover:not(:disabled) {
  background: var(--brand-600, #0f6fa0);
  border-color: var(--brand-600, #0f6fa0);
  color: #ffffff;
}
.tb-btn--link {
  background: transparent;
  border-color: transparent;
  color: var(--brand-600, #0f6fa0);
}
.tb-btn--link:hover {
  background: var(--brand-soft, #e4f1f8);
  border-color: transparent;
  color: var(--brand-700, #0b5880);
}
.tb-scroll-area {
  margin-top: 8px;
  max-height: 26vh;
  overflow: auto;
  display: grid;
  gap: 8px;
}
.tb-card {
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 10px;
  background: var(--surface, #ffffff);
  padding: 10px 12px;
}
.tb-card-head {
  margin-bottom: 8px;
  font-size: 12.5px;
}
.tb-reconcile-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
  margin-bottom: 8px;
}
.tb-media-evidence {
  display: grid;
  gap: 4px;
  margin: 0;
  min-width: 0;
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 8px;
  font-size: 12px;
}
.tb-media-evidence label {
  overflow-wrap: anywhere;
}
.tb-field {
  display: grid;
  gap: 4px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-2, #475066);
}
.tb-field input,
.tb-field select,
.tb-draft textarea {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--line, #e7eaf0);
  border-radius: 8px;
  background: var(--surface, #ffffff);
  color: var(--ink, #141a24);
  font: inherit;
  font-size: 12.5px;
  padding: 6px 9px;
}
.tb-field input,
.tb-field select {
  height: 32px;
}
.tb-draft-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
  list-style: none;
}
.tb-draft-summary::-webkit-details-marker {
  display: none;
}
.tb-draft-badge {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  background: var(--brand-soft, #e4f1f8);
  color: var(--brand-700, #0b5880);
  font-size: 11px;
  font-weight: 700;
}
.tb-draft-rev {
  font-size: 11px;
  color: var(--ink-3, #6b7488);
}
.tb-draft textarea {
  margin: 8px 0;
  min-height: 54px;
  resize: vertical;
}
.tb-card-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.tb-alert {
  margin: 6px 0 0;
  padding: 6px 10px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 500;
}
.tb-alert--error {
  background: rgba(239, 68, 68, 0.1);
  color: #b91c1c;
}
.tb-alert--notice {
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
}
@media (max-width: 767px) {
  .thread-bot {
    padding: 6px 10px;
  }
  .tb-bar {
    gap: 6px;
  }
  .tb-btn,
  .tb-mode-trigger {
    height: 30px;
    padding: 0 9px;
  }
}
:global([data-theme="dark"]) .tb-mode-menu {
  box-shadow: 0 14px 32px rgba(0, 0, 0, 0.48);
}
:global([data-theme="dark"]) .tb-mode-option.is-selected {
  background: rgba(56, 189, 248, 0.14);
}
:global([data-theme="dark"]) .tb-btn--link {
  color: var(--brand-700, #7dd3fc);
}
:global([data-theme="dark"]) .tb-draft-badge {
  color: var(--brand-700, #7dd3fc);
}
:global([data-theme="dark"]) .tb-status-pill--off,
:global([data-theme="dark"]) .tb-alert--error {
  color: #fca5a5;
}
:global([data-theme="dark"]) .tb-status-pill--hold {
  color: #fcd34d;
}
:global([data-theme="dark"]) .tb-alert--notice {
  color: #6ee7b7;
}
</style>
