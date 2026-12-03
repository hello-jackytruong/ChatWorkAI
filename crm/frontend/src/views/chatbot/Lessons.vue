<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { BookOpen, Search, X } from 'lucide-vue-next';
import { api } from '@/api/index';
import { chatbot, catalogItems as items, pathId, useOperation, stateNames, type Lesson } from '@/api/chatbot';
import { takeChatbotText } from '@/composables/chatbot-draft-transfer';
import { useOptionalRouter } from '@/composables/use-optional-router';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';
import KnowledgeScope from '@/components/chatbot/KnowledgeScope.vue';
const props = defineProps<{
  id?: string;
  assistantId?: string;
  accountId?: string;
  threadId?: string;
  runId?: string;
  draftId?: string;
}>();
const { route, push, replace, pickQuery } = useOptionalRouter();
const lessonQuery = (extra?: Record<string, string | undefined>) =>
  pickQuery(['assistantId', 'returnRunId'], extra);
const scopeAssistantId = computed(() =>
  (typeof route?.query.assistantId === 'string' && route.query.assistantId) || props.assistantId || '',
);
const selected = ref<Lesson | null>(null),
  creating = ref(false),
  loaded = ref(false),
  query = ref(''),
  stateFilter = ref<'all' | 'published' | 'draft' | 'revoked'>('all'),
  kindFilter = ref<'all' | Lesson['kind']>('all'),
  rows = ref<Lesson[]>([]);
const kinds = { fact: 'Kiến thức nghiệp vụ', method: 'Phương pháp', policy: 'Quy tắc nói / im' };
const blank = () => ({
  kind: 'fact' as Lesson['kind'],
  text: '',
  assistantId: props.assistantId || '',
  accountId: props.accountId || '',
  threadId: props.threadId || '',
  runId: props.runId || '',
  draftId: props.draftId || '',
});
const reviewed = ref(false),
  wider = ref(false);
const form = ref(blank()),
  { busy, error, notice, run } = useOperation();

const normalizeText = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');

const lessonFacetBase = computed(() => {
  const q = normalizeText(query.value.trim());
  return rows.value.filter((l) => {
    if (kindFilter.value !== 'all' && l.kind !== kindFilter.value) return false;
    return !q || normalizeText(l.text).includes(q);
  });
});

const lessonCounts = computed(() => ({
  all: lessonFacetBase.value.length,
  published: lessonFacetBase.value.filter((l) => l.state === 'published').length,
  draft: lessonFacetBase.value.filter((l) => l.state === 'draft').length,
  revoked: lessonFacetBase.value.filter((l) => l.state === 'revoked').length,
}));

const filteredRows = computed(() =>
  lessonFacetBase.value.filter((l) => (stateFilter.value === 'all' ? true : l.state === stateFilter.value)),
);

const hasLessonFilter = computed(() =>
  Boolean(query.value.trim() || stateFilter.value !== 'all' || kindFilter.value !== 'all'),
);
function resetLessonFilters() {
  query.value = '';
  stateFilter.value = 'all';
  kindFilter.value = 'all';
}

const routeTargetId = computed(() => {
  const param = route?.params.id;
  if (typeof param === 'string' && param) return param;
  return props.id || '';
});

function applyForm(l?: Lesson) {
  selected.value = l || null;
  creating.value = true;
  reviewed.value = wider.value = false;
  error.value = notice.value = '';
  form.value = l
    ? {
        kind: l.kind,
        text: l.text,
        assistantId: l.assistantId || '',
        accountId: l.accountId || '',
        threadId: l.threadId || '',
        runId: l.runId || '',
        draftId: l.draftId || '',
      }
    : blank();
}
function edit(l?: Lesson) {
  applyForm(l);
  if (l) push('/assistants/lessons/' + encodeURIComponent(l.id), lessonQuery());
  else push('/assistants/lessons/new', lessonQuery());
}
function backToList() {
  selected.value = null;
  creating.value = false;
  error.value = notice.value = '';
  push('/assistants/lessons', lessonQuery());
}
function clearScope() {
  push('/assistants/lessons', lessonQuery({ assistantId: undefined }));
}
function syncFromRoute() {
  if (!loaded.value) return;
  const target = routeTargetId.value;
  if (!target) {
    if (!props.runId && !props.draftId) {
      selected.value = null;
      creating.value = false;
    }
    return;
  }
  if (target === 'new') {
    if (!creating.value || selected.value) applyForm();
    return;
  }
  const found = rows.value.find((item) => item.id === target);
  if (found && (selected.value?.id !== found.id || !creating.value)) applyForm(found);
}
watch(routeTargetId, syncFromRoute);

