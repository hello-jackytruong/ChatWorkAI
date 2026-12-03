<template>
  <div class="mcp-filter-card">
    <form id="mcp-connection-filters" class="mcp-filters" @submit.prevent="apply(draft)">
      <label v-if="scope === 'workspace'" for="mcp-connection-user">
        ID người dùng
        <input
          id="mcp-connection-user"
          v-model="draft.userId"
          type="search"
          maxlength="512"
          placeholder="Nhập ID người dùng..."
        >
      </label>
      <label for="mcp-connection-client">
        ID ứng dụng
        <input
          id="mcp-connection-client"
          v-model="draft.clientId"
          type="search"
          maxlength="512"
          placeholder="VD: codex, claude-desktop..."
        >
      </label>
      <label for="mcp-connection-status">
        Trạng thái
        <select id="mcp-connection-status" v-model="draft.status">
          <option value="">Tất cả trạng thái</option>
          <option v-for="(label, status) in connectionStatuses" :key="status" :value="status">{{ label }}</option>
        </select>
      </label>
      <div class="mcp-filter-actions">
        <button type="submit" class="mcp-primary"><Search :size="14" aria-hidden="true" />Lọc kết nối</button>
        <button
          v-if="hasConnectionFilter"
          type="button"
          class="mcp-btn-ghost mcp-btn-sm"
          @click="resetConnectionFilters"
        >
          <X :size="13" aria-hidden="true" />Xóa lọc
        </button>
      </div>
    </form>
    <div class="mcp-pills-bar" role="group" aria-label="Lọc nhanh trạng thái kết nối">
      <button
        type="button"
        class="mcp-pill"
        :class="{ 'is-active': draft.status === '' }"
        @click="quickStatus('')"
      >
        Tất cả
      </button>
      <button
        v-for="(label, status) in connectionStatuses"
        :key="status"
        type="button"
        class="mcp-pill"
        :class="{ 'is-active': draft.status === status }"
        @click="quickStatus(status)"
      >
        {{ label }}
      </button>
    </div>
  </div>

  <div v-if="connectionId" class="mcp-detail">
    <div class="mcp-inline mcp-spread">
      <h3>Chi tiết kết nối</h3>
      <button type="button" class="mcp-btn-sm" @click="$emit('select', null)">Đóng chi tiết</button>
    </div>
    <p v-if="detailLoading" role="status">Đang tải chi tiết…</p>
    <div v-else-if="detailError" class="mcp-inline">
      <p role="alert">Không thể tải chi tiết kết nối.</p>
      <button type="button" @click="reloadDetail">Thử lại</button>
    </div>
    <dl v-else-if="detail" class="mcp-metadata">
      <div><dt>ID kết nối</dt><dd><code>{{ detail.id }}</code></dd></div>
      <div><dt>Ứng dụng</dt><dd>{{ detail.clientName || detail.clientId }}</dd></div>
      <div><dt>Quyền đã cấp</dt><dd>{{ detail.scopes.join(', ') || 'Chưa ghi nhận' }}</dd></div>
      <div><dt>Chấp thuận</dt><dd>{{ formatMcpTime(detail.consentedAt) }}</dd></div>
      <div><dt>Kết nối</dt><dd>{{ formatMcpTime(detail.connectedAt) }}</dd></div>
      <div><dt>Truy cập gần nhất</dt><dd>{{ formatMcpTime(detail.lastUsedAt) }}</dd></div>
      <div><dt>Hết hạn</dt><dd>{{ formatMcpTime(detail.expiresAt) }}</dd></div>
      <div v-if="detail.revokedAt"><dt>Thu hồi</dt><dd>{{ formatMcpTime(detail.revokedAt) }}</dd></div>
    </dl>
  </div>

  <p v-if="actionError" class="mcp-message" role="alert">{{ actionError }}</p>
  <p v-if="actionSuccess" class="mcp-message" role="status">{{ actionSuccess }}</p>
  <p v-if="loading" class="mcp-message" role="status">Đang tải kết nối…</p>
  <div v-else-if="error" class="mcp-inline mcp-message">
    <p role="alert">Không thể tải kết nối.</p>
    <button type="button" @click="reload">Thử lại</button>
  </div>
  <ul v-else-if="data?.items.length" class="mcp-list" aria-label="Danh sách kết nối">
    <li v-for="connection in data.items" :key="connection.id" class="mcp-row">
      <div class="mcp-inline mcp-spread">
        <div>
          <h3>{{ connection.clientName || connection.clientId }}</h3>
          <p v-if="connection.clientName" class="mcp-muted"><code>{{ connection.clientId }}</code></p>
        </div>
        <span class="mcp-badge" :data-state="connection.status">{{ connectionStatuses[connection.status] || 'Chưa xác định' }}</span>
      </div>
      <dl class="mcp-metadata">
        <div v-if="scope === 'workspace'"><dt>Người dùng</dt><dd>{{ connection.userName || connection.userId }}</dd></div>
        <div><dt>Kết nối</dt><dd>{{ formatMcpTime(connection.connectedAt) }}</dd></div>
        <div><dt>Truy cập gần nhất</dt><dd>{{ formatMcpTime(connection.lastUsedAt) }}</dd></div>
      </dl>
      <div class="mcp-inline">
        <button type="button" class="mcp-btn-sm" :aria-label="`Chi tiết kết nối ${connection.clientName || connection.clientId}`" @click="$emit('select', connection.id)">Chi tiết</button>
        <button
          v-if="mayRevoke(connection)" type="button" class="mcp-danger mcp-btn-sm" :disabled="Boolean(mutating)"
          :aria-label="`Thu hồi kết nối ${connection.clientName || connection.clientId}`" @click="revoke(connection)"
        >{{ mutating === connection.id ? 'Đang thu hồi…' : 'Thu hồi' }}</button>
      </div>
    </li>
  </ul>
  <p v-else class="mcp-message" role="status">
    {{ Object.keys(filters).length ? 'Không tìm thấy kết nối phù hợp.' : 'Chưa có kết nối MCP trong phạm vi này.' }}
  </p>

  <McpPagination :page="page" :has-next="Boolean(data?.nextCursor)" :loading="loading" @previous="previous" @next="next" />
