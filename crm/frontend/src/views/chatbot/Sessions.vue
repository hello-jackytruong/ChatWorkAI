<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { ArrowUpRight, Bot, Check, ChevronLeft, Copy, MessageSquare, Plus, Search, Send, Sparkles, X } from 'lucide-vue-next';
import { api } from '@/api/index';
import {
  chatbot,
  catalogItems,
  items,
  pathId,
  useOperation,
  dateLabel,
  stateNames,
  type Assistant,
  type Run,
} from '@/api/chatbot';
import { useOptionalRouter } from '@/composables/use-optional-router';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';

const props = defineProps<{ id?: string; assistantId?: string }>();
const { route, push, replaceQuery, pickQuery } = useOptionalRouter();
const sessionQuery = (extra?: Record<string, string | undefined>) =>
  pickQuery(['assistantId', 'returnRunId'], extra);

const assistants = ref<Assistant[]>([]),
  agent = ref(props.assistantId || ''),
  sessions = ref<{ id: string; title: string; createdAt: string }[]>([]),
  selected = ref(''),
  messages = ref<Run[]>([]),
  mobileChat = ref(false),
  pendingText = ref(''),
  sending = ref(false),
  streamEl = ref<HTMLElement>(),
  inputEl = ref<HTMLTextAreaElement>();
const input = ref(''),
  threadSearch = ref(''),
  copiedMsgId = ref(''),
  loaded = ref(false),
  { run, busy, error, notice } = useOperation();

const normalizeText = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');
const filteredSessions = computed(() => {
  const q = normalizeText(threadSearch.value.trim());
  return q ? sessions.value.filter((s) => normalizeText(s.title).includes(q)) : sessions.value;
});

async function copyReply(runId: string, text: string) {
  try {
    await navigator.clipboard.writeText(text);
    copiedMsgId.value = runId;
    setTimeout(() => {
      if (copiedMsgId.value === runId) copiedMsgId.value = '';
    }, 1800);
  } catch {
    copiedMsgId.value = '';
  }
}

const sessionsPath = () => '/assistants/' + pathId(agent.value) + '/sessions';
const currentAssistant = computed(() => assistants.value.find((a) => a.id === agent.value));
const currentSession = computed(() => sessions.value.find((s) => s.id === selected.value));
const canType = computed(() => !!agent.value && !!currentAssistant.value?.publishedRevisionId);

const starterPrompts = [
  'Tóm tắt những kiến thức và quy tắc quan trọng nhất của bạn',
  'Khách hỏi giá hoặc thông tin chi tiết thì bạn trả lời mẫu thế nào?',
  'Khách nói đang bận hoặc cân nhắc thêm, gợi ý cách phản hồi khéo',
  'Bạn hiện có quyền tra cứu tài liệu và công cụ nào?',
];

const routeSessionId = computed(() => {
  const param = route?.params.id;
  if (typeof param === 'string' && param) return param;
  return props.id || '';
});

async function scrollToBottom() {
  await nextTick();
  if (streamEl.value) {
    streamEl.value.scrollTop = streamEl.value.scrollHeight;
  }
}

function resizeTextarea() {
  const el = inputEl.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 160) + 'px';
}

watch(input, () => {
  void nextTick(resizeTextarea);
});

async function load() {
  selected.value = '';
  messages.value = [];
  sessions.value = agent.value ? await items(sessionsPath()) : [];
}
async function openState(id: string) {
  messages.value = [];
  selected.value = id;
  mobileChat.value = true;
  messages.value = await items<Run>('/sessions/' + pathId(id) + '/messages');
  await scrollToBottom();
}
async function open(id: string) {
  await openState(id);
  push('/assistants/sessions/' + encodeURIComponent(id), sessionQuery({ assistantId: agent.value }));
}
function onAgentChange() {
  mobileChat.value = false;
  void run(async () => {
    await load();
    push('/assistants/sessions', sessionQuery({ assistantId: agent.value }));
  });
}
function startFreshDraft() {
  selected.value = '';
  messages.value = [];
  mobileChat.value = true;
  push('/assistants/sessions', sessionQuery({ assistantId: agent.value }));
  void nextTick(() => inputEl.value?.focus());
}
function backToList() {
  mobileChat.value = false;
  selected.value = '';
  messages.value = [];
  push('/assistants/sessions', sessionQuery({ assistantId: agent.value }));
}

