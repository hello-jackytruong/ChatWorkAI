<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { Search, X, Zap } from 'lucide-vue-next';
import { api } from '@/api/index';
import { catalogItems as items, chatbot, pathId, useOperation, type Skill } from '@/api/chatbot';
import { useOptionalRouter } from '@/composables/use-optional-router';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';

const props = defineProps<{ id?: string }>();
const { route, push, replace, pickQuery } = useOptionalRouter();
const skillQuery = () => pickQuery(['returnRunId']);

const rows = ref<Skill[]>([]),
  query = ref(''),
  statusFilter = ref<'all' | 'enabled' | 'disabled'>('all'),
  selected = ref<Skill | null>(null),
  creating = ref(false),
  loaded = ref(false);
const blank = () => ({ name: '', description: '', instructions: '', enabled: true });
const form = ref(blank());
const normalizeText = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');
const skillSearchBase = computed(() => {
  const q = normalizeText(query.value.trim());
  if (!q) return rows.value;
  return rows.value.filter((s) =>
    normalizeText([s.name, s.description, s.instructions].filter(Boolean).join(' ')).includes(q),
  );
});
const skillCounts = computed(() => ({
  all: skillSearchBase.value.length,
  enabled: skillSearchBase.value.filter((s) => s.enabled).length,
  disabled: skillSearchBase.value.filter((s) => !s.enabled).length,
}));
const filtered = computed(() =>
  skillSearchBase.value.filter((s) =>
    statusFilter.value === 'all' ? true : statusFilter.value === 'enabled' ? s.enabled : !s.enabled,
  ),
);
const hasSkillFilter = computed(() => Boolean(query.value.trim() || statusFilter.value !== 'all'));
function resetSkillFilters() {
  query.value = '';
  statusFilter.value = 'all';
}
const { run, busy, error, notice } = useOperation();

const routeTargetId = computed(() => {
  const param = route?.params.id;
  if (typeof param === 'string' && param) return param;
  return props.id || '';
});

function applyForm(s?: Skill) {
  selected.value = s || null;
  creating.value = true;
  error.value = notice.value = '';
  form.value = s
    ? { name: s.name, description: s.description, instructions: s.instructions, enabled: s.enabled }
    : blank();
}

function edit(s?: Skill) {
  applyForm(s);
  if (s) push('/assistants/skills/' + encodeURIComponent(s.id), skillQuery());
  else push('/assistants/skills/new', skillQuery());
}

function backToList() {
  selected.value = null;
  creating.value = false;
  error.value = notice.value = '';
  push('/assistants/skills', skillQuery());
}

