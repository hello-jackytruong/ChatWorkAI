<script setup lang="ts">
import { onMounted, ref } from 'vue';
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
import OperationStatus from '@/components/chatbot/OperationStatus.vue';
const props = defineProps<{ assistantId?: string }>();
const assistants = ref<Assistant[]>([]),
  agent = ref(props.assistantId || ''),
  sessions = ref<{ id: string; title: string; createdAt: string }[]>([]),
  selected = ref(''),
  messages = ref<Run[]>([]);
const title = ref(''),
  input = ref(''),
  { run, busy, error, notice } = useOperation();
const sessionsPath = () => '/assistants/' + pathId(agent.value) + '/sessions';
async function load() {
  selected.value = '';
  messages.value = [];
  sessions.value = agent.value ? await items(sessionsPath()) : [];
}
async function open(id: string) {
  messages.value = [];
  selected.value = id;
  messages.value = await items<Run>('/sessions/' + pathId(id) + '/messages');
}
onMounted(() =>
  run(async () => {
    assistants.value = await catalogItems<Assistant>('/available-assistants');
    agent.value ||= assistants.value.find((a) => a.publishedRevisionId)?.id || '';
    await load();
  }),
);
function create() {
  void run(async () => {
    const { data } = await api.post(chatbot + sessionsPath(), { title: title.value.trim() || undefined });
    await load();
    await open(data.id);
    title.value = '';
    input.value = '';
  });
}
function send() {
  const id = selected.value;
  if (!id || !input.value.trim()) return;
  void run(async () => {
    await api.post(
      chatbot + '/sessions/' + pathId(id) + '/messages',
      { text: input.value.trim() },
      { timeout: 120000 },
    );
    input.value = '';
    await open(id);
  });
}
</script>
<template>
  <div class="cb-layout">
    <section class="cb-card cb-fields">
      <h2>Chat riêng với trợ lý</h2>
      <label>
        Trợ lý
        <select v-model="agent" :disabled="busy" @change="run(load)">
          <option value="">Chọn trợ lý</option>
          <option v-for="a in assistants" :value="a.id" :key="a.id" :disabled="!a.publishedRevisionId">
            {{ a.name }}
          </option>
        </select>
      </label>
      <form class="cb-fields" @submit.prevent="create">
        <label>
          Tên hội thoại
          <input v-model="title" placeholder="Hội thoại mới" />
        </label>
        <button :disabled="busy || !agent">Mở hội thoại mới</button>
      </form>
      <div class="cb-list">
        <button
          v-for="s in sessions"
          :key="s.id"
          :class="{ selected: s.id === selected }"
          :disabled="busy"
          @click="run(() => open(s.id))"
        >
          <strong>{{ s.title }}</strong>
          <small>{{ dateLabel(s.createdAt) }}</small>
        </button>
      </div>
    </section>
    <section class="cb-card cb-stack">
      <h2>{{ sessions.find((s) => s.id === selected)?.title || 'Trao đổi nội bộ' }}</h2>
      <OperationStatus :error :busy :notice />
      <template v-if="selected">
        <article v-for="m in messages" :key="m.id" class="history-turn">
          <div v-if="m.input" class="history-input">
            <p class="history-bubble cb-body">{{ m.input }}</p>
          </div>
          <div class="history-answer">
            <div class="history-answer-meta">
              <strong>Trợ lý</strong><span>{{ dateLabel(m.createdAt) }}</span>
            </div>
            <p v-if="m.text" class="history-bubble cb-body">{{ m.text }}</p>
            <p v-else class="history-no-text">{{ stateNames[m.decision] || m.reason }}</p>
            <RouterLink class="history-link" :to="{ path: '/assistants/history', query: { runId: m.id } }"
              >Xem lượt AI</RouterLink
            >
          </div>
        </article>
        <form class="cb-fields" @submit.prevent="send">
          <label>
            Tin nhắn nội bộ
            <textarea required v-model="input" rows="3" :disabled="busy" />
          </label>
          <div><button class="primary" :disabled="busy || !input.trim()">Gửi cho trợ lý</button></div>
        </form>
      </template>
      <p v-else class="cb-muted">Mở một hội thoại để trao đổi riêng với trợ lý.</p>
    </section>
  </div>
</template>
