<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { Bot as BotIcon, FileText, History, Pencil, Play, Plus, Search, Settings2, X } from 'lucide-vue-next';
import { api } from '@/api/index';
import {
  chatbot,
  pathId,
  modes,
  catalogItems as items,
  useOperation,
  type Bot,
  type Account,
  type Assistant,
  type Peer,
  type Run,
} from '@/api/chatbot';
import { useOptionalRouter } from '@/composables/use-optional-router';
import { describeHistoryOperation, useZaloHistorySync } from '@/composables/use-zalo-history-sync';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';
import AssistanceQueue from '@/components/chatbot/AssistanceQueue.vue';
import BotWizard from '@/components/chatbot/BotWizard.vue';
import RunEvidence from '@/components/chatbot/RunEvidence.vue';

const props = defineProps<{ id?: string; botId?: string; assistantId?: string }>();
const { route, push, replace, replaceQuery, pickQuery } = useOptionalRouter();
const botQuery = (extra?: Record<string, string | undefined>) =>
  pickQuery(['assistantId', 'mode', 'step', 'returnRunId'], extra);

const bots = ref<Bot[]>([]),
  accounts = ref<Account[]>([]),
  assistants = ref<Assistant[]>([]),
  active = ref(''),
  editing = ref(false),
  loaded = ref(false),
  statusFilter = ref<'all' | 'on' | 'off'>('all'),
  modeFilter = ref<'all' | Bot['mode']>('all'),
  assistantFilter = ref('all'),
  runtime = ref(false),
  liveSend = ref(false);
const chats = ref<(Peer & { group: boolean; name: string; count: number })[]>([]),
  showPending = ref(false),
  showTry = ref(false);
const trial = ref({
    accountId: '',
    threadId: '',
    group: false,
    mentioned: false,
    assumeAllowed: false,
    now: '',
    text: '',
  }),
  result = ref<Run | null>(null);
const selected = computed(() => bots.value.find((b) => b.id === active.value)),
  bound = computed(() => accounts.value.filter((a) => selected.value?.accountIds.includes(a.id)));
const search = ref('');
const panel = ref<HTMLElement>();
let previousBot = '';
const normalize = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');
const scopedBots = computed(() =>
  bots.value.filter((b) => !props.assistantId || b.assistantId === props.assistantId),
);
const botFacetBase = computed(() => {
  const query = normalize(search.value.trim());
  return scopedBots.value.filter((b) => {
    if (modeFilter.value !== 'all' && b.mode !== modeFilter.value) return false;
    if (assistantFilter.value !== 'all' && b.assistantId !== assistantFilter.value) return false;
    if (!query) return true;
    const assistantName = assistants.value.find((a) => a.id === b.assistantId)?.name || '';
    return normalize([b.name, assistantName, ...channelsOf(b).map((a) => a.name)].join(' ')).includes(query);
  });
});
const botCounts = computed(() => ({
  all: botFacetBase.value.length,
  on: botFacetBase.value.filter((b) => b.enabled).length,
  off: botFacetBase.value.filter((b) => !b.enabled).length,
}));
const filteredBots = computed(() =>
  botFacetBase.value.filter((b) =>
    statusFilter.value === 'all' ? true : statusFilter.value === 'on' ? b.enabled : !b.enabled,
  ),
);
const hasBotFilter = computed(() =>
  Boolean(search.value.trim() || statusFilter.value !== 'all' || modeFilter.value !== 'all' || assistantFilter.value !== 'all'),
);
function resetBotFilters() {
  search.value = '';
  statusFilter.value = 'all';
  modeFilter.value = 'all';
  assistantFilter.value = 'all';
}

const routeTargetId = computed(() => {
  const param = route?.params.id;
  if (typeof param === 'string' && param) return param;
  return props.id || props.botId || '';
});
const wizardStep = computed<1 | 2>(() => {
  const s = route?.query.step;
  if (s === '1') return 1;
  if (s === '2') return 2;
  return selected.value ? 2 : 1;
});

