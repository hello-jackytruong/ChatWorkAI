<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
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
  type Skill,
  type Provider,
} from '@/api/chatbot';
import AssistantAccessPicker, { type AssistantResourceOptions } from '@/components/chatbot/AssistantAccessPicker.vue';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';
const props = defineProps<{ assistantId?: string }>();
const assistants = ref<Assistant[]>([]),
  providers = ref<Provider[]>([]),
  skills = ref<Skill[]>([]);
const olderSkills = ref<Skill[]>([]);
const selected = ref<Assistant | null>(null),
  creating = ref(false),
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
  permission: 'read_docs' as Permission,
  documentIds: [] as string[],
  mcpToolIds: [] as string[],
});
const form = ref(blank());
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
  add_contact_note: 'Thêm ghi chú khách qua MCP CRM',
  create_appointment: 'Tạo lịch hẹn qua MCP CRM',
};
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
function edit(a?: Assistant) {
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
        permission: a.permission ?? 'read_docs',
        documentIds: [...(a.documentIds ?? [])],
        mcpToolIds: [...(a.mcpToolIds ?? [])],
      }
    : blank();
  if (a) void loadPins(a);
}
function chooseModel() {
  form.value.reasoning = '';
  form.value.toolAllowlist = [];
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
    const a = assistants.value.find((a) => a.id === props.assistantId);
    if (a) edit(a);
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
    const saved: Assistant = result.data;
    edit(saved);
    if (publish) {
      const res = await api.post(chatbot + '/assistants/' + pathId(saved.id) + '/publish', {
        expectedRevision: saved.revision,
      });
      edit(res.data);
    }
    await load();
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
    notice.value = 'Đã lưu trữ.';
  });
}
</script>
<template>
  <div class="cb-layout">
    <section class="cb-card">
      <div class="cb-title">
        <h2>Trợ lý của tổ chức</h2>
        <button @click="edit()">Tạo trợ lý</button>
      </div>
      <div class="cb-list">
        <button
          v-for="a in assistants"
          :key="a.id"
          :class="{ selected: a.id === selected?.id }"
          :data-test="'edit-' + a.id"
          @click="edit(a)"
        >
          <strong>{{ a.name }}</strong>
          <small>
            {{ a.model }} · v{{ a.revision }} ·
            {{ a.archived ? 'Đã lưu trữ' : a.publishedRevisionId ? 'Đã xuất bản' : 'Bản nháp' }}
          </small>
        </button>
      </div>
      <p v-if="!assistants.length && !busy" class="cb-muted">Chưa có trợ lý.</p>
    </section>
    <section class="cb-card">
      <OperationStatus :busy :error :notice />
      <template v-if="creating">
        <div class="cb-title">
          <h2>{{ selected?.name || 'Tạo trợ lý' }}</h2>
          <small v-if="selected">Phiên bản {{ selected.revision }}</small>
        </div>
        <form class="cb-fields" @submit.prevent="save()">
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
            <input v-model.trim="form.role" />
          </label>
          <label>
            Chỉ dẫn
            <textarea v-model="form.prompt" name="prompt" rows="5" required />
          </label>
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
          <RouterLink v-if="provider && !provider.hasKey" to="/settings/crm/ai-assistant">
            Cấu hình khóa nhà cung cấp AI
          </RouterLink>
          <fieldset class="cb-stack">
            <legend>Kỹ năng</legend>
            <input type="search" aria-label="Tìm kỹ năng" v-model="skillFilter" placeholder="Tìm kỹ năng" />
            <label v-for="s in matches" :key="s.revisionId" class="cb-check">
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
              {{ s.name }} · v{{ s.revision }} {{ s.enabled ? '' : '· Đã tắt' }}
            </label>
            <div
              v-for="id in form.skillRevisionIds.filter((i) => !skills.some((s) => s.revisionId === i))"
              :key="id"
              class="cb-row"
            >
              Phiên bản đã ghim · {{ olderSkills.find((s) => s.revisionId === id)?.name || id }}
              <button type="button" @click="removePin(id)">Bỏ phiên bản cũ</button>
            </div>
            <RouterLink to="/assistants/skills">Quản lý kỹ năng</RouterLink>
          </fieldset>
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
              {{ form.permission === 'suggest'
                ? 'Trợ lý dùng đoạn tài liệu hệ thống tra sẵn.'
                : form.permission === 'read_docs'
                  ? 'Trợ lý có thể gọi các công cụ tìm và đọc tài liệu đã cấp.'
                  : 'Công cụ ghi CRM còn phụ thuộc vào quyền của nick và hội thoại.' }}
            </small>
          </fieldset>
          <fieldset v-if="model?.tools.length" class="cb-stack">
            <legend>Công cụ được phép</legend>
            <label v-for="tool in model.tools" :key="tool" class="cb-check">
              <input v-model="form.toolAllowlist" type="checkbox" :value="tool" />
              {{ toolLabels[tool] || tool }}
            </label>
          </fieldset>

          <AssistantAccessPicker
            v-model:documents="form.documentIds"
            v-model:tools="form.mcpToolIds"
            :assistant-id="selected?.id"
            :options="resources"
            :loading="resourcesLoading"
            :error="resourcesError"
            :supports-tools="!!model?.tools.length"
            :allows-mcp="form.permission === 'write' || form.permission === 'full'"
          />
          <details>
            <summary>Xem trước chỉ dẫn</summary>
            <p class="cb-body">
              {{ form.role }}
              <br />
              {{ form.prompt }}
            </p>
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
            <button v-if="selected" type="button" :disabled="busy" @click="archive">Lưu trữ</button>
          </div>
        </form>
        <div v-if="selected" class="cb-actions">
          <button :disabled="busy" @click="showVersions">Các phiên bản</button>
          <RouterLink
            v-for="[tab, label] in [
              ['documents', 'Tài liệu'],
              ['lessons', 'Đã học'],
              ['sessions', 'Chat riêng'],
              ['history', 'Lịch sử'],
            ]"
            :key="tab"
            class="cb-btn"
            :to="{ path: '/assistants/' + tab, query: { assistantId: selected.id } }"
          >
            {{ label }}
          </RouterLink>
        </div>
        <section v-if="revisions.length" class="cb-stack">
          <label>
            Xem phiên bản đã lưu
            <select v-model="historical">
              <option :value="null">Chọn phiên bản</option>
              <option v-for="r in revisions" :key="r.id" :value="r">v{{ r.revision }}</option>
            </select>
          </label>
          <div v-if="historical" class="cb-body">
            <strong>{{ historical.name }} · {{ historical.model }} · {{ historical.reasoning }}</strong>
            <p>{{ historical.prompt }}</p>
            <p>{{ historical.skillRevisionIds.join(', ') }}</p>
          </div>
        </section>
      </template>
      <p v-else class="cb-muted">Chọn một trợ lý để xem cấu hình hoặc tạo trợ lý mới.</p>
    </section>
  </div>
</template>
