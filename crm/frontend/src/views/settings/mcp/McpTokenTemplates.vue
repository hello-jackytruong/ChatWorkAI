<template>
  <section id="mcp-token-templates" class="mcp-detail" aria-labelledby="mcp-token-templates-heading">
    <div class="mcp-inline mcp-spread">
      <h3 id="mcp-token-templates-heading">Mẫu quyền token</h3>
      <button v-if="canManage" type="button" :disabled="mutating" @click="openDraft()">Tạo mẫu</button>
    </div>
    <p v-if="loading" role="status">Đang tải mẫu quyền…</p>
    <div v-else-if="error" class="mcp-inline">
      <p role="alert">Không thể tải mẫu quyền token.</p>
      <button type="button" @click="$emit('reload')">Thử lại</button>
    </div>
    <p v-else-if="!items.length" class="mcp-muted">Chưa có mẫu quyền token.</p>
    <details v-else class="mcp-advanced" :open="showItems" @toggle="rememberItemsState">
      <summary>Mẫu tích hợp và mẫu workspace ({{ items.length }})</summary>
      <ul class="mcp-list">
        <li v-for="item in items" :key="item.id" class="mcp-row">
          <div class="mcp-inline mcp-spread">
            <h4>{{ item.name }}</h4>
            <span class="mcp-muted">{{ item.source === 'builtin' ? 'Mẫu tích hợp' : 'Mẫu workspace' }} · v{{ item.version }}</span>
          </div>
          <p v-if="item.description" class="mcp-muted">{{ item.description }}</p>
          <div v-if="canManage" class="mcp-inline">
            <button v-if="item.source === 'workspace'" type="button" :disabled="mutating"
              :aria-label="'Chỉnh sửa ' + item.name" @click="openDraft(item, item)">Chỉnh sửa</button>
            <button type="button" :disabled="mutating" :aria-label="'Tạo bản sao ' + item.name" @click="copy(item)">Tạo bản sao</button>
            <button v-if="item.source === 'workspace'" type="button" class="mcp-danger" :disabled="mutating"
              :aria-label="'Lưu trữ ' + item.name" @click="archive(item)">Lưu trữ</button>
          </div>
        </li>
      </ul>
    </details>
    <p v-if="feedback" ref="feedbackPanel" tabindex="-1" :role="failed ? 'alert' : 'status'">{{ feedback }}</p>
    <form v-if="canManage && editor" id="mcp-template-form" class="mcp-form" @submit.prevent="save">
      <fieldset class="mcp-form mcp-token-draft" :disabled="mutating">
        <legend>{{ editing ? 'Chỉnh sửa mẫu' : 'Mẫu mới' }}</legend>
        <label for="mcp-template-name">Tên mẫu
          <input id="mcp-template-name" ref="nameInput" v-model.trim="name" required maxlength="80" autocomplete="off" />
        </label>
        <label for="mcp-template-description">Mô tả
          <textarea id="mcp-template-description" v-model.trim="description" rows="2" maxlength="500"></textarea>
        </label>
        <p v-if="loadingCatalog" role="status">Đang tải danh mục công cụ…</p>
        <div v-else-if="catalogError" class="mcp-inline">
          <p role="alert">Không thể tải danh mục công cụ.</p>
          <button type="button" @click="reloadCatalog">Thử lại</button>
        </div>
        <TokenToolPicker v-else-if="catalog" v-model="editor" v-model:required="requiredTools" prefix="mcp-template"
          :groups="catalog.groups" allow-unavailable />
        <div class="mcp-inline">
          <button type="submit" :disabled="!catalog || !name || !(editor.groupIds.length || editor.includeTools.length)">Lưu mẫu</button>
          <button type="button" @click="closeEditor">Hủy chỉnh sửa mẫu</button>
        </div>
      </fieldset>
    </form>
  </section>
</template>