const selectedAssistant = computed(() => assistants.value.find((a) => a.id === selected.value?.assistantId));
const audienceNames = {
  all: 'Mọi cuộc chat trên kênh',
  nhom: 'Mọi tin riêng và nhóm được chọn',
  chon: 'Chỉ người và nhóm được chọn',
};
const { busy, error, notice, run } = useOperation();
function channelsOf(bot: Bot) {
  return accounts.value.filter((a) => bot.accountIds.includes(a.id));
}
function audienceOf(bot: Bot) {
  return bot.config.automateGroups ? 'Tự động hóa tất cả' : audienceNames[bot.config.audience];
}
async function focusPanel(target = '.bot-overview-title') {
  await nextTick();
  const element = panel.value?.querySelector<HTMLElement>(target);
  element?.focus({ preventScroll: true });
  element?.scrollIntoView?.({ block: 'start' });
}
function openEditor() {
  error.value = notice.value = '';
  editing.value = true;
  if (active.value) {
    replaceQuery({ mode: 'edit', step: String(wizardStep.value), botId: undefined }, ['assistantId', 'mode', 'step', 'returnRunId']);
  }
  void focusPanel('.bot-editor-heading h2');
}
function onWizardStep(nextStep: 1 | 2) {
  if (!editing.value) return;
  replaceQuery({ mode: active.value ? 'edit' : undefined, step: String(nextStep) }, ['assistantId', 'mode', 'step', 'returnRunId']);
}
function create() {
  previousBot = active.value;
  choose('');
  editing.value = true;
  push('/assistants/bots/new', botQuery({ botId: undefined, mode: undefined, step: '1' }));
  void focusPanel('.bot-editor-heading h2');
}
function cancelEdit() {
  if (!active.value && previousBot) {
    choose(previousBot);
    previousBot = '';
    editing.value = false;
    push('/assistants/bots/' + encodeURIComponent(active.value), botQuery({ mode: undefined, step: undefined, botId: undefined }));
    void focusPanel('.bot-overview-title');
    return;
  }
  previousBot = '';
  editing.value = false;
  if (!active.value) {
    push('/assistants/bots', botQuery({ mode: undefined, step: undefined, botId: undefined }));
  } else {
    replaceQuery({ mode: undefined, step: undefined, botId: undefined }, ['assistantId', 'mode', 'step', 'returnRunId']);
  }
  void focusPanel(selected.value ? '.bot-overview-title' : '.bot-overview-empty');
}
function selectBot(id: string) {
  choose(id);
  push('/assistants/bots/' + encodeURIComponent(id), botQuery({ botId: undefined, mode: undefined, step: undefined }));
  void focusPanel();
}
function backToList() {
  choose('');
  previousBot = '';
  push('/assistants/bots', botQuery({ botId: undefined, mode: undefined, step: undefined }));
}
function toggleTry() {
  showTry.value = !showTry.value;
  replaceQuery({ mode: showTry.value ? 'test' : undefined }, ['assistantId', 'mode', 'step', 'returnRunId']);
  if (showTry.value) void focusPanel('#bot-simulation');
}
const url = (id: string) => chatbot + '/bots/' + pathId(id);
async function load() {
  const [b, a, s] = await Promise.all([
    api.get(chatbot + '/bots'),
    api.get(chatbot + '/accounts'),
    items<Assistant>('/assistants'),
  ]);
  bots.value = b.data.bots;
  accounts.value = a.data.accounts;
  runtime.value = a.data.runtimeEnabled;
  liveSend.value = a.data.liveSendEnabled;
  assistants.value = s;
}
function choose(id: string) {
  active.value = id;
  editing.value = showPending.value = showTry.value = false;
  result.value = null;
  chats.value = [];
  error.value = notice.value = '';
  trial.value = {
    accountId: bound.value[0]?.id || '',
    threadId: '',
    group: false,
    mentioned: false,
    assumeAllowed: false,
    now: '',
    text: '',
  };
}
function syncFromRoute() {
  if (!loaded.value) return;
  const target = routeTargetId.value;
  if (!target) {
    if (active.value || editing.value) choose('');
    return;
  }
  if (target === 'new') {
    if (!editing.value || active.value) {
      choose('');
      editing.value = true;
    }
    return;
  }
  const found = bots.value.find((b) => b.id === target);
  if (found) {
    if (active.value !== found.id) choose(found.id);
    const mode = route?.query.mode;
    editing.value = mode === 'edit';
    showTry.value = mode === 'test';
  }
}
watch([routeTargetId, () => route?.query.mode], syncFromRoute);

