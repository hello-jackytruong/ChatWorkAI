<template>
  <div class="mcp-inline mcp-spread">
    <div class="mcp-inline">
      <button v-if="canCreate && !creating && !secret" ref="createButton" type="button" class="mcp-primary" :disabled="!!pending" @click="creating = true">
        <Plus :size="15" aria-hidden="true" />Tạo token
      </button>
      <p v-if="!capabilities.workspaceEnabled" class="mcp-muted">MCP đang tạm dừng. Bạn vẫn có thể xem và thu hồi token.</p>
      <p v-else-if="!capabilities.patEnabled || !capabilities.patIssuanceEnabled" class="mcp-muted">Hiện không thể cấp hoặc xoay token.</p>
    </div>
  </div>

  <McpCombinedTokenCreate v-if="creating && canCreate && capabilities.patCombinedEnabled"
    :key="sourceToken?.id || 'new'" :can-manage="capabilities.canManage" :can-save-template="canManageTemplates"
    :busy="pending === 'create'" :catalog-revision="catalogRevision" :templates="templates?.items ?? []" :source="sourceToken"
    @create="create" @save-template="templateDraft = $event" @reload-templates="reloadTemplates" @close="closeCreate"
  />
  <McpTokenCreate
    v-else-if="creating && canCreate" :can-manage="capabilities.canManage" :busy="pending === 'create'"
    :catalog-revision="catalogRevision"
    @create="create" @close="closeCreate"
  />
  <section v-if="secret" ref="secretPanel" class="mcp-detail mcp-secret-card" tabindex="-1" aria-labelledby="mcp-token-secret-title">
    <h3 id="mcp-token-secret-title">Token mới đã được tạo</h3>
    <p>Sao chép token để lưu vào kho bí mật. Sau khi đóng, bạn sẽ chỉ thấy mã nhận diện.</p>
    <code id="mcp-token-secret" class="mcp-secret" translate="no">{{ secret }}</code>
    <div v-if="revealedSource" class="mcp-review-section">
      <ol class="mcp-item-results">
        <li>Sao chép token và thay Bearer token trong cấu hình ứng dụng MCP.</li>
        <li>Chạy thử một công cụ đọc bằng token mới.</li>
        <li v-if="mayRevoke(revealedSource)">
          <a :href="'#mcp-token-' + revealedSource.id" @click.prevent="jumpToSource">Thu hồi token cũ sau khi chuyển xong</a>
        </li>
      </ol>
    </div>
    <div class="mcp-inline">
      <button type="button" class="mcp-primary" @click="copySecret"><Copy :size="14" aria-hidden="true" />Sao chép token</button>
      <button type="button" @click="closeReveal">Đóng</button>
    </div>
    <p v-if="copyError" role="alert">Không thể sao chép tự động. Hãy chọn và sao chép mã token.</p>
    <p v-else-if="copied" role="status">Đã sao chép token.</p>
  </section>

  <details class="mcp-detail mcp-config">
    <summary>Cấu hình Codex và ứng dụng MCP</summary>
    <p>Chọn Streamable HTTP, sử dụng địa chỉ MCP bên dưới và lấy Bearer token từ kho bí mật hoặc biến môi trường <code>ZALOCRM_MCP_TOKEN</code>.</p>
    <pre><code>{{ config }}</code></pre>
    <div class="mcp-inline">
      <button type="button" class="mcp-btn-sm" @click="copyConfig">
        <Copy :size="13" aria-hidden="true" />{{ configCopied ? 'Đã sao chép cấu hình' : 'Sao chép cấu hình' }}
      </button>
    </div>
  </details>

  <p v-if="actionError" ref="errorPanel" class="mcp-message" role="alert" tabindex="-1">{{ actionError }}</p>
  <p v-if="actionSuccess" class="mcp-message" role="status">{{ actionSuccess }}</p>

  <McpTokenTemplates v-if="showTemplates" :can-manage="canManageTemplates" :items="templates?.items ?? []"
    :loading="loadingTemplates" :error="templateError" :draft="templateDraft"
    @reload="reloadTemplates" @close-draft="templateDraft = undefined" />

  <div v-if="scope === 'workspace' || (data?.items.length ?? 0) > 0" class="mcp-filter-card">
    <form v-if="scope === 'workspace'" class="mcp-filters" @submit.prevent="apply({ userId: filterUser })">
      <label for="mcp-token-filter-user">
        ID người dùng
        <input id="mcp-token-filter-user" v-model="filterUser" type="search" placeholder="Nhập ID người dùng..." />
      </label>
      <div class="mcp-filter-actions">
        <button type="submit" class="mcp-primary"><Search :size="14" aria-hidden="true" />Lọc token</button>
        <button
          v-if="filterUser"
          type="button"
          class="mcp-btn-ghost mcp-btn-sm"
          @click="filterUser = ''; apply({ userId: '' })"
        >
          <X :size="13" aria-hidden="true" />Xóa lọc
        </button>
      </div>
    </form>
    <div class="mcp-pills-bar" role="group" aria-label="Lọc trạng thái token">
      <button
        v-for="[key, label] in [
          ['all', 'Tất cả'],
          ['active', 'Đang hoạt động'],
          ['expired', 'Đã hết hạn'],
          ['revoked', 'Đã thu hồi'],
        ]"
        :key="key"
        type="button"
        class="mcp-pill"
        :class="{ 'is-active': tokenStatusFilter === key }"
        @click="tokenStatusFilter = key"
      >
        {{ label }}
      </button>
    </div>
  </div>
  <p v-if="loading" class="mcp-message" role="status">Đang tải token…</p>
  <div v-else-if="error" class="mcp-message mcp-inline">
    <p role="alert">Không thể tải token MCP.</p>
    <button type="button" @click="reload">Thử lại</button>
  </div>
  <ul v-else-if="filteredTokens.length" class="mcp-list" aria-label="Danh sách token MCP">
    <li v-for="token in filteredTokens" :key="token.id" :id="'mcp-token-' + token.id" class="mcp-row">
      <div class="mcp-inline mcp-spread">
        <div>
          <h3>{{ token.label }}</h3>
          <p class="mcp-muted"><code>{{ token.fingerprint }}</code></p>
        </div>
        <span class="mcp-badge" :data-state="token.status">{{ statuses[token.status] || 'Chưa xác định' }}</span>
      </div>
      <dl class="mcp-metadata">
        <div v-if="scope === 'workspace'"><dt>Chủ token</dt><dd>{{ token.userId }}</dd></div>
        <div><dt>Danh tính</dt><dd>{{ token.principalType === 'service' ? 'Dịch vụ' : 'Cá nhân' }}</dd></div>
        <div><dt>Nhóm công cụ</dt><dd>{{ token.toolGroups.map(group => tokenGroupNames[group] || group).join(', ') }}</dd></div>
        <div><dt>Quyền MCP</dt><dd><code>{{ token.scopes.join(', ') }}</code></dd></div>
        <div><dt>Loại phạm vi</dt><dd>{{ tokenScopeModes[token.scopeMode ?? (token.zaloAccountIds.length ? 'nick' : 'workspace')] }}</dd></div>
        <div v-if="token.zaloAccountIds.length"><dt>Nick Zalo được cấp</dt><dd><code>{{ token.zaloAccountIds.join(', ') }}</code></dd></div>
        <div><dt>Hết hạn</dt><dd>{{ token.expiresAt ? formatMcpTime(token.expiresAt) : 'Không hết hạn' }}</dd></div>
        <div><dt>Dùng gần nhất</dt><dd>{{ formatMcpTime(token.lastUsedAt) }}</dd></div>
        <div v-if="token.replacementOf"><dt>Thay thế token</dt><dd><code>{{ token.replacementOf }}</code></dd></div>
        <div v-if="token.revokedReason"><dt>Lý do thu hồi</dt><dd>{{ revokeReasons[token.revokedReason] || token.revokedReason }}</dd></div>
      </dl>
      <details v-if="token.tools.length" class="mcp-advanced">
        <summary>Công cụ được cấp ({{ token.tools.length }})</summary>
        <ul class="mcp-item-results"><li v-for="tool in token.tools" :key="tool"><code>{{ tool }}</code></li></ul>
      </details>
      <div v-if="mayReplace(token) || mayRotate(token) || mayRevoke(token)" class="mcp-inline">
        <button v-if="mayReplace(token)" type="button" class="mcp-btn-sm" :disabled="!!pending || !!secret || creating"
          :aria-label="`Tạo token thay thế ${token.label}`" @click="startReplacement(token)">Tạo token thay thế</button>
        <button v-if="mayRotate(token)" type="button" class="mcp-btn-sm" :disabled="!!pending || !!secret" :aria-label="`Xoay token ${token.label}`" @click="manage(token, 'rotate')">Xoay token</button>
        <button v-if="mayRevoke(token)" type="button" class="mcp-danger mcp-btn-sm" data-mcp-token-revoke :disabled="!!pending || !!secret" :aria-label="`Thu hồi token ${token.label}`" @click="manage(token, 'revoke')">Thu hồi token</button>
      </div>
    </li>
  </ul>
  <p v-else class="mcp-message" role="status">
    {{ data?.items.length ? 'Không có token phù hợp bộ lọc.' : 'Chưa có token MCP trong phạm vi này.' }}
  </p>
  <McpPagination :page="page" :has-next="Boolean(data?.nextCursor)" :loading="loading" @previous="previous" @next="next" />
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef } from 'vue';
import { isAxiosError } from 'axios';
import { Copy, Plus, Search, X } from 'lucide-vue-next';
import { mcpSettingsApi, type McpAccessToken, type McpCapabilities, type McpCombinedTokenCreate as CombinedTokenInput,
  type McpScope, type McpTokenCreate as TokenInput, type McpTokenTemplateDraft } from '@/api/mcp-settings';
