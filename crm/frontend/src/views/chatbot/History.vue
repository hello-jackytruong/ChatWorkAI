<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { api } from '@/api/index';
import {
  chatbot,
  pathId,
  stateNames,
  dateLabel,
  runTargets,
  useOperation,
  errorText,
  type HistoryConversation,
  type Run,
} from '@/api/chatbot';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';
import DeliveryReceipts from '@/components/chatbot/DeliveryReceipts.vue';
import ReplyPlanPreview from '@/components/chatbot/ReplyPlanPreview.vue';
import RunEvidence from '@/components/chatbot/RunEvidence.vue';
import RunReviewActions from '@/components/chatbot/RunReviewActions.vue';
import { useOptionalRouter } from '@/composables/use-optional-router';

const props = defineProps<{
  assistantId?: string;
  botId?: string;
  accountId?: string;
  threadId?: string;
  runId?: string;
  conversation?: string;
  canManage?: boolean;
  canTryDraft?: boolean;
}>();
const { route, replaceQuery } = useOptionalRouter();
const historyKeys = ['assistantId', 'botId', 'accountId', 'threadId', 'conversation', 'runId'];
const filters = ref({ search: '', kind: '', status: '', from: '', to: '' });
const scope = {
  assistantId: props.assistantId,
  botId: props.botId,
  accountId: props.accountId,
  threadId: props.threadId,
};
const conversations = ref<HistoryConversation[]>([]);
const active = ref<HistoryConversation>();
const transcript = ref<Run[]>([]);
const nextConversations = ref<string | null>(null);
const nextTurns = ref<string | null>(null);
const detail = ref<Run>();
const expanded = ref<string>();
const mobileThread = ref(false);
const transcriptPane = ref<HTMLElement>();
const transcriptBusy = ref(false);
const transcriptError = ref('');
const { run, busy, error, notice } = useOperation();
const kindNames: Record<string, string> = {
  customer: 'Zalo',
  owner: 'Chat riêng',
  simulation: 'Thử bot',
  replay: 'Chạy lại',
};
const stats = ref<Record<string, number | null>>();
const statLabels: Record<string, string> = {
  total: 'Tổng lượt',
  generated: 'Đã tạo',
  accepted: 'Tin nhắn Zalo đã nhận',
  reactionsAccepted: 'Cảm xúc Zalo đã nhận',
  delivered: 'Đã giao',
  read: 'Đã đọc',
  unknown: 'Chưa rõ',
  draft: 'Bản nháp',
  silent: 'Giữ im lặng',
  failed: 'Lỗi',
  handoff: 'Chuyển nhân viên',
  modelCalls: 'Lượt gọi model',
  gaps: 'Thiếu nguồn',
  missed: 'Bỏ lỡ',
  intruded: 'Chen ngang',
  tokens: 'Token',
  estimatedUsd: 'Chi phí ước tính (USD)',
};
async function loadStats(event: Event) {
  if (!(event.target as HTMLDetailsElement).open || stats.value) return;
  await run(async () => {
    stats.value = (await api.get(chatbot + '/stats', { params: appliedFilters.value })).data;
  });
}
const kindIcons: Record<string, string> = {
  customer: 'mdi-message-text-outline',
  owner: 'mdi-account-outline',
  simulation: 'mdi-flask-outline',
  replay: 'mdi-history',
};
const decisions = ['reply', 'silent', 'needs_staff', 'error', 'running'];
const advancedFilterCount = computed(() =>
  [filters.value.kind, filters.value.status, filters.value.from, filters.value.to].filter(Boolean).length,
);
const appliedFilters = ref<Record<string, unknown>>({});
function quickStatus(status: string) {
  filters.value.status = status;
  applyFilters();
}
let threadRequest = 0;
let detailRequest = 0;