onMounted(() =>
  run(async () => {
    await load();
    loaded.value = true;
    syncFromRoute();
  }),
);
async function saved(bot: Bot) {
  await run(async () => {
    await load();
    previousBot = '';
    choose(bot.id);
    replace('/assistants/bots/' + encodeURIComponent(bot.id), botQuery({ botId: undefined, mode: undefined, step: undefined }));
    notice.value = 'Đã lưu cấu hình bot.';
    await focusPanel();
  });
}
function lifecycle(action: 'enable' | 'disable' | 'archive') {
  const b = selected.value;
  if (!b) return;
  if (action === 'archive' && !window.confirm('Lưu trữ ' + b.name + ' và giải phóng các tài khoản?')) return;
  void run(async () => {
    const body = { expectedRevision: b.revision };
    if (action === 'archive') await api.delete(url(b.id), { data: body });
    else await api.post(url(b.id) + '/' + action, body);
    await load();
    if (action === 'archive') {
      choose('');
      replace('/assistants/bots', botQuery({ botId: undefined, mode: undefined, step: undefined }));
    } else {
      choose(b.id);
    }
    notice.value =
      action === 'archive' ? 'Đã lưu trữ bot.' : action === 'enable' ? 'Đã bật bot.' : 'Đã tắt bot.';
  });
}
function pending() {
  const b = selected.value;
  if (!b) return;
  void run(async () => {
    showPending.value = true;
    chats.value = (await api.get(url(b.id) + '/pending')).data.chats;
  });
}
function allow(p: Peer & { group: boolean }) {
  const b = selected.value;
  if (!b) return;
  void run(async () => {
    const key = p.group ? 'groups' : 'people';
    const config = { ...b.config, [key]: [...b.config[key], { accountId: p.accountId, chatId: p.chatId }] };
    await api.patch(url(b.id), { expectedRevision: b.revision, config });
    await load();
    notice.value = 'Đã cho phép hội thoại từ tin nhắn tiếp theo.';
  });
}
function allowed(p: Peer & { group: boolean }) {
  return selected.value?.config[p.group ? 'groups' : 'people'].some(
    (e) => e.accountId === p.accountId && e.chatId === p.chatId,
  );
}
function simulate() {
  const b = selected.value;
  if (!b) return;
  void run(async () => {
    result.value = null;
    const t = trial.value;
    result.value = (
      await api.post<Run>(
        url(b.id) + '/try',
        { ...t, threadId: t.threadId || undefined, now: t.now ? new Date(t.now).toISOString() : undefined },
        { timeout: 120000 },
      )
    ).data;
  });
}
const quota = ref<{ botDaily: number; botUsed: number; maxDaily: number; usedToday: number } | null>(null),
  botDaily = ref(0);