async function load() {
  rows.value = await items<Lesson>(
    '/lessons',
    scopeAssistantId.value ? { assistantId: scopeAssistantId.value } : undefined,
  );
}
watch(scopeAssistantId, () => {
  if (loaded.value) void run(load);
});
onMounted(() =>
  run(async () => {
    await load();
    loaded.value = true;
    syncFromRoute();
    if (props.runId) {
      creating.value = true;
      const r = (await api.get(chatbot + '/runs/' + pathId(props.runId))).data;
      form.value.assistantId = r.assistantId || '';
      form.value.accountId = r.accountId || '';
      form.value.threadId = r.threadId || '';
    }
    if (props.draftId && props.threadId) {
      creating.value = true;
      const { data } = await api.get(chatbot + '/threads/' + pathId(props.threadId) + '/drafts');
      const d = data.drafts.find((d: { id: string }) => d.id === props.draftId);
      if (d) form.value.text = takeChatbotText('lesson', props.draftId) ?? d.text;
    }
  }),
);
const base = chatbot + '/lessons';
function save() {
  void run(async () => {
    const s = selected.value;
    const { kind, text, runId, draftId, assistantId, accountId, threadId } = form.value;
    const explicitScope = !runId || (wider.value && reviewed.value);
    const data = {
      kind,
      text,
      ...(runId && { runId }),
      ...(draftId && { draftId }),
      ...(explicitScope && {
        assistantId: assistantId || null,
        accountId: accountId || null,
        threadId: threadId || null,
      }),
      ...(runId && explicitScope && { reviewedForSharing: true }),
    };
    const result = s
      ? await api.put(base + '/' + pathId(s.id), { ...data, expectedRevision: s.revision })
      : await api.post(base, data);
    applyForm(result.data);
    await load();
    if (!s && result.data?.id) replace('/assistants/lessons/' + encodeURIComponent(result.data.id), lessonQuery());
    notice.value = 'Đã lưu bài học để duyệt.';
  });
}
function lifecycle(op: 'publish' | 'revoke') {
  const s = selected.value;
  if (!s) return;
  if (op === 'revoke' && !window.confirm('Thu hồi bài học này?')) return;
  void run(async () => {
    const { data } = await api.post(base + '/' + pathId(s.id) + '/' + op, { expectedRevision: s.revision });
    applyForm(data);
    await load();
    notice.value = op === 'publish' ? 'Đã duyệt bài học.' : 'Đã thu hồi bài học.';
  });
}
</script>
<template>
  <!-- Directory Grid View -->
  <div v-if="!creating" class="cb-directory-shell">
    <header class="cb-page-toolbar">
      <div class="cb-page-toolbar-title">
        <h2>Bài học đã lưu</h2>
        <span class="cb-badge">{{ filteredRows.length }} bài học</span>
        <button v-if="scopeAssistantId" type="button" class="cb-btn-sm" @click="clearScope">
          Đang lọc theo trợ lý · Xem tất cả ✕
        </button>
      </div>
      <div class="cb-page-toolbar-actions">
        <button type="button" class="primary" @click="edit()">+ Thêm bài học</button>
      </div>
    </header>

    <div class="cb-toolbar-filters">
      <div class="cb-search-field">
        <Search :size="15" aria-hidden="true" />
        <input
          v-model="query"
          type="search"
          aria-label="Tìm bài học"
          placeholder="Tìm trong nội dung bài học..."
        />
        <button
          v-if="query"
          type="button"
          class="cb-search-clear"
          aria-label="Xóa từ khóa tìm bài học"
          @click="query = ''"
        >
          <X :size="13" aria-hidden="true" />
        </button>
      </div>
      <div class="cb-filter-group">
        <select v-model="kindFilter" class="cb-filter-select" aria-label="Lọc loại bài học">
          <option value="all">Mọi loại bài học</option>
          <option v-for="(label, key) in kinds" :key="key" :value="key">{{ label }}</option>
        </select>
      </div>
      <div class="cb-filter-pills" role="group" aria-label="Lọc trạng thái bài học">
        <button
          v-for="[key, label, count] in [
            ['all', 'Tất cả', lessonCounts.all],
            ['published', 'Đã duyệt', lessonCounts.published],
            ['draft', 'Bản nháp', lessonCounts.draft],
            ['revoked', 'Đã thu hồi', lessonCounts.revoked],
          ] as const"
          :key="key"
          type="button"
          class="cb-filter-pill"
          :class="{ 'is-active': stateFilter === key }"
          @click="stateFilter = key"
        >
          {{ label }}<span class="cb-pill-count">{{ count }}</span>
        </button>
      </div>
      <button
        v-if="hasLessonFilter"
        type="button"
        class="cb-btn-ghost cb-btn-sm cb-filter-reset"
        @click="resetLessonFilters"
      >
        Xóa lọc
      </button>
    </div>

    <OperationStatus :busy :error :notice />

    <div v-if="filteredRows.length" class="cb-list cb-entity-grid">
      <button
        v-for="l in filteredRows"
        :key="l.id"
        type="button"
        class="cb-entity-card"
        @click="edit(l)"
      >
        <div class="cb-entity-top">
          <div class="cb-entity-identity">
            <span class="cb-entity-icon">
              <BookOpen :size="18" aria-hidden="true" />
            </span>
            <span class="cb-entity-title">
              <strong>{{ l.text.slice(0, 110) }}</strong>
              <span class="cb-entity-sub">{{ kinds[l.kind] }}</span>
            </span>
          </div>
          <span
            class="cb-badge"
            :class="
              l.state === 'published'
                ? 'cb-badge--ok'
                : l.state === 'revoked'
                  ? 'cb-badge--off'
                  : 'cb-badge--warn'
            "
          >
            {{ stateNames[l.state] || l.state }}
          </span>
        </div>
        <div class="cb-entity-meta">
          <span>v{{ l.revision }}</span>
          <span>Mở chi tiết →</span>
        </div>
      </button>
    </div>

    <div v-else-if="!busy" class="cb-empty-state">
      <p class="cb-muted">Chưa có bài học phù hợp.</p>
      <button type="button" class="primary" @click="edit()">+ Thêm bài học</button>
    </div>
  </div>

  <!-- Detail Form View -->
  <div v-else class="cb-detail-shell cb-detail-shell--narrow">
    <header class="cb-detail-bar">
      <div class="cb-detail-bar-left">
        <button type="button" class="cb-btn-sm" @click="backToList">← Danh sách bài học</button>
        <h2>{{ selected ? 'Chi tiết bài học' : 'Soạn bài học mới' }}</h2>
        <span
          v-if="selected"
          class="cb-badge"
          :class="
            selected.state === 'published'
              ? 'cb-badge--ok'
              : selected.state === 'revoked'
                ? 'cb-badge--off'
                : 'cb-badge--warn'
          "
        >
          {{ stateNames[selected.state] || selected.state }} · v{{ selected.revision }}
        </span>
      </div>
    </header>

    <form class="cb-card cb-fields" @submit.prevent="save">
      <OperationStatus :busy :error :notice />
      <label>
        Loại bài học
        <select v-model="form.kind">
          <option v-for="(label, key) in kinds" :key="key" :value="key">{{ label }}</option>
        </select>
      </label>
      <label>
        Nội dung được phép chia sẻ
        <textarea rows="7" required v-model.trim="form.text" />
      </label>
      <p class="cb-muted">Kiểm tra thông tin cá nhân trong nội dung và chọn phạm vi trước khi duyệt.</p>
      <KnowledgeScope
        :disabled="!!form.runId && !wider"
        v-model:assistant-id="form.assistantId"
        v-model:account-id="form.accountId"
        v-model:thread-id="form.threadId"
      />
      <template v-if="form.runId">
        <label class="cb-check">
          <input type="checkbox" v-model="wider" />
          Chọn lại phạm vi so với lượt gốc
        </label>
        <label v-if="wider" class="cb-check">
          <input required type="checkbox" v-model="reviewed" />
          Tôi đã xem và loại thông tin cá nhân trước khi chia sẻ
        </label>
      </template>
      <div class="cb-grid">
        <label>
          ID lượt nguồn
          <input v-model.trim="form.runId" :disabled="!!selected" />
        </label>
        <label>
          ID bản nháp nguồn
          <input v-model.trim="form.draftId" :disabled="!!selected" />
        </label>
      </div>
      <div class="cb-actions">
        <button class="primary" :disabled="busy || (!!selected && selected.state !== 'draft')">
          Lưu bản nháp
        </button>
        <button
          v-if="selected?.state === 'draft'"
          type="button"
          :disabled="
            busy ||
            form.text !== selected.text ||
            form.kind !== selected.kind ||
            form.assistantId !== (selected.assistantId || '') ||
            form.accountId !== (selected.accountId || '') ||
            form.threadId !== (selected.threadId || '') ||
            form.runId !== (selected.runId || '') ||
            form.draftId !== (selected.draftId || '')
          "
          @click="lifecycle('publish')"
        >
          Duyệt bản đã lưu
        </button>
        <button
          v-if="selected && selected.state !== 'revoked'"
          type="button"
          class="cb-btn-danger"
          :disabled="busy"
          @click="lifecycle('revoke')"
        >
          Thu hồi
        </button>
      </div>
    </form>
  </div>
</template>
