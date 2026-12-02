<template>
  <p v-if="!approvalId" class="mcp-message">Mở liên kết từ ứng dụng MCP hoặc cuộc trò chuyện với Trợ lý để xem yêu cầu.</p>
  <p v-else-if="loading" class="mcp-message" role="status">Đang tải yêu cầu phê duyệt…</p>
  <div v-else-if="needsWebProof" class="mcp-message mcp-inline">
    <p role="alert">Đăng nhập lại vào CRM trên trình duyệt này để tiếp tục phê duyệt.</p>
    <RouterLink :to="loginLocation">Đăng nhập lại</RouterLink>
  </div>
  <div v-else-if="error" class="mcp-message mcp-inline">
    <p role="alert">{{ inaccessible ? 'Yêu cầu không còn khả dụng hoặc bạn không có quyền xem.' : 'Không thể tải yêu cầu phê duyệt.' }}</p>
    <button v-if="!inaccessible" type="button" @click="reload">Thử lại</button>
  </div>
  <section v-else-if="approval" class="mcp-detail" aria-labelledby="mcp-approval-heading">
    <div class="mcp-inline mcp-spread">
      <h3 id="mcp-approval-heading" ref="heading" tabindex="-1">{{ effect }}</h3>
      <span class="mcp-badge" :data-state="status" role="status">{{ statusLabels[status] || 'Chưa xác định' }}</span>
    </div>
    <dl class="mcp-metadata">
      <div v-if="preview?.recipient"><dt>{{ recipientLabel }}</dt><dd>{{ preview.recipient }}</dd></div>
      <div v-if="deletingReport && (details?.owner || details?.ownerId)"><dt>Chủ báo cáo</dt><dd>{{ details.owner || details.ownerId }}</dd></div>
      <div v-if="deletingReport && details?.version"><dt>Phiên bản báo cáo</dt><dd><code>{{ details.version }}</code></dd></div>
      <div v-if="details?.revision !== undefined">
        <dt>Phiên bản cấu hình</dt><dd>{{ details.revision }}<template v-if="details.nextRevision !== undefined"> → {{ details.nextRevision }}</template></dd>
      </div>
      <div v-if="details?.mode"><dt>Chế độ trực</dt><dd>{{ botModes[details.mode] || details.mode }}</dd></div>
      <div v-if="details?.accountIds?.length"><dt>ID các nick bị ảnh hưởng</dt><dd>{{ details.accountIds.join(', ') }}</dd></div>
      <div v-if="details?.recipientNick"><dt>Nick người nhận</dt><dd>{{ details.recipientNick }}</dd></div>
      <div v-if="details?.sender || details?.accountId"><dt>Tài khoản gửi</dt><dd>{{ details.sender || details.accountId }}</dd></div>
      <div v-if="details?.sharedContact"><dt>Liên hệ được chia sẻ</dt><dd>{{ details.sharedContact }}</dd></div>
      <div><dt>Mã thao tác</dt><dd><code>{{ approval.operationId }}</code></dd></div>
      <div><dt>Yêu cầu hết hạn</dt><dd><time :datetime="approval.expiresAt">{{ formatMcpTime(approval.expiresAt) }}</time></dd></div>
      <div v-if="approval.approvedBy"><dt>Người đã duyệt</dt><dd>{{ approval.approvedBy }}</dd></div>
      <div v-if="details?.mentions?.length"><dt>Người được nhắc tên</dt><dd>{{ details.mentions.map(mention => mention.label).join(', ') }}</dd></div>
      <div v-if="details?.stickerId !== undefined"><dt>Mã nhãn dán</dt><dd>{{ details.stickerId }} ({{ details.cateId }} / {{ details.type }})</dd></div>
      <div v-if="details?.filename"><dt>Tệp đính kèm</dt><dd>{{ details.filename }} ({{ details.mimeType }}, {{ details.size }} byte)</dd></div>
      <div v-if="details?.sha256"><dt>SHA-256 của tệp</dt><dd><code>{{ details.sha256 }}</code></dd></div>
      <div v-if="details?.count !== undefined"><dt>Số tệp sẽ bị xóa vĩnh viễn</dt><dd>{{ details.count }}</dd></div>
    </dl>
    <div v-if="preview?.text" class="mcp-message mcp-preview">
      <h4>Nội dung yêu cầu</h4>
      <p>{{ preview.text }}</p>
    </div>
    <div v-if="details?.replyText || details?.replyMessageId" class="mcp-message mcp-preview">
      <h4>Tin nhắn được trả lời</h4>
      <p>{{ details.replyText || details.replyMessageId }}</p>
    </div>
    <details v-if="details?.changedFields?.length || details?.tools?.length" class="mcp-advanced">
      <summary>Cấu hình và công cụ trong bản xuất bản</summary>
      <p v-if="details?.changedFields?.length">Trường đã đổi · {{ details.changedFields.join(', ') }}</p>
      <ul v-if="details?.tools?.length" class="mcp-item-results">
        <li v-for="tool in details.tools" :key="tool"><code>{{ tool }}</code></li>
      </ul>
    </details>
    <details v-if="details?.assetIds?.length" class="mcp-advanced">
      <summary>ID tệp sẽ bị xóa</summary>
      <ul class="mcp-item-results"><li v-for="assetId in details.assetIds" :key="assetId"><code>{{ assetId }}</code></li></ul>
    </details>
    <p v-if="status === 'approval_required' && !approval.canDecide" class="mcp-muted">Bạn không có quyền quyết định yêu cầu này.</p>
    <p v-if="status === 'dispatching'" class="mcp-muted">Thao tác đã được duyệt và đang được xử lý.</p>
    <p v-if="status === 'unknown'" class="mcp-muted">Dùng mã thao tác để đối soát trước khi gửi yêu cầu mới.</p>
    <div class="mcp-inline">
      <template v-if="canDecide">
        <button type="button" :disabled="Boolean(busy)" @click="decide('approve')">{{ busy === 'approve' ? 'Đang phê duyệt…' : 'Phê duyệt' }}</button>
        <button type="button" class="mcp-danger" :disabled="Boolean(busy)" @click="decide('reject')">{{ busy === 'reject' ? 'Đang từ chối…' : 'Từ chối' }}</button>
      </template>
      <button type="button" :disabled="Boolean(busy)" @click="refresh">Làm mới trạng thái</button>
    </div>
  </section>
  <p v-if="actionError" class="mcp-message" role="alert">{{ actionError }}</p>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { mcpSettingsApi, type McpApproval } from '@/api/mcp-settings';
