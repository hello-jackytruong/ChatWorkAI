<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { FileText, Search, X } from 'lucide-vue-next';
import { api } from '@/api/index';
import {
  chatbot,
  pathId,
  catalogItems as items,
  useOperation,
  stateNames,
  type Source,
  type Chunk,
} from '@/api/chatbot';
import {
  formatChunkLocator,
  parseFrontmatterChunk,
  renderMarkdownHtml,
} from '@/composables/chatbot-markdown';
import { useOptionalRouter } from '@/composables/use-optional-router';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';
import KnowledgeScope from '@/components/chatbot/KnowledgeScope.vue';
const props = withDefaults(
  defineProps<{ id?: string; assistantId?: string; versionId?: string; chunkId?: string; canManage?: boolean }>(),
  { canManage: true },
);
const { route, push, replace, replaceQuery, pickQuery } = useOptionalRouter();
const docQuery = (extra?: Record<string, string | undefined>) =>
  pickQuery(['assistantId', 'versionId', 'mode', 'chunkId', 'returnRunId'], extra);
const scopeAssistantId = computed(() =>
  (typeof route?.query.assistantId === 'string' ? route.query.assistantId : '') || props.assistantId || '',
);
const rows = ref<Source[]>([]),
  versions = ref<Source[]>([]),
  selected = ref<Source | null>(null),
  query = ref(''),
  stateFilter = ref<'all' | 'published' | 'ready' | 'processing' | 'revoked'>('all'),
  loaded = ref(false);
const preview = ref<(Source & { chunks: Chunk[] }) | null>(null);
const moreChunks = ref(false);
const editing = ref(false),
  replaceId = ref(''),
  title = ref(''),
  sourceType = ref('text'),
  sourceText = ref(''),
  url = ref(''),
  file = ref<File | null>(null);
const assistantId = ref(props.assistantId || ''),
  accountId = ref(''),
  threadId = ref(''),
  from = ref(''),
  until = ref('');
const { run, busy, error, notice } = useOperation();
const versionPath = (id: string) => chatbot + '/documents/versions/' + pathId(id);

const normalizeText = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');

const docBucket = (state: string) => {
  if (state === 'published') return 'published';
  if (state === 'ready') return 'ready';
  if (state === 'revoked') return 'revoked';
  return 'processing';
};

const docSearchBase = computed(() => {
  const q = normalizeText(query.value.trim());
  return q ? rows.value.filter((d) => normalizeText(d.title).includes(q)) : rows.value;
});

const docCounts = computed(() => ({
  all: docSearchBase.value.length,
  published: docSearchBase.value.filter((d) => docBucket(d.state) === 'published').length,
  ready: docSearchBase.value.filter((d) => docBucket(d.state) === 'ready').length,
  processing: docSearchBase.value.filter((d) => docBucket(d.state) === 'processing').length,
  revoked: docSearchBase.value.filter((d) => docBucket(d.state) === 'revoked').length,
}));

const filteredRows = computed(() =>
  docSearchBase.value.filter((d) =>
    stateFilter.value === 'all' ? true : docBucket(d.state) === stateFilter.value,
  ),
);

const hasDocFilter = computed(() =>
  Boolean(query.value.trim() || stateFilter.value !== 'all' || scopeAssistantId.value),
);

function resetDocFilters() {
  query.value = '';
  stateFilter.value = 'all';
  if (scopeAssistantId.value) clearScope();
}

const routeTargetId = computed(() => {
  const param = route?.params.id;
  if (typeof param === 'string' && param) return param;
  return props.id || '';
});
const activeVersionId = computed(() => {
  const qv = route?.query.versionId;
  if (typeof qv === 'string' && qv) return qv;
  return props.versionId || '';
});
const showDetail = computed(() => editing.value || !!selected.value || !!preview.value || !props.canManage);

