<script setup lang="ts">
import { ref } from 'vue';
import { api } from '@/api/index';
import { chatbot, pathId, useOperation } from '@/api/chatbot';
import { useConfirm } from '@/composables/use-confirm';
import OperationStatus from '@/components/chatbot/OperationStatus.vue';

const endpoint = ref('');
const token = ref('');
const reference = ref('');
const revokeId = ref('');
const { confirm } = useConfirm();
const { run, busy, error, notice } = useOperation();

function save() {
  return run(async () => {
    reference.value = '';
    try {
      const { data } = await api.post<{ id: string }>(chatbot + '/mcp-secrets', {
        url: endpoint.value.trim(),
        token: token.value.trim(),
      });
      reference.value = data.id;
      revokeId.value = data.id;
      notice.value = 'Đã lưu thông tin xác thực MCP.';
    } finally {
      token.value = '';
    }
  });
}

async function revoke() {
  const id = revokeId.value.trim();
  if (!id || !(await confirm({
    title: 'Thu hồi thông tin xác thực MCP?',
    message: 'Các trợ lý đang dùng mã này sẽ dừng gọi kết nối cho đến khi quản trị viên cập nhật mã khác.',
    tone: 'danger',
    confirmText: 'Thu hồi',
    cancelText: 'Hủy',
  }))) return;
  await run(async () => {
    await api.delete(chatbot + '/mcp-secrets/' + pathId(id));
    if (reference.value === id) reference.value = '';
    revokeId.value = '';
    notice.value = 'Đã thu hồi thông tin xác thực MCP.';
  });
}
</script>

<template>
  <div class="cb-stack">
    <header class="cb-page-toolbar">
      <div class="cb-page-toolbar-title">
        <h2>Thông tin xác thực MCP</h2>
        <p class="cb-muted">Lưu mã truy cập cho một URL HTTPS. Khi thiết lập kết nối, truyền mã tham chiếu vào trường secretRef.</p>
      </div>
    </header>
    <OperationStatus :busy="busy" :error="error" :notice="notice" />
    <div class="cb-grid">
      <form class="cb-card cb-fields" @submit.prevent="save">
        <h3>Thêm thông tin xác thực</h3>
        <label>
          URL máy chủ MCP
          <input v-model="endpoint" type="url" placeholder="https://example.org/mcp" maxlength="2048" required />
        </label>
        <label>
          Mã truy cập Bearer
          <input v-model="token" type="password" autocomplete="new-password" spellcheck="false" maxlength="4096" required />
        </label>
        <div class="cb-actions">
          <button class="primary" type="submit" :disabled="busy">Lưu thông tin xác thực</button>
        </div>
        <label v-if="reference">
          Mã tham chiếu mới
          <input :value="reference" readonly @focus="($event.target as HTMLInputElement).select()" />
        </label>
      </form>
      <form class="cb-card cb-fields" @submit.prevent="revoke">
        <h3>Thu hồi thông tin xác thực</h3>
        <label>
          Mã tham chiếu cần thu hồi
          <input v-model="revokeId" maxlength="160" spellcheck="false" required />
        </label>
        <div class="cb-actions">
          <button class="cb-btn-danger" type="submit" :disabled="busy">Thu hồi mã</button>
        </div>
      </form>
    </div>
  </div>
</template>