watch(routeSessionId, (nextId) => {
  if (!loaded.value) return;
  if (!nextId) {
    selected.value = '';
    messages.value = [];
    mobileChat.value = false;
    return;
  }
  if (nextId !== selected.value && sessions.value.some((s) => s.id === nextId)) {
    void run(() => openState(nextId));
  }
});

onMounted(() =>
  run(async () => {
    assistants.value = await catalogItems<Assistant>('/available-assistants');
    agent.value ||= assistants.value.find((a) => a.publishedRevisionId)?.id || '';
    if (agent.value && !route?.query.assistantId) {
      replaceQuery({ assistantId: agent.value }, ['assistantId', 'returnRunId']);
    }
    await load();
    loaded.value = true;
    if (routeSessionId.value && sessions.value.some((s) => s.id === routeSessionId.value)) {
      await openState(routeSessionId.value);
    }
  }),
);

function createNewSession() {
  if (!canType.value || busy.value) return;
  void run(async () => {
    const { data } = await api.post(chatbot + sessionsPath(), {});
    await load();
    await open(data.id);
    input.value = '';
    await nextTick(() => inputEl.value?.focus());
  });
}

function send(preset?: string) {
  const text = (preset ?? input.value).trim();
  if (!text || !canType.value || sending.value) return;
  if (!preset) input.value = '';
  sending.value = true;
  pendingText.value = text;
  mobileChat.value = true;
  void scrollToBottom();

  void run(async () => {
    try {
      let id = selected.value;
      if (!id) {
        const autoTitle = text.length > 48 ? text.slice(0, 48).trim() + '…' : text;
        const { data } = await api.post(chatbot + sessionsPath(), { title: autoTitle });
        id = data.id;
        selected.value = id;
        await load();
        selected.value = id;
        push('/assistants/sessions/' + encodeURIComponent(id), sessionQuery({ assistantId: agent.value }));
      }
      await api.post(
        chatbot + '/sessions/' + pathId(id) + '/messages',
        { text },
        { timeout: 120000 },
      );
      pendingText.value = '';
      await openState(id);
    } finally {
      sending.value = false;
      pendingText.value = '';
      await nextTick(() => {
        resizeTextarea();
        inputEl.value?.focus();
      });
    }
  });
}

function onComposerKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
}
</script>
<template>
  <div class="cs-workspace" :class="{ 'show-chat': mobileChat || !!selected }">
    <!-- Sidebar: Danh sách cuộc trò chuyện -->
    <aside class="cs-sidebar" aria-label="Danh sách cuộc trò chuyện riêng">
      <div class="cs-sidebar-top">
        <label class="cs-agent-label">
          <span>Trợ lý đang chat</span>
          <select v-model="agent" :disabled="busy || sending" @change="onAgentChange">
            <option value="">Chọn trợ lý</option>
            <option v-for="a in assistants" :value="a.id" :key="a.id" :disabled="!a.publishedRevisionId">
              {{ a.name }}{{ a.publishedRevisionId ? '' : ' (Chưa xuất bản)' }}
            </option>
          </select>
        </label>
        <button
          type="button"
          class="primary cs-new-btn"
          :disabled="busy || sending || !canType"
          @click="createNewSession"
        >
          <Plus :size="16" aria-hidden="true" />
          <span>Cuộc trò chuyện mới</span>
        </button>
        <div v-if="sessions.length > 0" class="cb-search-field" style="max-width: none">
          <Search :size="14" aria-hidden="true" />
          <input
            v-model="threadSearch"
            type="search"
            aria-label="Tìm cuộc trò chuyện"
            placeholder="Tìm đoạn chat..."
          />
          <button
            v-if="threadSearch"
            type="button"
            class="cb-search-clear"
            aria-label="Xóa tìm cuộc trò chuyện"
            @click="threadSearch = ''"
          >
            <X :size="12" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div class="cs-thread-list" tabindex="0" aria-label="Lịch sử chat riêng">
        <div v-if="filteredSessions.length" class="cs-list-label">
          {{ threadSearch.trim() ? `Kết quả (${filteredSessions.length})` : 'Gần đây' }}
        </div>
        <button
          v-for="s in filteredSessions"
          :key="s.id"
          type="button"
          class="cs-thread-item"
          :class="{ 'is-active': s.id === selected }"
          :disabled="busy && !sending"
          @click="run(() => open(s.id))"
        >
          <MessageSquare :size="15" class="cs-thread-ic" aria-hidden="true" />
          <span class="cs-thread-copy">
            <strong>{{ s.title }}</strong>
            <small>{{ dateLabel(s.createdAt) }}</small>
          </span>
        </button>
        <p v-if="!filteredSessions.length && !busy" class="cs-sidebar-empty">
          {{
            sessions.length
              ? 'Không tìm thấy đoạn chat phù hợp.'
              : canType
                ? 'Chưa có cuộc trò chuyện nào. Hãy nhắn tin ngay bên phải.'
                : 'Chọn một trợ lý đã xuất bản để bắt đầu.'
          }}
        </p>
      </div>
    </aside>

    <!-- Main Chat Stage -->
    <section class="cs-main" aria-label="Khung chat với trợ lý">
      <header class="cs-header">
        <div class="cs-header-left">
          <button
            type="button"
            class="cb-btn-sm cs-back-btn"
            aria-label="Quay lại danh sách"
            @click="backToList"
          >
            <ChevronLeft :size="16" aria-hidden="true" />
            <span>Hội thoại</span>
          </button>
          <span class="cs-header-avatar">
            <Bot :size="18" aria-hidden="true" />
          </span>
          <div class="cs-header-title">
            <h2>{{ currentSession?.title || 'Cuộc trò chuyện mới' }}</h2>
            <p>{{ currentAssistant?.name || 'Chưa chọn trợ lý' }}</p>
          </div>
        </div>
        <div class="cs-header-right">
          <button
            v-if="selected"
            type="button"
            class="cb-btn-sm"
            :disabled="busy || sending || !canType"
            @click="startFreshDraft"
          >
            <Plus :size="14" aria-hidden="true" />
            <span>Đoạn chat mới</span>
          </button>
        </div>
      </header>

      <div ref="streamEl" class="cs-stream" tabindex="0">
        <div class="cs-stream-inner">
          <OperationStatus :error :busy="busy && !sending" :notice />

          <!-- Empty / Welcome Screen (ChatGPT style) -->
          <div v-if="!messages.length && !pendingText" class="cs-welcome">
            <div class="cs-welcome-avatar">
              <Sparkles :size="26" aria-hidden="true" />
            </div>
            <h3>{{ currentAssistant?.name || 'Chat riêng với trợ lý' }}</h3>
            <p class="cs-welcome-sub">
              {{
                currentAssistant?.role ||
                'Thử nghiệm câu hỏi thực tế, kiểm tra tài liệu, kỹ năng và cách trả lời của trợ lý trước khi đưa cho khách.'
              }}
            </p>
            <div v-if="canType" class="cs-starter-grid">
              <button
                v-for="prompt in starterPrompts"
                :key="prompt"
                type="button"
                class="cs-starter-chip"
                :disabled="sending"
                @click="send(prompt)"
              >
                {{ prompt }}
              </button>
            </div>
          </div>

          <!-- Conversation Turns -->
          <template v-else>
            <article v-for="m in messages" :key="m.id" class="cs-turn">
              <div v-if="m.input" class="cs-user-row">
                <div class="cs-user-bubble cb-body">{{ m.input }}</div>
              </div>
              <div class="cs-bot-row">
                <span class="cs-bot-avatar" aria-hidden="true">
                  <Bot :size="16" />
                </span>
                <div class="cs-bot-body">
                  <div class="cs-bot-meta">
                    <strong>{{ currentAssistant?.name || 'Trợ lý' }}</strong>
                    <span>{{ dateLabel(m.createdAt) }}</span>
                  </div>
                  <div v-if="m.text" class="cs-bot-messages">
                    <div v-for="(message, part) in m.replyPlan?.messages.length ? m.replyPlan.messages : [m.text]"
                      :key="part" class="cs-bot-text cb-body"><template
                        v-for="(line, index) in message.split(/\r?\n/)" :key="index"><br v-if="index > 0">{{ line }}</template></div>
                  </div>
                  <p v-else class="history-no-text">{{ stateNames[m.decision] || m.reason }}</p>
                  <div class="cs-bot-foot">
                    <button
                      v-if="m.text"
                      type="button"
                      class="cs-run-link"
                      @click="copyReply(m.id, m.text)"
                    >
                      <Check v-if="copiedMsgId === m.id" :size="13" aria-hidden="true" />
                      <Copy v-else :size="13" aria-hidden="true" />
                      <span>{{ copiedMsgId === m.id ? 'Đã chép' : 'Sao chép' }}</span>
                    </button>
                    <RouterLink
                      class="cs-run-link"
                      :to="{ path: '/assistants/history', query: { runId: m.id } }"
                    >
                      <span>Xem chi tiết lượt AI</span>
                      <ArrowUpRight :size="13" aria-hidden="true" />
                    </RouterLink>
                  </div>
                </div>
              </div>
            </article>

            <!-- Optimistic Pending Turn + Typing Indicator -->
            <article v-if="pendingText" class="cs-turn">
              <div class="cs-user-row">
                <div class="cs-user-bubble cb-body">{{ pendingText }}</div>
              </div>
              <div class="cs-bot-row">
                <span class="cs-bot-avatar" aria-hidden="true">
                  <Bot :size="16" />
                </span>
                <div class="cs-bot-body">
                  <div class="cs-bot-meta">
                    <strong>{{ currentAssistant?.name || 'Trợ lý' }}</strong>
                    <span>Đang trả lời...</span>
                  </div>
                  <div class="cs-typing" aria-label="Trợ lý đang soạn phản hồi">
                    <span /><span /><span />
                  </div>
                </div>
              </div>
            </article>
          </template>
        </div>
      </div>

      <!-- Floating Bottom Composer Dock -->
      <footer class="cs-composer-dock">
        <form class="cs-composer-inner" @submit.prevent="send()">
          <div class="cs-composer-box">
            <textarea
              ref="inputEl"
              v-model="input"
              rows="1"
              :disabled="!canType || sending"
              :placeholder="
                canType
                  ? `Nhắn tin cho ${currentAssistant?.name || 'trợ lý'}...`
                  : 'Hãy chọn trợ lý đã xuất bản ở cột bên trái'
              "
              aria-label="Nhập tin nhắn cho trợ lý"
              @keydown="onComposerKeydown"
            />
            <button
              type="submit"
              class="primary cs-send-btn"
              :disabled="!canType || sending || !input.trim()"
              title="Gửi tin nhắn"
              aria-label="Gửi tin nhắn"
            >
              <Send :size="16" aria-hidden="true" />
            </button>
          </div>
          <p class="cs-composer-hint">Enter để gửi · Shift + Enter để xuống dòng</p>
        </form>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.cs-bot-foot {
  flex-wrap: wrap;
  gap: 6px;
}
</style>
