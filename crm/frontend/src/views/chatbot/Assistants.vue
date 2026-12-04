<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { Bot, ExternalLink, Search, Sparkles, X } from 'lucide-vue-next';
import { api } from '@/api/index';
import {
  chatbot,
  errorText,
  permissions,
  type Permission,
  catalogItems as items,
  pathId,
  useOperation,
  type Assistant,
  type Bot as ChatbotBot,
  type ReplyAction,
  type Skill,
  type Provider,
} from '@/api/chatbot';
import { useOptionalRouter } from '@/composables/use-optional-router';
import AssistantAccessPicker, { type AssistantResourceOptions } from '@/components/chatbot/AssistantAccessPicker.vue';
import { defaultReplyBehavior, displayPrompt, editPrompt, replyActionLabels } from '@/composables/chatbot-reply-behavior';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';
import MediaPublications from '@/components/chatbot/MediaPublications.vue';

const props = defineProps<{ id?: string; assistantId?: string }>();
const { route, push, replace, pickQuery } = useOptionalRouter();
const profileQuery = () => pickQuery(['returnRunId']);

const assistants = ref<Assistant[]>([]),
  providers = ref<Provider[]>([]),
  skills = ref<Skill[]>([]);
const olderSkills = ref<Skill[]>([]);
const selected = ref<Assistant | null>(null),
  creating = ref(false),
  loaded = ref(false),
  listQuery = ref(''),
  statusFilter = ref<'all' | 'published' | 'draft' | 'archived'>('all'),
  providerFilter = ref('all'),
  permissionFilter = ref<'all' | Permission>('all'),
  skillFilter = ref('');
const blank = () => ({
  name: '',
  role: '',
  avatar: '',
  prompt: '',
  provider: '',
  model: '',
  reasoning: '',
  skillRevisionIds: [] as string[],
  toolAllowlist: [] as string[],
  customerProfiles: false,
  maxModelCalls: null as number | null,
  maxToolCalls: null as number | null,
  permission: 'read_docs' as Permission,
  documentIds: [] as string[],
  mcpToolIds: [] as string[],
});
const form = ref(blank());
const aliasBots = ref<ChatbotBot[]>([]);
const aliasBot = ref('');
const aliasError = ref('');
const promptInput = ref<HTMLTextAreaElement>();
type PromptTemplate = { id: string; name: string; description: string; instructions: string };
const mediaInstructions = [
  '- Nếu khách trả lời bằng tên khóa hoặc cơ sở, tiếp tục yêu cầu đang chờ. Nếu vẫn còn nhiều khả năng, hỏi đúng chi tiết còn thiếu.',
  '- Khi gửi ảnh, album hoặc tệp đã được xuất bản trong Quản lý tư liệu, thêm lời dẫn ngắn để khách biết đang xem gì. Nếu khách nói chỉ cần tệp, có thể gửi riêng tệp. Khi khách hỏi thêm về tư liệu cũ, trả lời bằng chữ nếu đủ căn cứ. Gửi lại khi khách đề nghị xem lại.',
  '- Chỉ xác nhận đã gửi sau bước gửi tư liệu tương ứng. Tra giá và lịch trong Tài liệu còn hiệu lực.',
].join('\n');
const promptTemplates = ref<PromptTemplate[]>([]);
const templateId = ref('');
const templateError = ref('');
const templateLoading = ref(false);
const eligibleBots = computed(() => aliasBots.value.filter(bot => bot.assistantId === selected.value?.id));
const defaultAliases = defaultReplyBehavior().aliases;
const previewBot = computed(() => eligibleBots.value.find(bot => bot.id === aliasBot.value));
const aliases = computed(() => previewBot.value?.config.replyBehavior?.aliases ?? defaultAliases);
const promptPreview = computed(() => previewBot.value && !previewBot.value.config.replyBehavior
  ? form.value.prompt.split(/(?<=\n)|(?<=[.!?;])(?=\s)/)
      .filter(clause => !/\{\{reply\.(silent|heart|like|split)\}\}/.test(clause)).join('')
  : prompt.value);