import { useConfirm } from '@/composables/use-confirm';
import { mcpErrorCode, mcpErrorStatus, useMcpPage, useMcpRead } from '@/composables/use-mcp-settings';
import { useAuthStore } from '@/stores/auth';
import { connectionStatuses, formatMcpTime, tokenGroupNames, tokenScopeModes } from './mcp-labels';
import McpPagination from './McpPagination.vue';
import McpTokenCreate from './McpTokenCreate.vue';
import McpCombinedTokenCreate from './McpCombinedTokenCreate.vue';
import McpTokenTemplates from './McpTokenTemplates.vue';

const props = defineProps<{ scope: McpScope; capabilities: McpCapabilities }>();
const auth = useAuthStore();
const { confirm } = useConfirm();
const { data, error, loading, reload, page, apply, next, previous } = useMcpPage(props.scope, mcpSettingsApi.tokens);
const filterUser = ref('');
const tokenStatusFilter = ref('all');
const filteredTokens = computed(() => {
  const list = data.value?.items ?? [];
  if (tokenStatusFilter.value === 'all') return list;
  return list.filter((t) => t.status === tokenStatusFilter.value);
});
const configCopied = ref(false);
async function copyConfig() {
  try {
    await navigator.clipboard.writeText(config.value);
    configCopied.value = true;
    setTimeout(() => { configCopied.value = false; }, 1800);
  } catch {
    configCopied.value = false;
  }
}
const creating = ref(false);
const catalogRevision = ref(0);
const createButton = ref<HTMLButtonElement>();
const secretPanel = ref<HTMLElement>();
const errorPanel = ref<HTMLElement>();
const sourceToken = shallowRef<McpAccessToken>();
const revealedSource = shallowRef<McpAccessToken>();
const templateDraft = shallowRef<McpTokenTemplateDraft>();
const secret = ref('');
const copyError = ref(false);
const copied = ref(false);
const actionError = ref('');
const actionSuccess = ref('');
const pending = ref('');
const statuses: Record<string, string> = { ...connectionStatuses, disabled: 'Đang tắt' };
const revokeReasons: Record<string, string> = { token_expiry_policy: 'Chính sách thời hạn của workspace', token_revoked: 'Người dùng thu hồi' };
let mounted = true;
let lastAction: HTMLElement | null = null;
let revealVersion = 0;