async function load() {
  rows.value = await items<Source>(
    '/documents',
    scopeAssistantId.value ? { assistantId: scopeAssistantId.value } : undefined,
  );
}
watch(scopeAssistantId, () => {
  if (loaded.value && props.canManage) void run(load);
});
function clearScope() {
  push('/assistants/documents', docQuery({ assistantId: undefined, versionId: undefined, chunkId: undefined, mode: undefined }));
}
async function inspect(id: string) {
  preview.value = null;
  moreChunks.value = false;
  const path = versionPath(id) + '/preview';
  const data = (await api.get(path)).data;
  if (props.chunkId && id === activeVersionId.value) {
    let page = data.chunks as Chunk[],
      offset = 0;
    while (page.length && !page.some((c) => c.chunkId === props.chunkId) && page.length === 50) {
      offset += page.length;
      page = (await api.get(path, { params: { offset, limit: 50 } })).data.chunks;
    }
    data.chunks = page.filter((c) => c.chunkId === props.chunkId);
    if (!data.chunks.length) notice.value = 'Trích đoạn này không còn khả dụng.';
  }
  moreChunks.value = (!props.chunkId || id !== activeVersionId.value) && data.chunks.length === 50;
  preview.value = data;
}
async function openByRoute() {
  const targetId = routeTargetId.value;
  const verId = activeVersionId.value;
  const mode = route?.query.mode;
  if (targetId === 'new') {
    if (!editing.value || replaceId.value) applyAdd();
    return;
  }
  if (mode === 'replace' && targetId) {
    const doc = rows.value.find((d) => d.id === targetId);
    if (doc) {
      if (!editing.value || replaceId.value !== doc.id) applyAdd(doc);
      return;
    }
  }
  if (verId) {
    await inspect(verId);
    if (preview.value && props.canManage) {
      editing.value = false;
      selected.value = preview.value;
      versions.value = await items<Source>('/documents/' + pathId(preview.value.id) + '/versions');
    }
    return;
  }
  if (targetId) {
    const doc = rows.value.find((d) => d.id === targetId);
    if (doc) {
      await openDocState(doc);
      return;
    }
  }
  editing.value = false;
  selected.value = null;
  preview.value = null;
  versions.value = [];
}
watch([routeTargetId, activeVersionId, () => route?.query.mode], () => {
  if (loaded.value) void run(openByRoute);
});
onMounted(() =>
  run(async () => {
    if (props.canManage) await load();
    loaded.value = true;
    await openByRoute();
  }),
);
function loadMoreChunks() {
  const p = preview.value;
  if (!p) return;
  void run(async () => {
    const { data } = await api.get(versionPath(p.versionId) + '/preview', {
      params: { limit: 50, offset: p.chunks.length },
    });
    p.chunks.push(...data.chunks);
    moreChunks.value = data.chunks.length === 50;
  });
}

const rawView = ref(false);
const activeChunkId = computed(
  () => (typeof route?.query.chunkId === 'string' ? route.query.chunkId : '') || props.chunkId || '',
);

const frontmatterInfo = computed(() => {
  const first = preview.value?.chunks?.[0];
  if (!first || rawView.value) return null;
  return parseFrontmatterChunk(first.text);
});