let promptSelection: {start:number;end:number} | undefined;
function rememberSelection() {
  const input = promptInput.value;
  if (input) promptSelection = {start:input.selectionStart,end:input.selectionEnd};
}
const prompt = computed({
  get: () => displayPrompt(form.value.prompt, aliases.value),
  set(text: string) {
    form.value.prompt = editPrompt(form.value.prompt, text, aliases.value, promptSelection);
    promptSelection = undefined;
  },
});
const selectedTemplate = computed(() => promptTemplates.value.find(template => template.id === templateId.value));
async function loadPromptTemplates(event: Event) {
  if (!(event.currentTarget as HTMLDetailsElement).open || promptTemplates.value.length || templateLoading.value) return;
  templateLoading.value = true;
  templateError.value = '';
  try {
    const { data } = await api.get<{ items: PromptTemplate[] }>(chatbot + '/assistant-prompt-templates');
    promptTemplates.value = data.items.map(template => template.id === 'contextual-customer-support'
      ? { ...template, instructions: template.instructions.trimEnd() + '\n' + mediaInstructions }
      : template);
    templateId.value = promptTemplates.value[0]?.id ?? '';
  } catch (error) {
    templateError.value = errorText(error);
  } finally {
    templateLoading.value = false;
  }
}
function insertPromptTemplate() {
  const template = selectedTemplate.value;
  if (!template) return;
  const existing = form.value.prompt.trimEnd();
  const updated = [existing, template.instructions.trim()].filter(Boolean).join('\n\n');
  if (updated.length > 20000) {
    templateError.value = 'Chỉ dẫn sau khi thêm mẫu vượt giới hạn 20.000 ký tự.';
    return;
  }
  promptSelection = undefined;
  form.value.prompt = updated;
  templateError.value = '';
  void nextTick(() => promptInput.value?.focus());
}
async function insertAlias(action: ReplyAction) {
  const el = promptInput.value;
  if (!el) return;
  rememberSelection();
  const start = el.selectionStart, value = aliases.value[action];
  prompt.value = el.value.slice(0, start) + value + el.value.slice(el.selectionEnd);
  await nextTick();
  el.focus();
  el.setSelectionRange(start + value.length, start + value.length);
}
watch([() => selected.value?.id, creating], async ([assistantId, editing], _, cleanup) => {
  aliasBots.value = [];
  aliasError.value = '';
  aliasBot.value = '';
  if (!assistantId || !editing) return;
  let active = true;
  cleanup(() => { active = false; });
  try {
    const { data } = await api.get<{ bots: ChatbotBot[] }>(chatbot + '/bots');
    if (active) {
      aliasBots.value = data.bots || [];
      const id = route?.query.botId;
      if (eligibleBots.value.some(bot => bot.id === id)) aliasBot.value = String(id);
    }
  } catch (e) {
    if (active) aliasError.value = errorText(e);
  }
});
const model = computed(() =>
  providers.value.find((p) => p.id === form.value.provider)?.models.find((m) => m.id === form.value.model),
);
const resources = ref<AssistantResourceOptions>();
const resourcesLoading = ref(false);
const resourcesError = ref('');
watch([creating, selected], async ([isEditing, assistant], _, onCleanup) => {
  resources.value = undefined;
  resourcesError.value = '';
  resourcesLoading.value = isEditing;
  if (!isEditing) return;
  let current = true;
  onCleanup(() => { current = false; });
  try {
    const { data } = await api.get<AssistantResourceOptions>(chatbot + '/assistant-resource-options', {
      params: { assistantId: assistant?.id },
    });
    if (current) resources.value = data;
  } catch (e) {
    if (current) resourcesError.value = errorText(e);
  } finally {
    if (current) resourcesLoading.value = false;
  }
});
const toolLabels: Record<string, string> = {
  list_documents: 'Xem danh sách tài liệu',
  search_documents: 'Tìm trong tài liệu',
  read_document: 'Đọc trích đoạn',
  search_contacts: 'Tìm khách hàng trong CRM',
  list_conversations: 'Xem danh sách hội thoại CRM',
  list_conversation_messages: 'Đọc tin nhắn trong hội thoại CRM',
  list_appointments: 'Xem lịch hẹn CRM',
  get_crm_report: 'Xem báo cáo CRM',
  add_contact_note: 'Thêm ghi chú khách qua MCP CRM',
  create_appointment: 'Tạo lịch hẹn qua MCP CRM',
  send_message: 'Gửi tin nhắn Zalo qua MCP CRM',
};
const internalReadTools = new Set(['search_contacts', 'list_conversations', 'list_conversation_messages', 'list_appointments', 'get_crm_report']);
const internalWriteTools = new Set(['add_contact_note', 'create_appointment', 'send_message']);
const allowsCrmWrite = computed(() => form.value.permission === 'write' || form.value.permission === 'full');
function canSelectTool(tool: string) {
  if (form.value.toolAllowlist.includes(tool)) return true;
  if (internalWriteTools.has(tool)) return allowsCrmWrite.value;
  return !internalReadTools.has(tool) || form.value.permission !== 'suggest';
}
const provider = computed(() => providers.value.find((p) => p.id === form.value.provider));
const matches = computed(() =>
  skills.value.filter((s) =>
    s.name.toLocaleLowerCase('vi').includes(skillFilter.value.toLocaleLowerCase('vi')),
  ),
);
const revisions = ref<(Assistant & { createdAt: string })[]>([]),
  historical = ref<Assistant | null>(null);