const rolloutReady = computed(() => props.capabilities.workspaceEnabled && props.capabilities.patEnabled && props.capabilities.patIssuanceEnabled);
const canCreate = computed(() => Boolean(rolloutReady.value && props.capabilities.canCreateToken));
const canManageTemplates = computed(() => Boolean(props.capabilities.canManage && props.capabilities.patCombinedEnabled));
const showTemplates = computed(() => Boolean(props.capabilities.patCombinedEnabled && (props.capabilities.canCreateToken || canManageTemplates.value)));
const { data: templates, loading: loadingTemplates, error: templateError, reload: reloadTemplates } =
  useMcpRead(() => showTemplates.value ? true : undefined, (_, signal) => mcpSettingsApi.tokenTemplates(signal));
const config = computed(() => {
  const url = props.capabilities.mcpUrl || new URL('/mcp', window.location.origin).href;
  return `[mcp_servers.zalocrm]\nurl = ${JSON.stringify(url)}\nbearer_token_env_var = "ZALOCRM_MCP_TOKEN"`;
});

function clearReveal() {
  revealVersion++;
  secret.value = '';
  revealedSource.value = undefined;
  copied.value = false;
  copyError.value = false;
}

window.addEventListener('pagehide', clearReveal);
onScopeDispose(() => {
  mounted = false;
  clearReveal();
  window.removeEventListener('pagehide', clearReveal);
});