const displayChunks = computed(() => {
  const chunks = preview.value?.chunks || [];
  const fm = frontmatterInfo.value;
  return chunks.flatMap((c, index) => {
    const body = index === 0 && fm ? fm.body : c.text;
    if (index === 0 && fm && !body && chunks.length > 1) return [];
    const loc = formatChunkLocator(c.locator);
    return [
      {
        chunkId: c.chunkId,
        locatorTitle: loc.title,
        locatorBadge: loc.badge,
        rawText: c.text,
        body,
        html: rawView.value ? '' : renderMarkdownHtml(body),
      },
    ];
  });
});
async function openDocState(doc: Source) {
  editing.value = false;
  selected.value = doc;
  preview.value = null;
  versions.value = [];
  from.value = until.value = '';
  await inspect(doc.versionId);
  versions.value = await items<Source>('/documents/' + pathId(doc.id) + '/versions');
}
function view(doc: Source) {
  void run(async () => {
    await openDocState(doc);
    push('/assistants/documents/' + encodeURIComponent(doc.id), docQuery({ versionId: doc.versionId, mode: undefined, chunkId: undefined }));
  });
}
function selectVersion(versionId: string) {
  void run(async () => {
    await inspect(versionId);
    replaceQuery({ versionId, mode: undefined, chunkId: undefined }, ['assistantId', 'versionId', 'mode', 'chunkId', 'returnRunId']);
  });
}
function applyAdd(doc?: Source) {
  editing.value = true;
  selected.value = doc || null;
  preview.value = null;
  replaceId.value = doc?.id || '';
  title.value = doc?.title || '';
  assistantId.value = doc?.assistantId || scopeAssistantId.value || '';
  accountId.value = doc?.accountId || '';
  threadId.value = doc?.threadId || '';
  sourceType.value = 'text';
  sourceText.value = url.value = '';
  file.value = null;
  error.value = notice.value = '';
}
function add(doc?: Source) {
  applyAdd(doc);
  if (doc) push('/assistants/documents/' + encodeURIComponent(doc.id), docQuery({ mode: 'replace', versionId: undefined, chunkId: undefined }));
  else push('/assistants/documents/new', docQuery({ mode: undefined, versionId: undefined, chunkId: undefined }));
}
function backToList() {
  editing.value = false;
  selected.value = null;
  preview.value = null;
  versions.value = [];
  error.value = notice.value = '';
  push('/assistants/documents', docQuery({ versionId: undefined, chunkId: undefined, mode: undefined }));
}
function save() {
  void run(async () => {
    const fields: Record<string, string> = {
      title: title.value,
      ...(assistantId.value && { assistantId: assistantId.value }),
      ...(accountId.value && { accountId: accountId.value }),
      ...(threadId.value && { threadId: threadId.value }),
    };
    let body: FormData | Record<string, string> = fields;
    if (sourceType.value === 'file') {
      if (!file.value) throw Error('Thiếu tệp');
      const data = new FormData();
      Object.entries(fields).forEach(([key, value]) => data.append(key, value));
      data.append('file', file.value);
      body = data;
    } else fields[sourceType.value] = sourceType.value === 'text' ? sourceText.value : url.value;
    const result = await api.post(
      chatbot + '/documents' + (replaceId.value ? '/' + pathId(replaceId.value) + '/versions' : ''),
      body,
    );
    editing.value = false;
    selected.value = result.data;
    await load();
    await inspect(result.data.versionId);
    versions.value = await items<Source>('/documents/' + pathId(result.data.id) + '/versions');
    replace('/assistants/documents/' + encodeURIComponent(result.data.id), docQuery({ versionId: result.data.versionId, mode: undefined, chunkId: undefined }));
    notice.value = 'Đã lưu phiên bản tài liệu.';
  });
}
function changeState(action: 'publish' | 'revoke' | 'retry') {
  const p = preview.value;
  if (!p) return;
  if (action === 'revoke' && !window.confirm('Thu hồi quyền sử dụng phiên bản tài liệu này?')) return;
  void run(async () => {
    const bounds = {
      ...(from.value && { effectiveFrom: new Date(from.value).toISOString() }),
      ...(until.value && { effectiveUntil: new Date(until.value).toISOString() }),
    };
    await api.post(versionPath(p.versionId) + '/' + action, action === 'publish' ? bounds : {});
    preview.value = null;
    await load();
    if (action !== 'revoke') await inspect(p.versionId);
    if (selected.value)
      versions.value = await items<Source>('/documents/' + pathId(selected.value.id) + '/versions');
    notice.value =
      action === 'publish' ? 'Đã xuất bản.' : action === 'retry' ? 'Đã yêu cầu xử lý lại.' : 'Đã thu hồi.';
  });
}
function original() {
  const p = preview.value;
  if (!p) return;
  void run(async () => {
    const { data } = await api.get<Blob>(versionPath(p.versionId) + '/original', { responseType: 'blob' });
    const object = URL.createObjectURL(data),
      a = document.createElement('a');
    a.href = object;
    a.download = p.title || 'tai-lieu';
    a.click();
    setTimeout(() => URL.revokeObjectURL(object), 1000);
  });
}
</script>
<template>
  <!-- Directory Grid View -->
  <div v-if="!showDetail" class="cb-directory-shell">
    <header class="cb-page-toolbar">
      <div class="cb-page-toolbar-title">
        <h2>Tài liệu</h2>
        <span class="cb-badge">{{ filteredRows.length }} tài liệu</span>
        <button v-if="scopeAssistantId" type="button" class="cb-btn-sm" @click="clearScope">
          Đang lọc theo trợ lý · Xem tất cả ✕
        </button>
      </div>
      <div class="cb-page-toolbar-actions">
        <button type="button" class="primary" :disabled="busy" @click="add()">+ Thêm tài liệu</button>
      </div>
    </header>

    <div class="cb-toolbar-filters">
      <div class="cb-search-field">
        <Search :size="15" aria-hidden="true" />
        <input
          v-model="query"
          type="search"
          aria-label="Tìm tài liệu"
          placeholder="Tìm theo tên tài liệu..."
        />
        <button
          v-if="query"
          type="button"
          class="cb-search-clear"
          aria-label="Xóa từ khóa tìm tài liệu"
          @click="query = ''"
        >
          <X :size="13" aria-hidden="true" />
        </button>
      </div>
      <div class="cb-filter-pills" role="group" aria-label="Lọc trạng thái tài liệu">
        <button
          v-for="[key, label, count] in [
            ['all', 'Tất cả', docCounts.all],
            ['published', 'Đã xuất bản', docCounts.published],
            ['ready', 'Sẵn sàng', docCounts.ready],
            ['processing', 'Xử lý / Lỗi', docCounts.processing],
            ['revoked', 'Đã thu hồi', docCounts.revoked],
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
        v-if="hasDocFilter"
        type="button"
        class="cb-btn-ghost cb-btn-sm cb-filter-reset"
        @click="resetDocFilters"
      >
        Xóa lọc
      </button>
    </div>

    <OperationStatus :busy :error :notice />

    <div v-if="filteredRows.length" class="cb-list cb-entity-grid">
      <button
        v-for="doc in filteredRows"
        :key="doc.id"
        type="button"
        class="cb-entity-card"
        :disabled="busy"
        :data-test="'preview-' + doc.versionId"
        @click="view(doc)"
      >
        <div class="cb-entity-top">
          <div class="cb-entity-identity">
            <span class="cb-entity-icon">
              <FileText :size="18" aria-hidden="true" />
            </span>
            <span class="cb-entity-title">
              <strong>{{ doc.title }}</strong>
              <span class="cb-entity-sub">Phiên bản v{{ doc.revision }}</span>
            </span>
          </div>
          <span
            class="cb-badge"
            :class="
              doc.state === 'published' || doc.state === 'ready'
                ? 'cb-badge--ok'
                : doc.state === 'revoked' || doc.state === 'failed' || doc.state === 'error'
                  ? 'cb-badge--off'
                  : 'cb-badge--warn'
            "
          >
            {{ stateNames[doc.state] || doc.state }}
          </span>
        </div>
        <div class="cb-entity-meta">
          <span>{{ doc.versionId.slice(0, 8) }}</span>
          <span>Xem &amp; kiểm tra →</span>
        </div>
      </button>
    </div>

    <div v-else-if="!busy" class="cb-empty-state">
      <p class="cb-muted">Chưa có tài liệu trong phạm vi này.</p>
      <button type="button" class="primary" :disabled="busy" @click="add()">+ Thêm tài liệu</button>
    </div>
  </div>

  <!-- Detail / Upload View -->
  <div v-else class="cb-detail-shell cb-detail-shell--narrow">
    <header v-if="canManage" class="cb-detail-bar">
      <div class="cb-detail-bar-left">
        <button type="button" class="cb-btn-sm" @click="backToList">← Danh sách tài liệu</button>
        <h2>{{ editing ? (replaceId ? 'Thay phiên bản tài liệu' : 'Nhập tài liệu mới') : (selected?.title || preview?.title) }}</h2>
      </div>
      <div v-if="!editing && selected" class="cb-page-toolbar-actions">
        <button type="button" class="primary cb-btn-sm" :disabled="busy" @click="add(selected)">+ Thêm phiên bản</button>
      </div>
    </header>

    <section class="cb-card cb-stack">
      <OperationStatus :busy :error :notice />
      <form v-if="editing" class="cb-fields" @submit.prevent="save">
        <label>
          Tên tài liệu
          <input v-model.trim="title" required />
        </label>
        <label>
          Nguồn
          <select v-model="sourceType">
            <option value="text">Văn bản / Markdown</option>
            <option value="file">Tệp PDF, XLSX, Markdown, TXT</option>
            <option value="url">Google Docs / Sheets công khai</option>
          </select>
        </label>
        <label v-if="sourceType === 'text'">
          Nội dung
          <textarea required v-model="sourceText" rows="8" />
        </label>
        <label v-else-if="sourceType === 'url'">
          Liên kết công khai
          <input type="url" required v-model.trim="url" />
        </label>
        <label v-else>
          Tệp gốc
          <input
            type="file"
            required
            accept=".pdf,.xlsx,.md,.txt,.markdown"
            @change="file = ($event.target as HTMLInputElement).files?.[0] || null"
          />
        </label>
        <KnowledgeScope
          v-model:assistant-id="assistantId"
          v-model:account-id="accountId"
          v-model:thread-id="threadId"
          :disabled="!!replaceId"
        />
        <div class="cb-actions"><button class="primary" :disabled="busy">Lưu và xem trước</button></div>
      </form>
      <template v-else-if="selected || preview">
        <label v-if="versions.length">
          Lịch sử phiên bản
          <select
            :value="preview?.versionId"
            :disabled="busy"
            @change="selectVersion(($event.target as HTMLSelectElement).value)"
          >
            <option value="" disabled>Chọn phiên bản</option>
            <option v-for="v in versions" :value="v.versionId" :key="v.versionId">
              v{{ v.revision }} · {{ stateNames[v.state] || v.state }}
            </option>
          </select>
        </label>
        <template v-if="preview">
          <div class="cb-doc-meta-bar">
            <div class="cb-row">
              <span
                class="cb-badge"
                :class="
                  preview.state === 'published' || preview.state === 'ready'
                    ? 'cb-badge--ok'
                    : preview.state === 'revoked' || preview.state === 'failed' || preview.state === 'error'
                      ? 'cb-badge--off'
                      : 'cb-badge--warn'
                "
              >
                {{ stateNames[preview.state] || preview.state }}
              </span>
              <span class="cb-doc-version-id" :title="preview.versionId">
                Phiên bản #{{ preview.versionId.slice(0, 8) }}
              </span>
            </div>
            <div class="cb-doc-mode-toggle" role="group" aria-label="Chế độ hiển thị tài liệu">
              <button
                type="button"
                class="cb-doc-mode-btn"
                :class="{ 'is-active': !rawView }"
                @click="rawView = false"
              >
                Đọc chuẩn
              </button>
              <button
                type="button"
                class="cb-doc-mode-btn"
                :class="{ 'is-active': rawView }"
                @click="rawView = true"
              >
                Văn bản thô
              </button>
            </div>
          </div>
          <p v-if="preview.error" class="cb-error">{{ preview.error }}</p>

          <details v-if="frontmatterInfo" class="cb-doc-frontmatter" open>
            <summary>Thông tin tài liệu ({{ frontmatterInfo.metadata.length }})</summary>
            <dl class="cb-doc-fm-grid">
              <div v-for="entry in frontmatterInfo.metadata" :key="entry.key" class="cb-doc-fm-row">
                <dt>{{ entry.label }}</dt>
                <dd>
                  <template v-if="entry.values.length > 1">
                    <ul class="cb-doc-fm-list">
                      <li v-for="(val, idx) in entry.values" :key="idx">
                        <code>{{ val }}</code>
                      </li>
                    </ul>
                  </template>
                  <template v-else-if="entry.values.length === 1">
                    <span
                      v-if="entry.key === 'status'"
                      class="cb-badge"
                      :class="entry.values[0] === 'active' ? 'cb-badge--ok' : 'cb-badge--warn'"
                    >
                      {{ entry.values[0] }}
                    </span>
                    <code v-else-if="entry.key === 'source_package' || entry.key === 'source_files'">{{
                      entry.values[0]
                    }}</code>
                    <span v-else>{{ entry.values[0] }}</span>
                  </template>
                  <span v-else class="cb-muted">—</span>
                </dd>
              </div>
            </dl>
          </details>

          <div class="cb-doc-reader" :class="{ 'is-raw': rawView }">
            <article
              v-for="c in displayChunks"
              :key="c.chunkId"
              class="cb-doc-section"
              :class="{ 'is-target': activeChunkId === c.chunkId }"
            >
              <header class="cb-doc-section-head">
                <strong class="cb-doc-section-title">{{ c.locatorTitle }}</strong>
                <span v-if="c.locatorBadge" class="cb-locator-pill">{{ c.locatorBadge }}</span>
              </header>
              <div v-if="!rawView && c.html" class="cb-markdown" v-html="c.html" />
              <p v-else class="cb-body cb-doc-raw">{{ rawView ? c.rawText : c.body }}</p>
            </article>
          </div>
          <button v-if="moreChunks" type="button" :disabled="busy" @click="loadMoreChunks">
            Xem thêm trích đoạn
          </button>
          <div v-if="canManage && preview.state === 'ready'" class="cb-grid">
            <label>
              Có hiệu lực từ
              <input type="datetime-local" v-model="from" />
            </label>
            <label>
              Hết hiệu lực
              <input type="datetime-local" v-model="until" />
            </label>
          </div>
          <div class="cb-actions">
            <button
              type="button"
              v-if="canManage && preview.state === 'ready'"
              class="primary"
              data-test="publish"
              :disabled="busy"
              @click="changeState('publish')"
            >
              Xuất bản phiên bản này
            </button>
            <button
              type="button"
              v-if="canManage && (preview.state === 'error' || preview.state === 'failed')"
              :disabled="busy"
              @click="changeState('retry')"
            >
              Thử xử lý lại
            </button>
            <button type="button" :disabled="busy" @click="original">Tải bản gốc</button>
            <button
              type="button"
              v-if="canManage && preview.state !== 'revoked'"
              class="cb-btn-danger"
              :disabled="busy"
              @click="changeState('revoke')"
            >
              Thu hồi
            </button>
          </div>
        </template>
      </template>
    </section>
  </div>
</template>