function filterParams() {
  const q = Object.fromEntries(Object.entries({ ...scope, ...filters.value }).filter(([, value]) => value));
  for (const key of ['from', 'to']) if (q[key]) q[key] = new Date(q[key]).toISOString();
  return q;
}
function groupKey(turn: Run) {
  return turn.kind + ':' + (turn.sessionId || turn.threadId || turn.botId || turn.assistantId);
}
async function listConversations(more = false) {
  const { data } = await api.get<{ items: HistoryConversation[]; nextCursor: string | null }>(
    chatbot + '/history/conversations',
    { params: { ...appliedFilters.value, ...(more ? { cursor: nextConversations.value } : {}) } },
  );
  conversations.value = more ? [...conversations.value, ...data.items] : data.items;
  nextConversations.value = data.nextCursor;
}
async function openThread(group: HistoryConversation, more = false, focus?: Run) {
  const request = ++threadRequest;
  const before = transcriptPane.value?.scrollHeight ?? 0;
  if (!more) {
    active.value = group;
    transcript.value = [];
    nextTurns.value = null;
    expanded.value = focus?.id;
    detail.value = focus;
    ++detailRequest;
    notice.value = error.value = '';
  }
  transcriptError.value = '';
  transcriptBusy.value = true;
  try {
    const { data } = await api.get<{ items: Run[]; nextCursor: string | null }>(chatbot + '/runs', {
      params: {
        ...appliedFilters.value,
        conversation: group.key,
        transcript: 'true',
        limit: 15,
        ...(more ? { cursor: nextTurns.value } : {}),
      },
    });
    if (request !== threadRequest) return;
    const page = data.items.slice().reverse();
    transcript.value = more ? [...page, ...transcript.value] : page;
    // Linked runs remain accessible even when they predate this page or are outside its filters.
    if (focus && !transcript.value.some((item) => item.id === focus.id)) transcript.value.unshift(focus);
    transcript.value = [...new Map(transcript.value.map((turn) => [turn.id, turn])).values()];
    if (focus)
      transcript.value.sort(
        (a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id),
      );
    nextTurns.value = data.nextCursor;
    await nextTick();
    if (request !== threadRequest || !transcriptPane.value) return;
    if (focus)
      transcriptPane.value.querySelector('.history-turn.is-expanded')?.scrollIntoView?.({ block: 'nearest' });
    else if (more) transcriptPane.value.scrollTop += transcriptPane.value.scrollHeight - before;
    else transcriptPane.value.scrollTop = transcriptPane.value.scrollHeight;
  } catch (err) {
    if (request === threadRequest) transcriptError.value = errorText(err);
  } finally {
    if (request === threadRequest) transcriptBusy.value = false;
  }
}
function selectThread(group: HistoryConversation) {
  mobileThread.value = true;
  if (active.value?.key !== group.key || transcriptError.value) {
    replaceQuery({ conversation: group.key, runId: undefined }, historyKeys);
    void openThread(group);
  }
}
function applyFilters() {
  void run(async () => {
    appliedFilters.value = filterParams();
    stats.value = undefined;
    await listConversations();
    mobileThread.value = false;
    if (conversations.value[0]) {
      replaceQuery({ conversation: conversations.value[0].key, runId: undefined }, historyKeys);
      await openThread(conversations.value[0]);
    } else {
      ++threadRequest;
      active.value = undefined;
      transcript.value = [];
      replaceQuery({ conversation: undefined, runId: undefined }, historyKeys);
    }
  });
}
async function openEvidence(id: string) {
  const request = ++detailRequest;
  expanded.value = id;
  detail.value = undefined;
  replaceQuery({ conversation: active.value?.key, runId: id }, historyKeys);
  await run(async () => {
    const { data } = await api.get<Run>(chatbot + '/runs/' + pathId(id));
    if (request === detailRequest) detail.value = data;
  });
}
function toggleEvidence(id: string) {
  if (busy.value) return;
  if (expanded.value === id) {
    expanded.value = undefined;
    replaceQuery({ runId: undefined }, historyKeys);
  } else void openEvidence(id);
}
function inputMessages(turn: Run) {
  if (turn.input) return [turn.input];
  return (turn.inputs ?? [])
    .filter((message) => turn.triggerIds?.includes(message.id))
    .map((message) => message.content ?? 'Tin nhắn không còn khả dụng');
}
onMounted(() =>
  run(async () => {
    appliedFilters.value = filterParams();
    let linked: Run | undefined;
    const targetRunId = (typeof route?.query.runId === 'string' && route.query.runId) || props.runId;
    const targetConversation =
      (typeof route?.query.conversation === 'string' && route.query.conversation) || props.conversation;
    if (targetRunId) {
      try {
        linked = (await api.get<Run>(chatbot + '/runs/' + pathId(targetRunId))).data;
      } catch (err) {
        error.value = errorText(err);
      }
    }
    await listConversations();
    if (linked) {
      const key = groupKey(linked);
      const fallback =
        conversations.value.find((group) => group.key === key) ??
        (
          await api.get<{ items: HistoryConversation[] }>(chatbot + '/history/conversations', {
            params: { conversation: key },
          })
        ).data.items[0];
      if (fallback) {
        if (!conversations.value.some((group) => group.key === key)) conversations.value.unshift(fallback);
        mobileThread.value = true;
        await openThread(fallback, false, linked);
        return;
      }
    }
    const savedConv = targetConversation
      ? conversations.value.find((group) => group.key === targetConversation) ??
        (
          await api.get<{ items: HistoryConversation[] }>(chatbot + '/history/conversations', {
            params: { conversation: targetConversation },
          })
        ).data.items[0]
      : undefined;
    if (savedConv) {
      if (!conversations.value.some((group) => group.key === savedConv.key)) {
        conversations.value.unshift(savedConv);
      }
      mobileThread.value = true;
      await openThread(savedConv);
      return;
    }
    if (conversations.value[0]) await openThread(conversations.value[0]);
  }),
);
</script>