function closeCreate() {
  const action = sourceToken.value ? lastAction : createButton.value;
  creating.value = false;
  sourceToken.value = undefined;
  void nextTick(() => (action?.isConnected ? action : createButton.value)?.focus());
}

function closeReveal() {
  clearReveal();
  void nextTick(() => (lastAction?.isConnected ? lastAction : createButton.value)?.focus());
}

async function copySecret() {
  const current = secret.value;
  try {
    await navigator.clipboard.writeText(current);
    if (secret.value === current) {
      copied.value = true;
      copyError.value = false;
    }
  } catch {
    if (secret.value === current) copyError.value = true;
  }
}

function mayRevoke(token: McpAccessToken) {
  return token.status !== 'revoked' && (props.capabilities.canManage || token.userId === auth.user?.id);
}

function mayReplace(token: McpAccessToken) {
  const ownServiceToken = token.principalType === 'service' && token.userId === auth.user?.id;
  return props.capabilities.patCombinedEnabled && canCreate.value && !ownServiceToken
    && mayRevoke(token) && ['active', 'expired'].includes(token.status);
}

function startReplacement(token: McpAccessToken) {
  if (!mayReplace(token) || creating.value || secret.value || pending.value) return;
  beginAction();
  sourceToken.value = token;
  creating.value = true;
}

function jumpToSource() {
  const token = revealedSource.value;
  if (!token) return;
  if (data.value?.items.some(item => item.id === token.id)) tokenStatusFilter.value = 'all';
  clearReveal();
  void nextTick(() => {
    const button = document.getElementById('mcp-token-' + token.id)?.querySelector<HTMLButtonElement>('[data-mcp-token-revoke]');
    if (button) button.focus();
    else void manage(token, 'revoke');
  });
}

function mayRotate(token: McpAccessToken) {
  if (token.scopeMode && !props.capabilities.patCombinedEnabled) return false;
  return ['active', 'expired'].includes(token.status) && rolloutReady.value && props.capabilities.canRotateToken && mayRevoke(token);
}