import { mcpErrorCode, mcpErrorStatus, useMcpRead } from '@/composables/use-mcp-settings';
import { mcpApprovalLoginLocation } from '@/router/mcp-approval-link';
import { formatMcpTime } from './mcp-labels';

const props = defineProps<{ approvalId?: string }>();
const route = useRoute();
const loginLocation = computed(() => mcpApprovalLoginLocation(route));
const proofCode = 'MCP_APPROVAL_REQUIRES_WEB';
const { data: approval, error, errorStatus, errorCode, loading, reload } = useMcpRead(() => props.approvalId, mcpSettingsApi.approval);
const decisionNeedsProof = ref(false);
const needsWebProof = computed(() => errorCode.value === proofCode || decisionNeedsProof.value);
const inaccessible = computed(() => errorStatus.value === 403 || errorStatus.value === 404);
const statusLabels: Record<McpApproval['status'], string> = {
  approval_required: 'Chờ phê duyệt', dispatching: 'Đang thực hiện', success: 'Đã thực hiện',
  rejected: 'Đã từ chối', expired: 'Đã hết hạn', denied: 'Đã bị chặn', unknown: 'Chưa xác định kết quả',
};
const effectLabels: Record<string, string> = {
  send_message: 'Gửi tin nhắn Zalo', send_sticker: 'Gửi nhãn dán Zalo', send_link: 'Gửi liên kết qua Zalo',
  send_attachment: 'Gửi tệp qua Zalo', send_contact_card: 'Chia sẻ danh thiếp Zalo', send_handoff: 'Gửi lời giới thiệu qua Zalo',
  empty_media_trash: 'Xóa vĩnh viễn tệp trong thùng rác', delete_saved_report: 'Xóa báo cáo đã lưu',
  publish_chatbot_assistant: 'Xuất bản Trợ lý AI', enable_chatbot_bot: 'Bật bot trực', disable_chatbot_bot: 'Tắt bot trực',
};
const botModes: Record<string, string> = { human: 'Nhân viên', draft: 'Gợi ý', auto: 'Tự động' };
const heading = ref<HTMLElement>();
const now = ref(Date.now());
const deadline = computed(() => Date.parse(approval.value?.expiresAt ?? ''));
const status = computed<McpApproval['status']>(() => {
  const current = approval.value?.status ?? 'unknown';
  return current === 'approval_required' && deadline.value <= now.value ? 'expired' : current;
});
const preview = computed(() => status.value === 'approval_required' ? approval.value?.preview : undefined);
const effect = computed(() => {
  const name = preview.value?.effect || approval.value?.tool;
  return (name && (effectLabels[name] || name)) || 'Thao tác MCP';
});
const details = computed(() => preview.value?.details);
const deletingReport = computed(() => preview.value?.effect === 'delete_saved_report');
const recipientLabel = computed(() => {
  if (deletingReport.value) return 'Báo cáo đã lưu';
  if (preview.value?.effect === 'publish_chatbot_assistant') return 'Trợ lý';
  if (preview.value?.effect === 'enable_chatbot_bot' || preview.value?.effect === 'disable_chatbot_bot') return 'Bot trực';
  return 'Đối tượng nhận';
});
const canDecide = computed(() => status.value === 'approval_required' && Number.isFinite(deadline.value)
  && approval.value?.canDecide && approval.value.expectedVersion && approval.value.preview);