<template>
  <div class="history-workspace" :class="{ 'show-thread': mobileThread }">
    <aside class="history-sidebar" aria-label="Danh sách hội thoại">
      <header class="history-sidebar-head">
        <div class="history-heading">
          <h2>Hội thoại AI</h2>
          <RouterLink
            v-if="assistantId || botId || accountId || threadId"
            class="history-link"
            to="/assistants/history"
          >
            Xóa phạm vi
          </RouterLink>
        </div>
        <form class="cb-fields" @submit.prevent="applyFilters">
          <div class="history-search">
            <input
              v-model.trim="filters.search"
              type="search"
              maxlength="160"
              aria-label="Tìm hội thoại"
              placeholder="Tên khách, nhóm, bot hoặc nick..."
            />
            <button :disabled="busy" aria-label="Tìm kiếm" title="Tìm kiếm">
              <v-icon icon="mdi-magnify" size="18" />
            </button>
          </div>
          <div class="history-quick-pills" role="group" aria-label="Lọc nhanh kết quả">
            <button
              v-for="[key, label] in [
                ['', 'Tất cả'],
                ['reply', 'Đã trả lời'],
                ['needs_staff', 'Cần người'],
                ['silent', 'Im lặng'],
                ['error', 'Lỗi'],
              ]"
              :key="key"
              type="button"
              class="history-quick-pill"
              :class="{ 'is-active': filters.status === key }"
              :disabled="busy"
              @click="quickStatus(key)"
            >
              {{ label }}
            </button>
          </div>
          <details class="history-filter">
            <summary>
              <v-icon icon="mdi-filter-variant" size="16" /> Bộ lọc nâng cao{{ advancedFilterCount ? ` (${advancedFilterCount})` : '' }}
            </summary>
            <div class="history-filter-body cb-fields">
              <label
                >Loại cuộc trò chuyện
                <select v-model="filters.kind">
                  <option value="">Tất cả</option>
                  <option v-for="(name, key) in kindNames" :key="key" :value="key">{{ name }}</option>
                </select>
              </label>
              <label
                >Kết quả
                <select v-model="filters.status">
                  <option value="">Tất cả</option>
                  <option v-for="key in decisions" :key="key" :value="key">{{ stateNames[key] }}</option>
                </select>
              </label>
              <label>Từ <input v-model="filters.from" type="datetime-local" /></label>
              <label>Đến <input v-model="filters.to" type="datetime-local" /></label>
              <div class="cb-row">
                <button type="submit" class="primary" :disabled="busy">Áp dụng</button>
                <button
                  type="button"
                  :disabled="busy"
                  @click="
                    filters = { search: '', kind: '', status: '', from: '', to: '' };
                    applyFilters();
                  "
                >
                  Xóa bộ lọc
                </button>
              </div>
            </div>
          </details>
        </form>
      </header>
      <div class="history-threads" tabindex="0" aria-label="Cuộn danh sách hội thoại">
        <button
          v-for="group in conversations"
          :key="group.key"
          type="button"
          class="history-thread"
          :aria-current="active?.key === group.key ? 'true' : undefined"
          :disabled="busy"
          @click="selectThread(group)"
        >
          <span class="history-avatar"
            ><v-icon :icon="kindIcons[group.kind] || 'mdi-message-outline'" size="19"
          /></span>
          <span class="history-thread-summary">
            <strong>{{ group.title }}</strong>
            <small>{{
              [group.accountName, kindNames[group.kind], group.runCount + ' lượt'].filter(Boolean).join(' · ')
            }}</small>
            <small
              >{{ dateLabel(group.createdAt) }} · {{ stateNames[group.decision] || group.decision }}</small
            >
          </span>
        </button>
        <div v-if="nextConversations" class="history-pagination">
          <button :disabled="busy" @click="run(() => listConversations(true))">Xem thêm hội thoại</button>
        </div>
        <p v-if="!conversations.length && !busy" class="history-empty">Không tìm thấy hội thoại phù hợp.</p>
        <OperationStatus v-if="!active || !expanded" :busy="busy && !active" :error :notice />
      </div>
      <details class="history-stats" :key="JSON.stringify(appliedFilters)" @toggle="loadStats">
        <summary><v-icon icon="mdi-chart-box-outline" size="16" /> Thống kê lượt khách</summary>
        <dl v-if="stats">
          <template v-for="(label, key) in statLabels" :key="key">
            <dt>{{ label }}</dt>
            <dd>{{ stats[key] ?? '—' }}</dd>
          </template>
        </dl>
        <p v-else-if="busy" class="cb-muted">Đang tải…</p>
      </details>
    </aside>
    <section class="history-main" aria-label="Nội dung hội thoại">
      <template v-if="active">
        <header class="history-conversation-head">
          <button class="history-back" type="button" @click="mobileThread = false">
            <v-icon icon="mdi-arrow-left" size="17" /> Hội thoại
          </button>
          <div class="history-conversation-title">
            <h2>{{ active.title }}</h2>
            <p>
              {{
                [active.accountName, kindNames[active.kind], active.runCount + ' lượt AI']
                  .filter(Boolean)
                  .join(' · ')
              }}
            </p>
          </div>
          <RouterLink v-if="active.threadId" class="cb-btn" :to="'/chat/' + active.threadId"
            >Mở Inbox</RouterLink
          >
        </header>
        <div
          ref="transcriptPane"
          class="history-transcript"
          tabindex="0"
          aria-label="Cuộn nội dung hội thoại"
        >
          <div class="history-timeline">
            <div v-if="nextTurns || transcriptError || transcriptBusy" class="history-pagination">
              <button v-if="nextTurns" :disabled="transcriptBusy || busy" @click="openThread(active, true)">
                Xem lượt cũ hơn
              </button>
              <p v-if="transcriptBusy" role="status" class="cb-muted">Đang tải hội thoại…</p>
              <template v-if="transcriptError">
                <p role="alert" class="cb-error">{{ transcriptError }}</p>
                <button type="button" @click="openThread(active)">Tải lại hội thoại</button>
              </template>
            </div>
            <article
              v-for="turn in transcript"
              :key="turn.id"
              class="history-turn"
              :class="{ 'is-expanded': expanded === turn.id }"
            >
              <div v-if="inputMessages(turn).length" class="history-input">
                <p v-for="(line, i) in inputMessages(turn)" :key="i" class="history-bubble cb-body">
                  {{ line }}
                </p>
              </div>
              <div class="history-answer">
                <div class="history-answer-meta">
                  <strong>{{ turn.deliveries?.length ? 'Giao nhận của lượt' : turn.deliveryStatus ? 'Bản AI tạo' : 'Trợ lý' }}</strong>
                  <span>{{ dateLabel(turn.createdAt) }}</span>
                  <span
                    v-if="!turn.deliveries?.length"
                    class="history-status cb-badge"
                    :class="
                      turn.decision === 'error'
                        ? 'cb-badge--off'
                        : turn.decision === 'needs_staff' || (turn.mode === 'draft' && turn.decision === 'reply')
                          ? 'cb-badge--warn'
                          : turn.decision === 'reply'
                            ? 'cb-badge--ok'
                            : ''
                    "
                  >{{
                    stateNames[
                      turn.deliveryStatus ||
                        (turn.mode === 'draft' && turn.decision === 'reply' ? 'draft' : turn.decision)
                    ] || turn.decision
                  }}</span>
                </div>
                <DeliveryReceipts v-if="turn.deliveries?.length" :run="turn" compact />
                <ReplyPlanPreview v-else-if="turn.replyPlan && turn.evidenceAvailable !== false"
                  :plan="turn.replyPlan" :targets="runTargets(turn)" :media-base="chatbot + '/runs/' + pathId(turn.id) + '/media'" />
                <p v-else-if="turn.text && turn.evidenceAvailable !== false" class="history-bubble cb-body">{{ turn.text }}</p>
                <p v-else-if="turn.evidenceAvailable === false" class="history-no-text">
                  Nội dung không còn khả dụng.
                </p>
                <button
                  type="button"
                  class="history-expand"
                  :aria-expanded="expanded === turn.id"
                  :disabled="busy"
                  @click="toggleEvidence(turn.id)"
                >
                  <v-icon :icon="expanded === turn.id ? 'mdi-chevron-up' : 'mdi-chevron-down'" size="16" />
                  Chi tiết lượt AI
                </button>
              </div>
              <div v-if="expanded === turn.id" class="history-detail">
                <OperationStatus :busy :error :notice />
                <template v-if="detail?.id === turn.id">
                  <RunEvidence :run="detail" embedded allow-approval @updated="openEvidence" />
                  <RunReviewActions :key="detail.id" :entry="detail" :can-manage="canManage" :can-try-draft="canTryDraft" />
                </template>
              </div>
            </article>
          </div>
        </div>
      </template>
      <div v-else class="history-placeholder">
        <v-icon icon="mdi-message-text-outline" size="30" />
        <p>Chọn một hội thoại để xem các lượt AI.</p>
      </div>
    </section>
  </div>
</template>