function showVersions() {
  const a = selected.value;
  if (!a) return;
  void run(async () => {
    revisions.value = await items('/assistants/' + pathId(a.id) + '/revisions');
  });
}
const allSkills = computed(() => [...skills.value, ...olderSkills.value]);
const selectedSkills = computed(() =>
  allSkills.value.filter((s) => form.value.skillRevisionIds.includes(s.revisionId)),
);
const { busy, error, notice, run } = useOperation();
let skillLookup = 0;
async function loadPins(a: Assistant) {
  const serial = ++skillLookup;
  const missing = a.skillRevisionIds.filter((id) => !skills.value.some((s) => s.revisionId === id));
  if (!missing.length) return;
  try {
    const history = await Promise.all(
      skills.value.map((s) => items<Skill>('/skills/' + pathId(s.id) + '/revisions')),
    );
    if (serial === skillLookup)
      olderSkills.value = history.flat().filter((s) => missing.includes(s.revisionId));
  } catch {
    if (serial === skillLookup)
      notice.value = 'Không tải được chi tiết kỹ năng cũ. Các mã phiên bản vẫn được giữ trong bản nháp.';
  }
}
function removePin(id: string) {
  form.value.skillRevisionIds = form.value.skillRevisionIds.filter((i) => i !== id);
}
const normalized = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');

const assistantStatusOf = (a: Assistant) =>
  a.archived ? 'archived' : a.publishedRevisionId ? 'published' : 'draft';

const providerOptions = computed(() =>
  [...new Set(assistants.value.map((a) => a.provider).filter(Boolean))],
);

const assistantFacetBase = computed(() => {
  const q = normalized(listQuery.value.trim());
  return assistants.value.filter((a) => {
    if (providerFilter.value !== 'all' && a.provider !== providerFilter.value) return false;
    if (permissionFilter.value !== 'all' && (a.permission ?? 'read_docs') !== permissionFilter.value) return false;
    if (!q) return true;
    return normalized([a.name, a.role, a.model, a.provider].filter(Boolean).join(' ')).includes(q);
  });
});

const statusCounts = computed(() => {
  const base = assistantFacetBase.value;
  return {
    all: base.length,
    published: base.filter((a) => assistantStatusOf(a) === 'published').length,
    draft: base.filter((a) => assistantStatusOf(a) === 'draft').length,
    archived: base.filter((a) => assistantStatusOf(a) === 'archived').length,
  };
});

const hasAssistantFilter = computed(
  () =>
    Boolean(
      listQuery.value.trim() ||
        statusFilter.value !== 'all' ||
        providerFilter.value !== 'all' ||
        permissionFilter.value !== 'all',
    ),
);

function resetAssistantFilters() {
  listQuery.value = '';
  statusFilter.value = 'all';
  providerFilter.value = 'all';
  permissionFilter.value = 'all';
}

const filteredAssistants = computed(() => {
  return assistantFacetBase.value.filter((a) => {
    if (statusFilter.value === 'all') return true;
    return assistantStatusOf(a) === statusFilter.value;
  });
});

const routeTargetId = computed(() => {
  const param = route?.params.id;
  if (typeof param === 'string' && param) return param;
  return props.id || props.assistantId || '';
});