const busy = ref<'approve' | 'reject' | ''>('');
const actionError = ref('');
let mounted = true;
onScopeDispose(() => { mounted = false; });

watch(deadline, (expiresAt, _, onCleanup) => {
  let timer: ReturnType<typeof setTimeout>;
  const check = () => {
    now.value = Date.now();
    if (expiresAt > now.value) timer = setTimeout(check, Math.min(expiresAt - now.value, 2_147_483_647));
  };
  onCleanup(() => clearTimeout(timer));
  check();
}, { immediate: true });

function refresh() {
  actionError.value = '';
  reload();
}

async function decide(action: 'approve' | 'reject') {
  now.value = Date.now();
  const current = approval.value;
  if (!current?.expectedVersion || !canDecide.value || busy.value) return;
  busy.value = action;
  actionError.value = '';
  try {
    const result = action === 'approve'
      ? await mcpSettingsApi.approve(current.approvalId, current.expectedVersion)
      : await mcpSettingsApi.reject(current.approvalId);
    if (mounted) {
      approval.value = result;
      void nextTick(() => heading.value?.focus());
    }
  } catch (error) {
    if (!mounted) return;
    if (mcpErrorCode(error) === proofCode) {
      decisionNeedsProof.value = true;
      approval.value = undefined;
      return;
    }
    const code = mcpErrorStatus(error);
    actionError.value = code === 403 ? 'Bạn không còn quyền quyết định yêu cầu này.'
      : code === 409 || code === 410 ? 'Yêu cầu đã thay đổi. Hãy kiểm tra trạng thái mới.'
        : 'Không thể xác nhận kết quả. Hệ thống đang tải lại trạng thái.';
    reload();
  } finally {
    busy.value = '';
  }
}
</script>
