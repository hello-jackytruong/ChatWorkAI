<script setup lang="ts">
import { computed, ref } from 'vue';
import { Search, X } from 'lucide-vue-next';
import { api } from '@/api/index';
import { chatbot, pathId, errorText } from '@/api/chatbot';

export interface AssistantResourceOptions {
  documents: { id: string; title: string; scope?: string | null }[];
  connections: { id: string; name: string; tools: { id: string; name: string }[] }[];
}
const props = defineProps<{
  options?: AssistantResourceOptions;
  loading?: boolean;
  error?: string;
  assistantId?: string;
  supportsTools: boolean;
  allowsMcp: boolean;
}>();
const documents = defineModel<string[]>('documents', { required: true });
const tools = defineModel<string[]>('tools', { required: true });
const search = ref('');
const normalized = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');
const shown = computed(
  () =>
    props.options?.documents.filter((d) => normalized(d.title).includes(normalized(search.value.trim()))) ??
    [],
);
const inaccessible = computed(() =>
  props.options
    ? (documents.value ?? []).filter((id) => !props.options?.documents.some((d) => d.id === id))
    : [],
);
const availableTools = computed(
  () =>
    new Set([
      ...(props.options?.connections.flatMap((c) => c.tools.map((t) => t.id)) ?? []),
    ]),
);
const unavailableTools = computed(() =>
  props.options ? (tools.value ?? []).filter((id) => !availableTools.value.has(id)) : [],
);
const checking = ref('');
const statuses = ref<Record<string, string>>({});
function checked(event: Event) {
  return (event.target as HTMLInputElement).checked;
}
function toggle(current: string[] | null | undefined, id: string, event: Event) {
  return checked(event)
    ? [...new Set([...(current ?? []), id])]
    : (current ?? []).filter((value) => value !== id);
}
async function check(id: string) {
  checking.value = id;
  try {
    const { data } = await api.post<{ ready: boolean; tools: { name: string }[] }>(
      chatbot + '/mcp-connections/' + pathId(id) + '/test',
    );
    statuses.value[id] = data.ready
      ? 'Kết nối thành công · ' + data.tools.length + ' công cụ đọc'
      : 'Máy chủ chưa trả về công cụ đọc hợp lệ.';
  } catch (e) {
    statuses.value[id] = errorText(e);
  } finally {
    checking.value = '';
  }
}
</script>

<template>
  <section
    id="assistant-document-settings"
    class="bot-settings-section cb-stack"
    tabindex="-1"
    aria-label="Tài liệu của trợ lý"
  >
    <div class="bot-section-heading">
      <h3>Tài liệu của trợ lý</h3>
      <span>{{ documents.length + ' tài liệu đã chọn' }}</span>
    </div>
    <p class="cb-muted">
      Chọn nguồn đã xuất bản cho trợ lý sử dụng trên các kênh.
    </p>
    <p v-if="error" role="alert" class="cb-error">{{ error }}</p>
    <p v-if="loading" role="status" class="cb-muted">Đang tải tài liệu và kết nối…</p>
    <template v-if="options">
      <div class="cb-search-field" style="max-width: none">
        <Search :size="15" aria-hidden="true" />
        <input v-model="search" type="search" aria-label="Tìm tài liệu" placeholder="Tìm tài liệu theo tên..." />
        <button
          v-if="search"
          type="button"
          class="cb-search-clear"
          aria-label="Xóa tìm tài liệu"
          @click="search = ''"
        >
          <X :size="13" aria-hidden="true" />
        </button>
      </div>
      <div class="bot-selector-list" tabindex="0" aria-label="Tài liệu đã xuất bản">
        <label v-for="doc in shown" :key="doc.id" class="bot-option-row">
          <input
            type="checkbox"
            :checked="documents.includes(doc.id)"
            @change="documents = toggle(documents, doc.id, $event)"
          />
          <span
            ><strong>{{ doc.title }}</strong
            ><small>{{ doc.scope || 'Theo phạm vi trợ lý' }}</small></span
          >
        </label>
        <p v-if="!shown.length && !loading" class="cb-muted">Chưa có tài liệu đã xuất bản phù hợp.</p>
      </div>
      <div v-for="id in inaccessible" :key="id" class="cb-row">
        <small class="cb-muted">Tài liệu ngoài danh sách hiện tại · {{ id }}</small>
        <button type="button" @click="documents = documents.filter((d) => d !== id)">Gỡ</button>
      </div>
    </template>
    <RouterLink class="bot-inline-link" :to="{ path: '/assistants/documents', query: { assistantId } }">Quản lý tài liệu</RouterLink>
  </section>

  <section class="bot-settings-section cb-stack" aria-label="Công cụ và kết nối MCP">
    <div class="bot-section-heading">
      <h3>Công cụ và kết nối MCP</h3>
      <RouterLink class="bot-inline-link" to="/assistants/connections">Quản lý thông tin xác thực</RouterLink>
    </div>
    <p class="cb-muted">Chọn các công cụ đọc từ kết nối MCP của tổ chức cho trợ lý này.</p>
    <template v-if="options">
      <div class="bot-connection" v-for="connection in options.connections" :key="connection.id">
        <div class="cb-title">
          <strong>{{ connection.name }}</strong><button
            type="button"
            :disabled="!!checking"
            @click="check(connection.id)"
          >
            Kiểm tra kết nối
          </button>
        </div>
        <p v-if="statuses[connection.id]" role="status" class="cb-muted">{{ statuses[connection.id] }}</p>
        <label v-for="tool in connection.tools" :key="tool.id" class="bot-option-row">
          <input
            type="checkbox"
            :disabled="!tools.includes(tool.id) && (!supportsTools || !allowsMcp)"
            :checked="tools?.includes(tool.id) ?? false"
            @change="tools = toggle(tools, tool.id, $event)"
          />
          <span>{{ tool.name }}</span>
        </label>
      </div>
      <p v-if="options.connections.length && !allowsMcp" class="cb-muted">Cần quyền Ghi CRM trở lên để gọi MCP ngoài.</p>
      <p v-if="!options.connections.length" class="cb-muted">
        Chưa có máy chủ MCP ngoài được quản trị viên cấu hình cho tổ chức.
      </p>
      <p v-if="!supportsTools" class="cb-muted">
        Chọn model hỗ trợ gọi công cụ để dùng MCP.
      </p>
      <div v-for="id in unavailableTools" :key="id" class="cb-row">
        <small class="cb-muted">Công cụ chưa sẵn sàng · {{ id }}</small>
        <button type="button" @click="tools = tools.filter((t) => t !== id)">Gỡ</button>
      </div>
    </template>
  </section>
</template>