function syncFromRoute() {
  if (!loaded.value) return;
  const target = routeTargetId.value;
  if (!target) {
    selected.value = null;
    creating.value = false;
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
  rows.value = await items<Skill>('/skills');
}
onMounted(() =>
  run(async () => {
    await load();
    loaded.value = true;
    syncFromRoute();
  }),
);
function save() {
  void run(async () => {
    const s = selected.value;
    const res = s
      ? await api.put<Skill>(chatbot + '/skills/' + pathId(s.id), { ...form.value, expectedRevision: s.revision })
      : await api.post<Skill>(chatbot + '/skills', form.value);
    const savedId = res.data?.id || s?.id;
    await load();
    const updated = savedId ? rows.value.find((row) => row.id === savedId) : undefined;
    applyForm(updated);
    if (!s && savedId) replace('/assistants/skills/' + encodeURIComponent(savedId), skillQuery());
    notice.value = 'Đã lưu kỹ năng.';
  });
}
</script>
<template>
  <!-- Directory Grid View -->
  <div v-if="!creating" class="cb-directory-shell">
    <header class="cb-page-toolbar">
      <div class="cb-page-toolbar-title">
        <h2>Thư viện kỹ năng</h2>
        <span class="cb-badge">{{ filtered.length }} kỹ năng</span>
      </div>
      <div class="cb-page-toolbar-actions">
        <button type="button" class="primary" @click="edit()">+ Thêm mới</button>
      </div>
    </header>

    <div class="cb-toolbar-filters">
      <div class="cb-search-field">
        <Search :size="15" aria-hidden="true" />
        <input
          v-model="query"
          type="search"
          aria-label="Lọc kỹ năng"
          placeholder="Tìm theo tên hoặc nội dung kỹ năng..."
        />
        <button
          v-if="query"
          type="button"
          class="cb-search-clear"
          aria-label="Xóa từ khóa tìm kỹ năng"
          @click="query = ''"
        >
          <X :size="13" aria-hidden="true" />
        </button>
      </div>
      <div class="cb-filter-pills" role="group" aria-label="Lọc trạng thái kỹ năng">
        <button
          v-for="[key, label, count] in [
            ['all', 'Tất cả', skillCounts.all],
            ['enabled', 'Đang bật', skillCounts.enabled],
            ['disabled', 'Đã tắt', skillCounts.disabled],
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
        v-if="hasSkillFilter"
        type="button"
        class="cb-btn-ghost cb-btn-sm cb-filter-reset"
        @click="resetSkillFilters"
      >
        Xóa lọc
      </button>
    </div>

    <OperationStatus :error :busy :notice />

    <div v-if="filtered.length" class="cb-list cb-entity-grid">
      <button
        v-for="s in filtered"
        :key="s.id"
        type="button"
        class="cb-entity-card"
        @click="edit(s)"
      >
        <div class="cb-entity-top">
          <div class="cb-entity-identity">
            <span class="cb-entity-icon">
              <Zap :size="18" aria-hidden="true" />
            </span>
            <span class="cb-entity-title">
              <strong>{{ s.name }}</strong>
              <span class="cb-entity-sub">{{ s.description || s.instructions }}</span>
            </span>
          </div>
          <span class="cb-badge" :class="s.enabled ? 'cb-badge--ok' : 'cb-badge--off'">
            {{ s.enabled ? 'Đang bật' : 'Đã tắt' }}
          </span>
        </div>
        <div class="cb-entity-meta">
          <span>Phiên bản v{{ s.revision }}</span>
          <span>Mở chi tiết →</span>
        </div>
      </button>
    </div>

    <div v-else-if="!busy" class="cb-empty-state">
      <p class="cb-muted">Chưa có kỹ năng phù hợp.</p>
      <button type="button" class="primary" @click="edit()">+ Thêm kỹ năng</button>
    </div>
  </div>

  <!-- Detail Form View -->
  <div v-else class="cb-detail-shell cb-detail-shell--narrow">
    <header class="cb-detail-bar">
      <div class="cb-detail-bar-left">
        <button type="button" class="cb-btn-sm" @click="backToList">← Thư viện kỹ năng</button>
        <h2>{{ selected ? selected.name : 'Tạo kỹ năng mới' }}</h2>
        <span v-if="selected" class="cb-badge cb-badge--accent">v{{ selected.revision }}</span>
        <span v-if="selected" class="cb-badge" :class="selected.enabled ? 'cb-badge--ok' : 'cb-badge--off'">
          {{ selected.enabled ? 'Đang bật' : 'Đã tắt' }}
        </span>
      </div>
    </header>

    <form class="cb-card cb-fields" @submit.prevent="save">
      <OperationStatus :error :busy :notice />
      <label>
        Tên kỹ năng
        <input required v-model.trim="form.name" />
      </label>
      <label>
        Mô tả
        <input v-model.trim="form.description" />
      </label>
      <label>
        Hướng dẫn thực hiện
        <textarea v-model="form.instructions" required rows="10" />
      </label>
      <label class="cb-check">
        <input v-model="form.enabled" type="checkbox" />
        Bật kỹ năng
      </label>
      <div class="cb-actions">
        <button class="primary" :disabled="busy">Lưu kỹ năng</button>
      </div>
    </form>
  </div>
</template>