function applyForm(a?: Assistant) {
  ++skillLookup;
  olderSkills.value = [];
  selected.value = a || null;
  revisions.value = [];
  historical.value = null;
  creating.value = true;
  error.value = notice.value = '';
  skillFilter.value = '';
  form.value = a
    ? {
        name: a.name,
        role: a.role,
        avatar: a.avatar || '',
        prompt: a.prompt,
        provider: a.provider,
        model: a.model,
        reasoning: a.reasoning || '',
        skillRevisionIds: [...a.skillRevisionIds],
        toolAllowlist: [...a.toolAllowlist],
        customerProfiles: a.customerProfiles ?? false,
        maxModelCalls: a.maxModelCalls ?? null,
        maxToolCalls: a.maxToolCalls ?? null,
        permission: a.permission ?? 'read_docs',
        documentIds: [...(a.documentIds ?? [])],
        mcpToolIds: [...(a.mcpToolIds ?? [])],
      }
    : blank();
  if (a) void loadPins(a);
}

function edit(a?: Assistant) {
  applyForm(a);
  if (a) push('/assistants/profiles/' + encodeURIComponent(a.id), profileQuery());
  else push('/assistants/profiles/new', profileQuery());
}

function backToList() {
  ++skillLookup;
  selected.value = null;
  creating.value = false;
  error.value = notice.value = '';
  push('/assistants/profiles', profileQuery());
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
  const found = assistants.value.find((item) => item.id === target);
  if (found && (selected.value?.id !== found.id || !creating.value)) applyForm(found);
}

watch(routeTargetId, syncFromRoute);