function beginAction() {
  actionError.value = '';
  actionSuccess.value = '';
  lastAction = document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

function reveal(value: string, source?: McpAccessToken) {
  secret.value = value;
  revealedSource.value = source;
  void nextTick(() => secretPanel.value?.focus());
}

function mutationFailure(error: unknown) {
  const status = mcpErrorStatus(error);
  actionError.value = status === 403 ? 'Bạn không có quyền thực hiện thao tác này.'
    : status === 409 ? pending.value === 'create'
      ? 'Quyền cấp token vừa thay đổi. Kiểm tra danh mục mới và xem trước quyền.'
      : 'Token hoặc chính sách vừa thay đổi. Hãy kiểm tra trạng thái mới.'
      : status === 400 || status === 422 ? 'Thông tin cấp token không hợp lệ. Kiểm tra nhóm công cụ, tài khoản và thời hạn.'
        : 'Không thể xác nhận kết quả. Hãy kiểm tra danh sách token.';
}

async function create(input: TokenInput | CombinedTokenInput) {
  if (!canCreate.value || pending.value || secret.value) return;
  pending.value = 'create';
  const source = sourceToken.value;
  if (source) {
    actionError.value = '';
    actionSuccess.value = '';
  } else beginAction();
  const version = revealVersion;
  try {
    const issued = await mcpSettingsApi.createToken(input);
    if (!mounted) return;
    creating.value = false;
    sourceToken.value = undefined;
    if (version === revealVersion) reveal(issued.secret, source);
    reload();
  } catch (error) {
    if (mounted) {
      const status = mcpErrorStatus(error);
      const code = mcpErrorCode(error);
      if (status === 403 || status === 409) catalogRevision.value++;
      if ('selection' in input && status === 409) reloadTemplates();
      mutationFailure(error);
      if (code === 'MCP_TOKEN_REPLACEMENT_EXISTS') {
        const tokenId = isAxiosError<{ tokenId?: string }>(error) ? error.response?.data?.tokenId : undefined;
        actionError.value = 'Bản thay thế đã được cấp. Kiểm tra token được liên kết trong danh sách.'
          + (tokenId ? ' ID token ' + tokenId + '.' : '');
        closeCreate();
      } else if (code === 'MCP_TOKEN_REPLACEMENT_SOURCE_CHANGED') {
        actionError.value = 'Token cũ đã thay đổi hoặc được thu hồi. Hãy mở lại từ danh sách token.';
        closeCreate();
      }
      if ('selection' in input) void nextTick(() => errorPanel.value?.focus());
      reload();
    }
  } finally {
    pending.value = '';
  }
}

async function manage(token: McpAccessToken, action: 'rotate' | 'revoke') {
  const mayAct = () => action === 'rotate' ? mayRotate(token) : mayRevoke(token);
  if (!mayAct() || pending.value || secret.value) return;
  beginAction();
  pending.value = action;
  try {
    const rotate = action === 'rotate';
    const label = rotate ? 'Xoay token' : 'Thu hồi token';
    const approved = await confirm({
      title: `${label} MCP?`,
      message: rotate
        ? `Mã hiện tại của ${token.label} sẽ hết hiệu lực ngay. Hãy cập nhật lại ứng dụng bằng mã mới.`
        : `Ứng dụng dùng ${token.label} sẽ mất quyền truy cập qua token này.`,
      confirmText: label,
      tone: 'danger',
    });
    if (!approved || !mounted || !mayAct()) return;
    const scope = props.scope === 'workspace' && props.capabilities.canManage ? 'workspace' : 'mine';
    if (rotate) {
      const version = revealVersion;
      const issued = await mcpSettingsApi.rotateToken(token.id, scope, token.generation);
      if (mounted && version === revealVersion) reveal(issued.secret);
    } else {
      await mcpSettingsApi.revokeToken(token.id, scope);
      actionSuccess.value = 'Đã thu hồi token.';
    }
    if (mounted) reload();
  } catch (error) {
    if (mounted) {
      mutationFailure(error);
      reload();
    }
  } finally {
    pending.value = '';
  }
}
</script>
