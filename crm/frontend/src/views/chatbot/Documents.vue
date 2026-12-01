<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api } from '@/api/index';
import {
  chatbot,
  pathId,
  catalogItems as items,
  useOperation,
  details,
  stateNames,
  type Source,
  type Chunk,
} from '@/api/chatbot';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';
import KnowledgeScope from '@/components/chatbot/KnowledgeScope.vue';
const props = withDefaults(
  defineProps<{ assistantId?: string; versionId?: string; chunkId?: string; canManage?: boolean }>(),
  { canManage: true },
);
const rows = ref<Source[]>([]),
  versions = ref<Source[]>([]),
  selected = ref<Source | null>(null);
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
async function load() {
  rows.value = await items<Source>(
    '/documents',
    props.assistantId ? { assistantId: props.assistantId } : undefined,
  );
}
async function inspect(id: string) {
  preview.value = null;
  moreChunks.value = false;
  const path = versionPath(id) + '/preview';
  const data = (await api.get(path)).data;
  if (props.chunkId && id === props.versionId) {
    let page = data.chunks as Chunk[],
      offset = 0;
    while (page.length && !page.some((c) => c.chunkId === props.chunkId) && page.length === 50) {
      offset += page.length;
      page = (await api.get(path, { params: { offset, limit: 50 } })).data.chunks;
    }
    data.chunks = page.filter((c) => c.chunkId === props.chunkId);
    if (!data.chunks.length) notice.value = 'Trích đoạn này không còn khả dụng.';
  }
  moreChunks.value = (!props.chunkId || id !== props.versionId) && data.chunks.length === 50;
  preview.value = data;
}
onMounted(() =>
  run(async () => {
    if (props.versionId) {
      await inspect(props.versionId);
      if (preview.value && props.canManage) {
        selected.value = preview.value;
        versions.value = await items<Source>('/documents/' + pathId(preview.value.id) + '/versions');
        await load();
      }
    } else if (props.canManage) await load();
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
function view(doc: Source) {
  void run(async () => {
    editing.value = false;
    selected.value = doc;
    preview.value = null;
    versions.value = [];
    from.value = until.value = '';
    await inspect(doc.versionId);
    versions.value = await items<Source>('/documents/' + pathId(doc.id) + '/versions');
  });
}
function add(doc?: Source) {
  editing.value = true;
  selected.value = doc || null;
  preview.value = null;
  replaceId.value = doc?.id || '';
  title.value = doc?.title || '';
  assistantId.value = doc?.assistantId || props.assistantId || '';
  accountId.value = doc?.accountId || '';
  threadId.value = doc?.threadId || '';
  sourceType.value = 'text';
  sourceText.value = url.value = '';
  file.value = null;
  error.value = notice.value = '';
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
  <div class="cb-layout" :style="!canManage ? { gridTemplateColumns: '1fr' } : {}">
    <section v-if="canManage" class="cb-card cb-stack">
      <div class="cb-title">
        <h2>Tài liệu</h2>
        <button :disabled="busy" @click="add()">Thêm tài liệu</button>
      </div>
      <div class="cb-list">
        <button
          v-for="doc in rows"
          :key="doc.id"
          :disabled="busy"
          :data-test="'preview-' + doc.versionId"
          @click="view(doc)"
        >
          <strong>{{ doc.title }}</strong>
          <small>v{{ doc.revision }} · {{ stateNames[doc.state] || doc.state }}</small>
        </button>
      </div>
      <p v-if="!rows.length && !busy" class="cb-muted">Chưa có tài liệu trong phạm vi này.</p>
    </section>
    <section class="cb-card cb-stack">
      <OperationStatus :busy :error :notice />
      <form v-if="editing" class="cb-fields" @submit.prevent="save">
        <h2>{{ replaceId ? 'Thay phiên bản tài liệu' : 'Nhập tài liệu' }}</h2>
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
          <textarea required v-model="sourceText" rows="7" />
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
        <div><button class="primary" :disabled="busy">Lưu và xem trước</button></div>
      </form>
      <template v-else-if="selected || preview">
        <div class="cb-title">
          <h2>{{ selected?.title || preview?.title }}</h2>
          <button v-if="selected" :disabled="busy" @click="add(selected)">Thêm phiên bản</button>
        </div>
        <label v-if="versions.length">
          Lịch sử phiên bản
          <select
            :value="preview?.versionId"
            :disabled="busy"
            @change="run(() => inspect(($event.target as HTMLSelectElement).value))"
          >
            <option value="" disabled>Chọn phiên bản</option>
            <option v-for="v in versions" :value="v.versionId" :key="v.versionId">
              v{{ v.revision }} · {{ stateNames[v.state] || v.state }}
            </option>
          </select>
        </label>
        <template v-if="preview">
          <p class="cb-muted">{{ stateNames[preview.state] || preview.state }} · {{ preview.versionId }}</p>
          <p v-if="preview.error" class="cb-error">{{ preview.error }}</p>
          <div v-for="c in preview.chunks" :key="c.chunkId">
            <strong>{{ details(c.locator) }}</strong>
            <p class="cb-body">{{ c.text }}</p>
          </div>
          <button v-if="moreChunks" :disabled="busy" @click="loadMoreChunks">Xem thêm trích đoạn</button>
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
              v-if="canManage && (preview.state === 'error' || preview.state === 'failed')"
              :disabled="busy"
              @click="changeState('retry')"
            >
              Thử xử lý lại
            </button>
            <button :disabled="busy" @click="original">Tải bản gốc</button>
            <button
              v-if="canManage && preview.state !== 'revoked'"
              :disabled="busy"
              @click="changeState('revoke')"
            >
              Thu hồi
            </button>
          </div>
        </template>
      </template>
      <p v-else class="cb-muted">Chọn tài liệu để xem phiên bản và kiểm tra nội dung trước khi xuất bản.</p>
    </section>
  </div>
</template>
