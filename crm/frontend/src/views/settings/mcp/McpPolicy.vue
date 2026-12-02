<template>
  <div class="mcp-detail">
    <h3>Chính sách workspace</h3>
    <p v-if="loading" role="status">Đang tải chính sách…</p>
    <div v-else-if="error" class="mcp-inline">
      <p role="alert">Không thể tải chính sách MCP.</p>
      <button type="button" @click="reload">Thử lại</button>
    </div>
    <template v-else-if="policy">
      <p>
        <span class="mcp-badge" :data-state="policy.enabled ? 'active' : 'paused'">
          {{ policy.enabled ? 'Đang hoạt động' : 'Đang tạm dừng' }}
        </span>
      </p>
      <dl class="mcp-metadata">
        <div><dt>Cập nhật gần nhất</dt><dd>{{ formatMcpTime(policy.updatedAt) }}</dd></div>
        <div v-if="policy.updatedBy"><dt>Người cập nhật</dt><dd><code>{{ policy.updatedBy }}</code></dd></div>
      </dl>
      <button
        v-if="canManage" type="button" :class="{ 'mcp-danger': policy.enabled }"
        :disabled="saving" @click="changePolicy"
      >{{ saving ? 'Đang cập nhật…' : policy.enabled ? 'Tạm dừng MCP' : 'Mở lại MCP' }}</button>
    </template>
    <p v-if="actionError" role="alert">{{ actionError }}</p>
    <p v-if="actionSuccess" role="status">{{ actionSuccess }}</p>
  </div>

  <slot />

  <div class="mcp-detail">
    <h3>Nhóm quyền</h3>
    <dl class="mcp-metadata mcp-permissions">
      <div><dt>Công cụ MCP</dt><dd>Cho phép ứng dụng dùng công cụ MCP theo quyền của người dùng.</dd></div>
      <div><dt>Kết nối và chính sách MCP</dt><dd>Cho phép xem kết nối toàn workspace. Quyền chỉnh sửa cho phép thu hồi và đổi chính sách.</dd></div>
      <div><dt>Token MCP</dt><dd>Cấp hoặc xoay token theo phạm vi công cụ của người được cấp.</dd></div>
      <div><dt>Phê duyệt thao tác MCP</dt><dd>Cho phép phê duyệt thao tác trong phạm vi tài nguyên được cấp.</dd></div>
      <div><dt>Nhật ký MCP</dt><dd>Cho phép đọc nhật ký của mình hoặc toàn workspace theo quyền được cấp.</dd></div>
    </dl>
    <RouterLink v-if="auth.canAccess('permission_group')" to="/settings/rbac/permission-groups">Mở nhóm quyền</RouterLink>
  </div>
</template>

<script setup lang="ts">
import { onScopeDispose, ref, watch } from 'vue';
import { mcpSettingsApi } from '@/api/mcp-settings';
import { useConfirm } from '@/composables/use-confirm';
import { mcpErrorStatus, useMcpRead } from '@/composables/use-mcp-settings';
import { useAuthStore } from '@/stores/auth';
import { formatMcpTime } from './mcp-labels';

const props = defineProps<{ canManage: boolean; refreshKey: number }>();
const emit = defineEmits<{ changed: [enabled: boolean]; updated: [] }>();
const auth = useAuthStore();
const { confirm } = useConfirm();
const { data: policy, loading, error, reload } = useMcpRead(() => props.refreshKey, (_, signal) => mcpSettingsApi.policy(signal));
const saving = ref(false);
const actionError = ref('');
const actionSuccess = ref('');
let mounted = true;
onScopeDispose(() => { mounted = false; });
watch(policy, current => {
  if (current) emit('changed', current.enabled);
});

async function changePolicy() {
  const initial = policy.value;
  if (saving.value || !initial || !props.canManage) return;
  const enabled = !initial.enabled;
  const approved = await confirm({
    title: enabled ? 'Mở lại MCP cho workspace?' : 'Tạm dừng MCP cho workspace?',
    message: enabled
      ? 'Các kết nối còn hiệu lực có thể gọi MCP theo quyền đã cấp.'
      : 'Các lần gọi MCP mới trong workspace sẽ bị chặn. Người dùng vẫn có thể xem và thu hồi kết nối và token.',
    confirmText: enabled ? 'Mở lại MCP' : 'Tạm dừng MCP',
    tone: enabled ? 'primary' : 'danger',
  });
  if (!approved || !mounted || saving.value || !props.canManage || policy.value?.version !== initial.version) return;

  saving.value = true;
  actionError.value = '';
  actionSuccess.value = '';
  try {
    const updated = await mcpSettingsApi.changePolicy(enabled, initial.version);
    policy.value = updated;
    emit('updated');
    actionSuccess.value = updated.enabled ? 'Đã mở lại MCP.' : 'Đã tạm dừng MCP.';
  } catch (error) {
    actionError.value = mcpErrorStatus(error) === 409
      ? 'Chính sách vừa thay đổi. Trạng thái mới đang được tải.'
      : 'Không thể xác nhận thay đổi. Hãy kiểm tra chính sách hiện tại.';
    reload();
  } finally {
    saving.value = false;
  }
}
</script>