<script setup lang="ts">
import { nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { mcpSettingsApi, type McpTokenTemplate, type McpTokenTemplateDraft, type McpToolSelection } from '@/api/mcp-settings';
import { useConfirm } from '@/composables/use-confirm';
import { mcpErrorCode, mcpErrorStatus, useMcpRead } from '@/composables/use-mcp-settings';
import TokenToolPicker from './McpToolSelection.vue';

const props = defineProps<{
  canManage: boolean;
  items: McpTokenTemplate[];
  loading: boolean;
  error: boolean;
  draft?: McpTokenTemplateDraft;
}>();
const emit = defineEmits<{ reload: []; closeDraft: [] }>();
const { confirm } = useConfirm();
const editor = ref<McpToolSelection>();
const showItems = ref(false);
const editing = shallowRef<McpTokenTemplate>();
const name = ref('');
const description = ref('');
const requiredTools = ref<string[]>([]);
const feedback = ref('');
const failed = ref(false);
const mutating = ref(false);
const nameInput = ref<HTMLInputElement>();
const feedbackPanel = ref<HTMLElement>();
const { data: catalog, error: catalogError, loading: loadingCatalog, reload: reloadCatalog } =
  useMcpRead(() => props.canManage && editor.value ? true : undefined, (_, signal) => mcpSettingsApi.tokenCatalog({}, signal));
let mounted = true;
onScopeDispose(() => { mounted = false; });
watch(() => props.draft, draft => { if (draft) openDraft(draft); }, { immediate: true });

function rememberItemsState(event: Event) {
  showItems.value = (event.currentTarget as HTMLDetailsElement).open;
}

function openDraft(draft?: McpTokenTemplateDraft, original?: McpTokenTemplate) {
  showItems.value = true;
  editing.value = original;
  name.value = draft?.name ?? '';
  description.value = draft?.description ?? '';
  editor.value = {
    groupIds: [...(draft?.groupIds ?? [])], includeTools: [...(draft?.includeTools ?? [])], excludeTools: [...(draft?.excludeTools ?? [])],
  };
  requiredTools.value = [...(draft?.requiredTools ?? [])];
  feedback.value = '';
  void nextTick(() => nameInput.value?.focus());
}

function copy(item: McpTokenTemplate) {
  openDraft({ ...item, name: (item.name + ' · Bản sao').slice(0, 80) });
}

function closeEditor() {
  editor.value = undefined;
  editing.value = undefined;
  emit('closeDraft');
}

function showFeedback(message: string, isError: boolean) {
  feedback.value = message;
  failed.value = isError;
  if (isError) void nextTick(() => feedbackPanel.value?.focus());
}

function reportError(error: unknown) {
  const code = mcpErrorCode(error);
  const status = mcpErrorStatus(error);
  const message = code === 'MCP_TOKEN_TEMPLATE_NAME_TAKEN' ? 'Tên mẫu này đã được sử dụng.'
    : status === 409 || status === 404 ? 'Mẫu đã thay đổi hoặc được lưu trữ. Mở lại mẫu từ danh sách để cập nhật.'
      : status === 403 ? 'Bạn không có quyền quản lý mẫu workspace.'
        : status === 400 || status === 422 ? 'Kiểm tra tên mẫu, công cụ và nhóm được chọn.'
          : 'Không thể cập nhật mẫu quyền. Hãy thử lại.';
  showFeedback(message, true);
  if (status === 409 || status === 404) emit('reload');
}

async function save() {
  const current = editor.value;
  if (!props.canManage || !current || mutating.value || !name.value || !catalog.value
    || !(current.groupIds.length || current.includeTools.length)) return;
  if (current.includeTools.length > 512 || current.excludeTools.length > 512 || requiredTools.value.length > 512) {
    showFeedback('Giảm số công cụ thêm, loại trừ hoặc bắt buộc, hoặc chọn cả nhóm.', true);
    return;
  }
  const input = { name: name.value, description: description.value, ...current, requiredTools: requiredTools.value };
  const original = editing.value;
  mutating.value = true;
  try {
    if (original) await mcpSettingsApi.changeTokenTemplate(original.id, { expectedVersion: original.version, ...input });
    else await mcpSettingsApi.createTokenTemplate(input);
    if (!mounted) return;
    closeEditor();
    showFeedback('Đã lưu mẫu quyền.', false);
    emit('reload');
  } catch (error) {
    if (mounted) reportError(error);
  } finally {
    mutating.value = false;
  }
}

async function archive(item: McpTokenTemplate) {
  if (!props.canManage || item.source !== 'workspace' || mutating.value) return;
  mutating.value = true;
  try {
    const approved = await confirm({
      title: 'Lưu trữ mẫu quyền?',
      message: `Các lượt cấp mới sẽ không dùng được mẫu ${item.name}. Token đã cấp vẫn giữ quyền hiện có.`,
      confirmText: 'Lưu trữ mẫu',
      tone: 'danger',
    });
    if (!approved || !mounted || !props.canManage) return;
    await mcpSettingsApi.changeTokenTemplate(item.id, { expectedVersion: item.version, archived: true });
    if (!mounted) return;
    if (editing.value?.id === item.id) closeEditor();
    showFeedback('Đã lưu trữ mẫu quyền.', false);
    emit('reload');
  } catch (error) {
    if (mounted) reportError(error);
  } finally {
    mutating.value = false;
  }
}
</script>