function chooseModel() {
  form.value.reasoning = '';
  form.value.toolAllowlist = [];
  form.value.customerProfiles = false;
}
function chooseProvider() {
  form.value.model = '';
  if (form.value.provider !== 'openai') form.value.mcpToolIds = [];
  chooseModel();
}
async function load() {
  [assistants.value, skills.value, providers.value] = await Promise.all([
    items<Assistant>('/assistants'),
    items<Skill>('/skills'),
    api.get<{ providers: Provider[] }>(chatbot + '/capabilities').then((r) => r.data.providers),
  ]);
}
onMounted(() =>
  run(async () => {
    await load();
    loaded.value = true;
    syncFromRoute();
  }),
);
function save(publish = false) {
  void run(async () => {
    const old = selected.value;
    const payload = {
      ...form.value,
      reasoning: form.value.reasoning || null,
      avatar: form.value.avatar || null,
    };
    const result = old
      ? await api.put(chatbot + '/assistants/' + pathId(old.id), {
          ...payload,
          expectedRevision: old.revision,
        })
      : await api.post(chatbot + '/assistants', payload);
    let saved: Assistant = result.data;
    applyForm(saved);
    if (publish) {
      const res = await api.post(chatbot + '/assistants/' + pathId(saved.id) + '/publish', {
        expectedRevision: saved.revision,
      });
      saved = res.data;
      applyForm(saved);
    }
    await load();
    if (!old) replace('/assistants/profiles/' + encodeURIComponent(saved.id), profileQuery());
    notice.value = publish ? 'Đã xuất bản trợ lý.' : 'Đã lưu bản nháp.';
  });
}
function archive() {
  const a = selected.value;
  if (!a || !window.confirm('Lưu trữ trợ lý ' + a.name + '?')) return;
  void run(async () => {
    await api.delete(chatbot + '/assistants/' + pathId(a.id), { params: { expectedRevision: a.revision } });
    await load();
    selected.value = null;
    creating.value = false;
    replace('/assistants/profiles', profileQuery());
    notice.value = 'Đã lưu trữ.';
  });
}
</script>
<template>
  <!-- Directory Grid View -->
  <div v-if="!creating" class="cb-directory-shell">
    <header class="cb-page-toolbar">
      <div class="cb-page-toolbar-title">
        <h2>Trợ lý của tổ chức</h2>
        <span class="cb-badge">{{ filteredAssistants.length }} trợ lý</span>
      </div>
      <div class="cb-page-toolbar-actions">
        <button type="button" class="primary" @click="edit()">+ Tạo trợ lý</button>
      </div>
    </header>

    <div class="cb-toolbar-filters">
      <div class="cb-search-field">
        <Search :size="15" aria-hidden="true" />
        <input
          v-model="listQuery"
          type="search"
          aria-label="Tìm trợ lý"
          placeholder="Tìm theo tên, vai trò hoặc mô hình..."
        />
        <button
          v-if="listQuery"
          type="button"
          class="cb-search-clear"
          aria-label="Xóa từ khóa tìm trợ lý"
          @click="listQuery = ''"
        >
          <X :size="13" aria-hidden="true" />
        </button>
      </div>
      <div class="cb-filter-group">
        <select
          v-if="providerOptions.length > 1"
          v-model="providerFilter"
          class="cb-filter-select"
          aria-label="Lọc nhà cung cấp"
        >
          <option value="all">Mọi nhà cung cấp</option>
          <option v-for="p in providerOptions" :key="p" :value="p">{{ p }}</option>
        </select>
        <select
          v-model="permissionFilter"
          class="cb-filter-select"
          aria-label="Lọc mức quyền trợ lý"
        >
          <option value="all">Mọi mức quyền</option>
          <option v-for="(label, key) in permissions" :key="key" :value="key">{{ label }}</option>
        </select>
      </div>
      <div class="cb-filter-pills" role="group" aria-label="Lọc trạng thái trợ lý">
        <button
          v-for="[key, label, count] in [
            ['all', 'Tất cả', statusCounts.all],
            ['published', 'Đã xuất bản', statusCounts.published],
            ['draft', 'Bản nháp', statusCounts.draft],
            ['archived', 'Đã lưu trữ', statusCounts.archived],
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
        v-if="hasAssistantFilter"
        type="button"
        class="cb-btn-ghost cb-btn-sm cb-filter-reset"
        @click="resetAssistantFilters"
      >
        Xóa lọc
      </button>
    </div>

    <OperationStatus :busy :error :notice />

    <div v-if="filteredAssistants.length" class="cb-list cb-entity-grid">
      <button
        v-for="a in filteredAssistants"
        :key="a.id"
        type="button"
        class="cb-entity-card"
        :data-test="'edit-' + a.id"
        @click="edit(a)"
      >
        <div class="cb-entity-top">
          <div class="cb-entity-identity">
            <span class="cb-entity-icon">
              <Bot :size="19" aria-hidden="true" />
            </span>
            <span class="cb-entity-title">
              <strong>{{ a.name }}</strong>
              <span class="cb-entity-sub">{{ a.role || 'Chưa đặt mô tả vai trò' }}</span>
            </span>
          </div>
          <span
            class="cb-badge"
            :class="a.archived ? 'cb-badge--off' : a.publishedRevisionId ? 'cb-badge--ok' : 'cb-badge--warn'"
          >
            {{ a.archived ? 'Đã lưu trữ' : a.publishedRevisionId ? 'Đã xuất bản' : 'Bản nháp' }}
          </span>
        </div>
        <div class="cb-entity-meta">
          <span>{{ a.provider }} · {{ a.model }}</span>
          <span>v{{ a.revision }} · Mở cấu hình →</span>
        </div>
      </button>
    </div>

    <div v-else-if="!busy" class="cb-empty-state">
      <p class="cb-muted">
        {{ assistants.length ? 'Không tìm thấy trợ lý phù hợp.' : 'Chưa có trợ lý nào. Hãy tạo trợ lý đầu tiên.' }}
      </p>
      <button v-if="!assistants.length" type="button" class="primary" @click="edit()">+ Tạo trợ lý</button>
    </div>
  </div>

  <!-- Detail Workspace View -->
  <div v-else class="cb-detail-shell">
    <header class="cb-detail-bar">
      <div class="cb-detail-bar-left">
        <button type="button" class="cb-btn-sm" @click="backToList">← Danh sách trợ lý</button>
        <h2>{{ selected?.name || 'Tạo trợ lý mới' }}</h2>
        <span v-if="selected" class="cb-badge cb-badge--accent">v{{ selected.revision }}</span>
        <span
          v-if="selected"
          class="cb-badge"
          :class="selected.archived ? 'cb-badge--off' : selected.publishedRevisionId ? 'cb-badge--ok' : 'cb-badge--warn'"
        >
          {{ selected.archived ? 'Đã lưu trữ' : selected.publishedRevisionId ? 'Đã xuất bản' : 'Bản nháp' }}
        </span>
      </div>
    </header>

    <OperationStatus :busy :error :notice />

    <div class="cb-detail-columns" :style="!selected ? { gridTemplateColumns: 'minmax(0, 1fr)' } : {}">
      <form class="cb-fields" @submit.prevent="save()">
        <section class="cb-card cb-fields">
          <h3>Thông tin &amp; Chỉ dẫn</h3>
          <div class="cb-grid">
            <label>
              Tên trợ lý
              <input v-model.trim="form.name" name="name" required />
            </label>
            <label>
              Ảnh đại diện (URL)
              <input v-model.trim="form.avatar" type="url" />
            </label>
          </div>
          <label>
            Vai trò
            <input v-model.trim="form.role" placeholder="VD: Chuyên viên tư vấn khóa học..." />
          </label>
          <label>
            Chỉ dẫn
            <textarea ref="promptInput" @beforeinput="rememberSelection" v-model="prompt" name="prompt" rows="6" required />
          </label>
          <p class="cb-muted">Dùng Chỉ dẫn để đặt giọng và cách xử lý hội thoại. Chọn Tài liệu cho dữ kiện, và mở Quản lý tư liệu để liên kết ảnh, album hoặc tệp gửi khách.</p>
          <details class="cb-subpanel cb-disclosure" @toggle="loadPromptTemplates" data-test="prompt-templates">
            <summary><Sparkles :size="14" aria-hidden="true" /> Mẫu chỉ dẫn tham khảo</summary>
            <p v-if="templateLoading" role="status" class="cb-muted">Đang tải mẫu…</p>
            <p v-if="templateError" class="cb-error" role="alert">{{ templateError }}</p>
            <p v-else-if="!templateLoading && !selectedTemplate" class="cb-muted">Chưa có mẫu chỉ dẫn.</p>
            <template v-if="selectedTemplate">
              <label>
                Chọn mẫu
                <select name="promptTemplate" v-model="templateId">
                  <option v-for="template in promptTemplates" :key="template.id" :value="template.id">{{ template.name }}</option>
                </select>
              </label>
              <p class="cb-muted">{{ selectedTemplate.description }}</p>
              <pre class="prompt-template-preview cb-prompt-preview-box">{{ displayPrompt(selectedTemplate.instructions, aliases) }}</pre>
              <div class="cb-actions">
                <button type="button" class="cb-btn-sm" @click="insertPromptTemplate" data-test="insert-prompt-template">Thêm mẫu vào cuối chỉ dẫn</button>
              </div>
            </template>
          </details>
          <fieldset class="cb-subpanel cb-fields">
            <legend>Chèn ký hiệu</legend>
            <label>Bộ ký hiệu đang dùng
              <select name="aliasBot" v-model="aliasBot">
                <option value="">Ký hiệu mặc định</option>
                <option v-for="bot in eligibleBots" :key="bot.id" :value="bot.id">{{ bot.name }}{{ bot.config.replyBehavior ? '' : ' · Chế độ cũ' }}</option>
              </select>
            </label>
            <small v-if="previewBot && !previewBot.config.replyBehavior" class="cb-muted">Bot này dùng chế độ cũ. Xem các câu được áp dụng trong “Xem trước chỉ dẫn”.</small>
            <small class="cb-error" v-if="aliasError">Không tải được bộ ký hiệu theo bot. {{ aliasError }}</small>
            <div class="cb-actions">
              <button v-for="(label,key) in replyActionLabels" :key="key" type="button" class="cb-btn-sm"
                :data-test="'insert-' + key" @mousedown.prevent @click="insertAlias(key)">{{ aliases[key] }} · {{ label }}</button>
            </div>
          </fieldset>
        </section>

        <section class="cb-card cb-fields">
          <h3>Mô hình AI &amp; Kỹ năng</h3>
          <div class="cb-grid">
            <label>
              Nhà cung cấp
              <select v-model="form.provider" required @change="chooseProvider">
                <option value="">Chọn nhà cung cấp</option>
                <option v-for="p in providers" :key="p.id" :value="p.id">
                  {{ p.name }}{{ p.hasKey ? '' : ' · Chưa có khóa' }}
                </option>
              </select>
            </label>
            <label>
              Mô hình
              <select v-model="form.model" required @change="chooseModel">
                <option value="">Chọn mô hình</option>
                <option v-for="m in provider?.models" :key="m.id">{{ m.id }}</option>
              </select>
            </label>
            <label>
              Mức suy luận
              <select v-model="form.reasoning">
                <option value="">Mặc định</option>
                <option v-for="r in model?.reasoning" :key="r">{{ r }}</option>
              </select>
            </label>
          </div>
          <RouterLink v-if="provider && !provider.hasKey" class="bot-inline-link" to="/settings/crm/ai-assistant">
            Cấu hình khóa nhà cung cấp AI
          </RouterLink>
          <fieldset class="cb-stack">
            <legend>Kỹ năng</legend>
            <input type="search" aria-label="Tìm kỹ năng" v-model="skillFilter" placeholder="Tìm kỹ năng" />
            <div class="bot-selector-list">
              <label v-for="s in matches" :key="s.revisionId" class="bot-option-row">
                <input
                  v-model="form.skillRevisionIds"
                  type="checkbox"
                  :value="s.revisionId"
                  :disabled="
                    (!s.enabled ||
                      olderSkills.some(
                        (old) => old.id === s.id && form.skillRevisionIds.includes(old.revisionId),
                      )) &&
                    !form.skillRevisionIds.includes(s.revisionId)
                  "
                />
                <span>
                  <strong>{{ s.name }}</strong>
                  <small>v{{ s.revision }}{{ s.enabled ? '' : ' · Đã tắt' }}</small>
                </span>
              </label>
            </div>
            <div
              v-for="id in form.skillRevisionIds.filter((i) => !skills.some((s) => s.revisionId === i))"
              :key="id"
              class="cb-row"
            >
              Phiên bản đã ghim · {{ olderSkills.find((s) => s.revisionId === id)?.name || id }}
              <button type="button" @click="removePin(id)">Bỏ phiên bản cũ</button>
            </div>
            <RouterLink class="bot-inline-link" to="/assistants/skills">Quản lý kỹ năng</RouterLink>
          </fieldset>
        </section>

        <section class="cb-card cb-fields">
          <h3>Quyền &amp; Nguồn tri thức</h3>
          <fieldset class="cb-stack">
            <legend>Quyền của trợ lý</legend>
            <label>
              Mức quyền
              <select name="permission" v-model="form.permission">
                <option v-for="(label, key) in permissions" :key="key" :value="key">{{ label }}</option>
              </select>
            </label>
            <small v-if="selected?.publishedRevisionId && selected.permission == null" class="cb-muted">
              Trợ lý đang dùng cấu hình cũ. Hãy kiểm tra quyền và danh sách nguồn trước khi xuất bản.
            </small>
            <small class="cb-muted">
              {{
                form.permission === 'suggest'
                  ? 'Trợ lý dùng đoạn tài liệu hệ thống tra sẵn.'
                  : form.permission === 'read_docs'
                    ? 'Trợ lý có thể gọi các công cụ tìm và đọc tài liệu đã cấp.'
                    : 'Công cụ ghi CRM còn phụ thuộc vào quyền của nick và hội thoại.'
              }}
            </small>
          </fieldset>
          <fieldset v-if="model?.tools.length" class="cb-stack">
            <legend>Công cụ được phép</legend>
            <label class="bot-option-row">
              <input v-model="form.customerProfiles" type="checkbox" name="customerProfiles" />
              <span><strong>Thao tác hồ sơ khách hàng</strong></span>
            </label>
            <small v-if="form.customerProfiles" class="cb-muted">
              Bot dùng quyền CRM chung. Nếu chọn Mọi người, bất kỳ ai nhắn riêng đều có thể xem hồ sơ và xác nhận thay đổi.
              Nhóm được chọn có thể báo cáo, tạo và sửa hồ sơ mà không cần nhắc tên bot. Người yêu cầu xác nhận thay đổi trong cùng hội thoại.
            </small>
            <label v-for="tool in model.tools" :key="tool" class="bot-option-row">
              <input v-model="form.toolAllowlist" type="checkbox" :value="tool" :disabled="!canSelectTool(tool)" />
              <span><strong>{{ toolLabels[tool] || tool }}</strong></span>
            </label>
            <small v-if="model.tools.some(tool => internalReadTools.has(tool))" class="cb-muted">
              Khi chat riêng, các công cụ CRM áp dụng quyền của người đang đăng nhập.
            </small>
          </fieldset>

          <fieldset class="cb-stack">
            <legend>Giới hạn mỗi lượt xử lý</legend>
            <label>
              Số lần gọi AI tối đa
              <select name="maxModelCalls" v-model="form.maxModelCalls">
                <option :value="null">Mặc định hệ thống</option>
                <option v-for="count in 6" :key="count" :value="count">{{ count }}</option>
              </select>
            </label>
            <small class="cb-muted">Tính cả tự đánh giá trong nhóm và gọi lại để sửa phản hồi.</small>
            <label>
              Số lần gọi công cụ tối đa
              <select name="maxToolCalls" v-model="form.maxToolCalls">
                <option :value="null">Mặc định hệ thống</option>
                <option :value="0">0 · Tắt gọi công cụ</option>
                <option v-for="count in 20" :key="count" :value="count">{{ count }}</option>
              </select>
            </label>
            <small class="cb-muted">Tính tổng công cụ tích hợp và MCP do AI gọi.</small>
          </fieldset>

          <AssistantAccessPicker
            v-model:documents="form.documentIds"
            v-model:tools="form.mcpToolIds"
            :assistant-id="selected?.id"
            :options="resources"
            :loading="resourcesLoading"
            :error="resourcesError"
            :supports-tools="!!model?.tools.length"
            :allows-mcp="allowsCrmWrite"
          />

          <details class="cb-disclosure">
            <summary>Xem trước chỉ dẫn</summary>
            <p v-if="form.role" class="cb-body">{{ form.role }}</p>
            <p class="cb-body" data-test="prompt-preview">{{ promptPreview }}</p>
            <p v-for="s in selectedSkills" :key="s.id" class="cb-body">
              <strong>{{ s.name }}</strong>
              <br />
              {{ s.instructions }}
            </p>
          </details>

          <div class="cb-actions">
            <button class="primary" :disabled="busy" type="submit">Lưu nháp</button>
            <button
              type="button"
              :disabled="busy || !provider?.hasKey || !form.name.trim() || !form.prompt.trim() || !model"
              @click="save(true)"
            >
              Lưu và xuất bản
            </button>
            <button v-if="selected" type="button" class="cb-btn-danger" :disabled="busy" @click="archive">
              Lưu trữ
            </button>
          </div>
        </section>
      </form>

      <aside v-if="selected" class="cb-detail-side">
        <section class="cb-card cb-stack">
          <h3>Liên kết nhanh</h3>
          <RouterLink
            v-for="[tab, label] in [
              ['documents', 'Tài liệu theo trợ lý'],
              ['lessons', 'Bài học đã học'],
              ['sessions', 'Chat riêng với trợ lý'],
              ['history', 'Lịch sử phản hồi AI'],
            ]"
            :key="tab"
            class="cb-btn"
            style="justify-content: space-between"
            :to="{ path: '/assistants/' + tab, query: { assistantId: selected.id } }"
          >
            <span>{{ label }}</span>
            <ExternalLink :size="14" aria-hidden="true" />
          </RouterLink>
        </section>

        <section class="cb-card cb-stack">
          <div class="cb-title">
            <h3>Phiên bản</h3>
            <button type="button" class="cb-btn-sm" :disabled="busy" @click="showVersions">Tải lịch sử</button>
          </div>
          <template v-if="revisions.length">
            <label>
              Xem phiên bản đã lưu
              <select v-model="historical">
                <option :value="null">Chọn phiên bản</option>
                <option v-for="r in revisions" :key="r.id" :value="r">v{{ r.revision }}</option>
              </select>
            </label>
            <div v-if="historical" class="cb-chunk-card">
              <strong>{{ historical.name }} · {{ historical.model }} · {{ historical.reasoning }}</strong>
              <p class="cb-body">{{ displayPrompt(historical.prompt, defaultAliases) }}</p>
              <p class="cb-muted">{{ historical.skillRevisionIds.join(', ') }}</p>
            </div>
          </template>
          <p v-else class="cb-muted">Nhấn "Tải lịch sử" để đối chiếu các phiên bản trước đó.</p>
        </section>
      </aside>
    </div>

    <MediaPublications v-if="selected?.publishedRevisionId" :key="selected.id" :assistant-id="selected.id" />
  </div>
</template>