</template>

<script setup lang="ts">
import { computed, onScopeDispose, reactive, ref } from 'vue';
import { Search, X } from 'lucide-vue-next';
import { mcpSettingsApi, type McpConnection, type McpScope } from '@/api/mcp-settings';
import { useConfirm } from '@/composables/use-confirm';
import { useMcpPage, useMcpRead } from '@/composables/use-mcp-settings';
import { useAuthStore } from '@/stores/auth';
import { connectionStatuses, formatMcpTime } from './mcp-labels';
import McpPagination from './McpPagination.vue';

const props = defineProps<{ scope: McpScope; canManage: boolean; connectionId?: string }>();
defineEmits<{ select: [id: string | null] }>();

const auth = useAuthStore();
const { confirm } = useConfirm();
const draft = reactive({ userId: '', clientId: '', status: '' });
const { data, loading, error, reload, filters, page, apply, next, previous } = useMcpPage(props.scope, mcpSettingsApi.connections);
const hasConnectionFilter = computed(
  () => Boolean(draft.userId || draft.clientId || draft.status || Object.keys(filters.value).length),
);
function quickStatus(status: string) {
  draft.status = status;
  apply(draft);
}
function resetConnectionFilters() {
  draft.userId = '';
  draft.clientId = '';
  draft.status = '';
  apply(draft);
}
const { data: detail, loading: detailLoading, error: detailError, reload: reloadDetail } = useMcpRead(
  () => props.connectionId,
  (id, signal) => mcpSettingsApi.connection(id, props.scope, signal),
);
const mutating = ref('');
const actionError = ref('');
const actionSuccess = ref('');
let mounted = true;
onScopeDispose(() => { mounted = false; });

function mayRevoke(connection: McpConnection) {
  return connection.status !== 'revoked' && (props.canManage || connection.userId === auth.user?.id);
}

async function revoke(connection: McpConnection) {
  if (mutating.value || !mayRevoke(connection)) return;
  const approved = await confirm({
    title: 'Thu hồi kết nối MCP?',
    message: `${connection.clientName || connection.clientId} sẽ mất quyền truy cập qua kết nối này. Ứng dụng cần xin cấp quyền lại để kết nối mới.`,
    confirmText: 'Thu hồi',
    tone: 'danger',
  });
  if (!approved || !mounted || mutating.value || !mayRevoke(connection)) return;

  mutating.value = connection.id;
  actionError.value = '';
  actionSuccess.value = '';
  try {
    const updated = await mcpSettingsApi.revoke(connection.id, props.scope === 'workspace' && props.canManage ? 'workspace' : 'mine');
    actionSuccess.value = updated.cleanupPending
      ? 'Đã thu hồi kết nối. Hệ thống đang dọn dữ liệu phiên.'
      : 'Đã thu hồi kết nối.';
    reload();
    reloadDetail();
  } catch {
    actionError.value = 'Không thể xác nhận kết quả thu hồi. Hãy kiểm tra trạng thái kết nối.';
    reload();
    reloadDetail();
  } finally {
    mutating.value = '';
  }
}
</script>