function loadQuota(event: Event) {
  if (!(event.target as HTMLDetailsElement).open) return;
  void run(async () => {
    quota.value = (await api.get(chatbot + '/quota')).data;
    botDaily.value = quota.value!.botDaily;
  });
}
function saveQuota() {
  void run(async () => {
    quota.value = (await api.put(chatbot + '/quota', { botDaily: botDaily.value })).data;
    notice.value = 'Đã cập nhật hạn mức của tổ chức.';
  });
}
const history = (b: Bot) => ({ path: '/assistants/history', query: { botId: b.id } });
const historySync = useZaloHistorySync(operation => {
  if (selected.value?.accountIds.includes(operation.accountId)) notice.value = describeHistoryOperation(operation);
});
function sync(id: string) {
  if (!selected.value?.accountIds.includes(id)) return;
  void run(async () => {
    await historySync.start(id);
  });
}
</script>
<template>
  <!-- Directory Grid View -->
  <div v-if="!selected && !editing" class="cb-directory-shell">
    <header class="cb-page-toolbar">
      <div class="cb-page-toolbar-title">
        <h2>Bot trực</h2>
        <span class="cb-badge">{{ filteredBots.length }} bot</span>
      </div>
      <div class="cb-page-toolbar-actions">
        <button type="button" class="primary bot-icon-button" :disabled="busy" @click="create">
          <Plus :size="16" aria-hidden="true" /> Tạo bot
        </button>
      </div>
    </header>

    <div class="cb-toolbar-filters">
      <div class="cb-search-field">
        <Search :size="15" aria-hidden="true" />
        <input v-model="search" type="search" placeholder="Tên bot, trợ lý hoặc nick Zalo..." aria-label="Tìm bot" />
        <button
          v-if="search"
          type="button"
          class="cb-search-clear"
          aria-label="Xóa từ khóa tìm bot"
          @click="search = ''"
        >
          <X :size="13" aria-hidden="true" />
        </button>
      </div>
      <div class="cb-filter-group">
        <select v-model="modeFilter" class="cb-filter-select" aria-label="Lọc chế độ bot">
          <option value="all">Mọi chế độ</option>
          <option v-for="(label, key) in modes" :key="key" :value="key">{{ label }}</option>
        </select>
        <select
          v-if="assistants.length > 1 && !assistantId"
          v-model="assistantFilter"
          class="cb-filter-select"
          aria-label="Lọc theo trợ lý"
        >
          <option value="all">Mọi trợ lý</option>
          <option v-for="a in assistants" :key="a.id" :value="a.id">{{ a.name }}</option>
        </select>
      </div>
      <div class="cb-filter-pills" role="group" aria-label="Lọc trạng thái bot">
        <button
          v-for="[key, label, count] in [
            ['all', 'Tất cả', botCounts.all],
            ['on', 'Đang bật', botCounts.on],
            ['off', 'Đang tắt', botCounts.off],
          ] as const"
          :key="key"
          type="button"
          class="cb-filter-pill"
          :class="{ 'is-active': statusFilter === key }"
          @click="statusFilter = key"
        >
          {{ label }}<span class="cb-pill-count">{{ count }}</span>
        </button>
      </div>
      <button
        v-if="hasBotFilter"
        type="button"
        class="cb-btn-ghost cb-btn-sm cb-filter-reset"
        @click="resetBotFilters"
      >
        Xóa lọc
      </button>
    </div>

    <details class="cb-disclosure cb-subpanel" @toggle="loadQuota">
      <summary>Hạn mức AI của tổ chức</summary>
      <form v-if="quota" class="cb-fields" @submit.prevent="saveQuota">
        <p class="cb-muted">
          Bot đã dùng {{ quota.botUsed }} / {{ quota.botDaily }} lượt. Cả tổ chức đã dùng
          {{ quota.usedToday }} / {{ quota.maxDaily }} lượt.
        </p>
        <div class="cb-grid">
          <label>
            Hạn mức bot mỗi ngày
            <input type="number" v-model.number="botDaily" required min="0" :max="quota.maxDaily" />
          </label>
        </div>
        <div><button class="primary" :disabled="busy">Lưu hạn mức</button></div>
      </form>
    </details>

    <OperationStatus :busy :error :notice />

    <div v-if="filteredBots.length" class="cb-list cb-entity-grid" aria-label="Danh sách bot">
      <button
        v-for="b in filteredBots"
        :key="b.id"
        type="button"
        class="cb-entity-card"
        :disabled="busy"
        @click="selectBot(b.id)"
      >
        <div class="cb-entity-top">
          <div class="cb-entity-identity">
            <span class="cb-entity-icon"><BotIcon :size="19" aria-hidden="true" /></span>
            <span class="cb-entity-title">
              <strong>{{ b.name }}</strong>
              <span class="cb-entity-sub">
                {{
                  channelsOf(b)
                    .map((a) => a.name)
                    .join(' · ') || 'Chưa gắn tài khoản Zalo'
                }}
              </span>
            </span>
          </div>
          <span class="bot-state" :class="{ 'is-on': b.enabled }">{{ b.enabled ? 'Đang bật' : 'Đang tắt' }}</span>
        </div>
        <div class="cb-entity-meta">
          <span>{{ modes[b.mode] }}</span>
          <span>{{ assistants.find((a) => a.id === b.assistantId)?.name || 'Trợ lý' }} →</span>
        </div>
      </button>
    </div>

    <div v-else-if="!busy" class="cb-empty-state">
      <span class="bot-heading-icon"><BotIcon :size="22" aria-hidden="true" /></span>
      <p class="cb-muted">
        {{ scopedBots.length ? 'Không tìm thấy bot phù hợp.' : 'Chưa có bot trực. Tạo bot để gắn trợ lý với nick Zalo.' }}
      </p>
      <button v-if="!scopedBots.length" type="button" class="primary bot-icon-button" @click="create">
        <Plus :size="16" aria-hidden="true" /> Tạo bot
      </button>
    </div>
  </div>

  <!-- Detail / Wizard View -->
  <div v-else ref="panel" class="cb-detail-shell">
    <header v-if="!editing" class="cb-detail-bar">
      <div class="cb-detail-bar-left">
        <button type="button" class="cb-btn-sm" @click="backToList">← Danh sách bot</button>
        <h2>{{ selected?.name }}</h2>
        <span v-if="selected" class="bot-state" :class="{ 'is-on': selected.enabled }">
          {{ selected.enabled ? 'Đang bật' : 'Đang tắt' }}
        </span>
      </div>
    </header>

    <OperationStatus :busy :error :notice />

    <BotWizard
      v-if="editing"
      :key="active || 'new'"
      :bot="selected"
      :accounts
      :assistants
      :initial-step="wizardStep"
      @step-change="onWizardStep"
      @saved="saved"
      @cancel="cancelEdit"
    />

    <template v-else-if="selected">
      <section class="cb-card bot-overview">
        <header class="bot-overview-head">
          <div class="bot-overview-identity">
            <span class="bot-heading-icon"><BotIcon :size="22" aria-hidden="true" /></span>
            <div>
              <h2 class="bot-overview-title" tabindex="-1">{{ selected.name }}</h2>
              <p>{{ selectedAssistant?.name || 'Trợ lý chưa khả dụng' }}</p>
            </div>
          </div>
          <span class="bot-state" :class="{ 'is-on': selected.enabled }">
            {{ selected.enabled ? 'Đang bật' : 'Đang tắt' }}
          </span>
        </header>
        <div class="bot-overview-actions">
          <button type="button" class="primary bot-icon-button" :disabled="busy" @click="openEditor()">
            <Pencil :size="16" aria-hidden="true" /> Sửa bot
          </button>
          <button
            type="button"
            class="bot-icon-button"
            :disabled="busy"
            :aria-expanded="showTry"
            @click="toggleTry"
          >
            <Play :size="16" aria-hidden="true" /> Thử bot
          </button>
          <RouterLink class="cb-btn bot-icon-button" :to="history(selected)">
            <History :size="16" aria-hidden="true" /> Lịch sử
          </RouterLink>
          <button
            type="button"
            class="bot-lifecycle-button"
            :disabled="busy"
            @click="lifecycle(selected.enabled ? 'disable' : 'enable')"
          >
            {{ selected.enabled ? 'Tắt bot' : 'Bật bot' }}
          </button>
        </div>
        <div v-if="!runtime || !liveSend" class="bot-runtime-notice">
          {{ !runtime ? 'Máy chủ đang tắt xử lý tin mới.' : 'Máy chủ đang tắt gửi Zalo.' }}
        </div>
        <dl class="bot-overview-details">
          <div>
            <dt>Tài khoản Zalo</dt>
            <dd v-if="!bound.length">Chưa có tài khoản khả dụng</dd>
            <dd v-for="a in bound" :key="a.id">
              {{ a.name }}
              <small>{{
                a.status === 'connected'
                  ? 'Đã kết nối'
                  : a.status === 'disconnected'
                    ? 'Mất kết nối'
                    : 'Chờ xác minh'
              }}</small>
            </dd>
          </div>
          <div>
            <dt>Chế độ Inbox</dt>
            <dd>{{ modes[selected.mode] }}</dd>
          </div>
          <div>
            <dt>Bot trả lời ai</dt>
            <dd>{{ audienceOf(selected) }}</dd>
            <dd v-if="selected.config.audience !== 'all'" class="bot-overview-note">
              {{ selected.config.audience === 'chon' ? selected.config.people.length + ' người · ' : ''
              }}{{ selected.config.groups.length }} nhóm được chọn
            </dd>
          </div>
        </dl>
        <section class="bot-document-summary" aria-label="Trợ lý phụ trách">
          <span class="bot-heading-icon"><FileText :size="18" aria-hidden="true" /></span>
          <div>
            <h3>Trợ lý phụ trách</h3>
            <p class="cb-muted">Quản lý tài liệu, quyền và công cụ của {{ selectedAssistant?.name || 'trợ lý' }}.</p>
          </div>
          <RouterLink
            class="bot-inline-link"
            :to="{ path: '/assistants/profiles/' + encodeURIComponent(selected.assistantId), query: { botId: selected.id } }"
          >Mở cấu hình trợ lý</RouterLink>
        </section>
      </section>

      <form
        v-if="showTry"
        id="bot-simulation"
        class="cb-card cb-fields"
        tabindex="-1"
        @submit.prevent="simulate"
      >
        <h3>Thử bot</h3>
        <p class="cb-muted">Kết quả được lưu trong lịch sử mô phỏng.</p>
        <div class="cb-grid">
          <label>
            Tài khoản
            <select required v-model="trial.accountId">
              <option v-for="a in bound" :key="a.id" :value="a.id">{{ a.name }}</option>
            </select>
          </label>
          <label>
            ID hội thoại CRM (tùy chọn)
            <input v-model.trim="trial.threadId" />
          </label>
          <label>
            Thời điểm giả định
            <input type="datetime-local" v-model="trial.now" />
          </label>
        </div>
        <label class="cb-check">
          <input type="checkbox" v-model="trial.group" />
          Hội thoại nhóm
        </label>
        <label v-if="trial.group" class="cb-check">
          <input type="checkbox" v-model="trial.mentioned" />
          Nhắc đích danh bot
        </label>
        <label class="cb-check">
          <input type="checkbox" v-model="trial.assumeAllowed" />
          Giả định hội thoại nằm trong phạm vi cho phép
        </label>
        <label>
          Tin khách
          <textarea v-model.trim="trial.text" rows="3" required />
        </label>
        <div><button class="primary" :disabled="busy">Chạy mô phỏng</button></div>
        <RunEvidence v-if="result" :run="result" />
      </form>

      <details class="cb-card bot-operations">
        <summary><Settings2 :size="16" aria-hidden="true" /> Vận hành bot</summary>
        <div class="cb-stack">
          <div class="cb-row">
            <button type="button" :disabled="busy" @click="pending">Hội thoại chờ cho phép</button>
            <button type="button" class="cb-btn-danger" :disabled="busy" @click="lifecycle('archive')">
              Lưu trữ bot
            </button>
          </div>
          <section v-if="showPending" class="cb-stack">
            <h3>Chờ cho phép</h3>
            <p v-if="!chats.length" class="cb-muted">Chưa có hội thoại chờ.</p>
            <div v-for="p in chats" :key="p.accountId + '/' + p.chatId" class="cb-row">
              <span>
                {{ p.name || p.chatId }} · {{ bound.find((a) => a.id === p.accountId)?.name }} ·
                {{
                  p.group
                    ? p.count
                      ? 'Đã gọi bot ' + p.count + ' lần'
                      : 'Nhóm mới xuất hiện'
                    : 'Tin riêng'
                }}
              </span>
              <button :disabled="busy || allowed(p)" @click="allow(p)">
                {{ allowed(p) ? 'Đã cho phép' : 'Cho phép' }}
              </button>
            </div>
          </section>

          <div v-for="a in bound" :key="a.id" class="cb-stack cb-subcard">
            <small>{{ a.name }}</small>
            <AssistanceQueue :account-id="a.id" />
          </div>
          <details class="cb-disclosure">
            <summary>Nhập tin cũ theo tài khoản</summary>
            <div class="cb-actions">
              <button v-for="a in bound" :key="a.id" type="button" :disabled="busy" @click="sync(a.id)">
                Nhập tin cũ · {{ a.name }}
              </button>
            </div>
          </details>
        </div>
      </details>
    </template>
  </div>
</template>
