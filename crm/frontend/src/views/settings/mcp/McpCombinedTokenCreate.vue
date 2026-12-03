<template>
  <section class="mcp-detail" aria-labelledby="mcp-token-create-heading">
    <h3 id="mcp-token-create-heading">{{ source ? 'Tạo token thay thế' : 'Tạo token MCP' }}</h3>
    <form id="mcp-token-form" class="mcp-form" @submit.prevent="preview">
      <fieldset class="mcp-form mcp-token-draft" :disabled="busy">
        <label for="mcp-token-label">Tên token
          <input id="mcp-token-label" v-model="label" ref="labelInput" required maxlength="80" autocomplete="off" />
        </label>
        <template v-if="source">
          <p>Thay thế <strong>{{ source.label }}</strong> cho {{ principalLabel }}.</p>
          <label for="mcp-token-replacement-mode">Quyền của token thay thế
            <select id="mcp-token-replacement-mode" v-model="replacementMode">
              <option value="copy">Sao chép quyền đã cấp</option>
              <option value="refresh">Cập nhật theo danh mục/mẫu hiện tại</option>
              <option value="custom">Tùy chỉnh từ quyền đã cấp</option>
            </select>
          </label>
          <p v-if="replacementMode === 'copy'" class="mcp-muted">Chỉ dùng công cụ, thao tác và nick đã cấp mà danh tính vẫn đủ quyền.</p>
          <template v-if="refreshTemplateMissing">
            <p class="mcp-muted">Mẫu đã lưu trữ hoặc chưa tải được. Có thể sao chép quyền đã cấp hoặc mở Tùy chỉnh.</p>
            <button type="button" @click="replacementMode = 'custom'">Mở Tùy chỉnh</button>
          </template>
        </template>
        <template v-else-if="canManage">
          <label for="mcp-token-owner">Danh tính được cấp token
            <select id="mcp-token-owner" v-model="owner">
              <option value="self">Tài khoản của tôi</option>
              <option value="user">Người dùng trong workspace</option>
              <option value="service">Tài khoản dịch vụ</option>
            </select>
          </label>
          <label v-if="owner !== 'self'" for="mcp-token-user">ID người dùng được ủy quyền
            <input id="mcp-token-user" v-model.trim="userId" required maxlength="160" autocomplete="off" />
          </label>
        </template>
        <p v-if="loading" role="status">Đang tải danh mục công cụ…</p>
        <div v-else-if="error" class="mcp-inline">
          <p role="alert">{{ catalogError }}</p>
          <button type="button" @click="reload">Thử lại</button>
        </div>

        <template v-if="catalog">
          <label v-if="!source" for="mcp-token-issuance-mode">Cách chọn quyền
            <select id="mcp-token-issuance-mode" v-model="mode">
              <option value="full">Toàn bộ quyền khả dụng</option>
              <option value="template">Dùng mẫu</option>
              <option value="custom">Tùy chỉnh</option>
            </select>
          </label>
          <template v-if="!source && mode === 'template'">
            <label for="mcp-token-template">Mẫu quyền
              <select id="mcp-token-template" v-model="templateId" required>
                <option value="" disabled>Chọn mẫu</option>
                <optgroup v-for="group in templateGroups" :key="group.label" :label="group.label">
                  <option v-for="item in group.items" :key="item.id" :value="item.id">{{ item.name }} · v{{ item.version }}</option>
                </optgroup>
              </select>
            </label>
            <p v-if="template?.description" class="mcp-muted">{{ template.description }}</p>
            <button v-if="template" type="button" @click="customizeTemplate">Sửa quyền trong Tùy chỉnh</button>
          </template>

          <template v-if="editingNickSelection">
            <label for="mcp-token-nick-mode">Phạm vi nick Zalo
              <select id="mcp-token-nick-mode" v-model="nickMode">
                <option value="none">Chỉ quyền Workspace</option>
                <option value="allEligible">Tất cả nick đủ điều kiện</option>
                <option value="selected">Chọn nick</option>
              </select>
            </label>
            <p class="mcp-muted">Lựa chọn nick áp dụng cho công cụ theo nick. Công cụ Workspace dùng quyền CRM hiện hành.</p>
            <fieldset v-if="nickMode === 'selected'" class="mcp-checklist mcp-picker">
              <legend>Nick Zalo</legend>
              <p v-if="!catalog.accounts?.length" class="mcp-muted">Danh tính đã chọn chưa có nick phù hợp.</p>
              <label v-for="account in catalog.accounts" :key="account.id" class="mcp-check">
                <input :id="'mcp-token-account-' + account.id" v-model="accountIds" type="checkbox" :value="account.id" />
                <span>{{ account.label }} <small class="mcp-muted">· {{ account.permissions.map(level => nickPermissionNames[level]).join(', ') }}</small></span>
              </label>
            </fieldset>
          </template>
          <TokenToolPicker v-if="customMode" v-model="custom" prefix="mcp-token" :groups="catalog.groups" />

          <label for="mcp-token-expiry">Thời hạn
            <select id="mcp-token-expiry" v-model="expiry">
              <option value="default">Mặc định ({{ Math.min(catalog.defaultTokenAgeDays, catalog.maxTokenAgeDays) }} ngày)</option>
              <option value="custom">Chọn ngày và giờ hết hạn</option>
              <option v-if="catalog.allowNonExpiringTokens" value="unlimited">Không hết hạn</option>
            </select>
          </label>
          <label v-if="expiry === 'custom'" for="mcp-token-expires-at">Hết hạn theo giờ thiết bị
            <input id="mcp-token-expires-at" v-model="expiresAt" type="datetime-local" required aria-describedby="mcp-token-expiry-help" />
            <small id="mcp-token-expiry-help" class="mcp-muted">Tối đa {{ catalog.maxTokenAgeDays }} ngày kể từ lúc cấp.</small>
          </label>
        </template>
      </fieldset>

      <p v-if="validation" ref="validationPanel" role="alert" tabindex="-1">{{ validation }}</p>

      <section v-if="review" id="mcp-token-review" ref="reviewPanel" class="mcp-detail mcp-token-review" tabindex="-1"
        aria-labelledby="mcp-token-review-heading">
        <h4 id="mcp-token-review-heading">Quyền sẽ cấp cho token</h4>
        <McpCombinedTokenReview :result="review.result" :accounts="catalog?.accounts ?? []"
          :principal-label="principalLabel" :default-expiry="review.input.expiresAt === undefined" />
        <p v-if="!review.result.tools.length" role="status">Không có công cụ đủ điều kiện. Hãy điều chỉnh lựa chọn.</p>
        <label v-else-if="review.result.requiresPartialConfirmation" class="mcp-check">
          <input id="mcp-token-accept-partial" v-model="acceptPartial" type="checkbox" :disabled="busy" />
          Cấp theo phần quyền đang hiển thị
        </label>
        <button type="button" :disabled="!mayIssue" @click="confirmIssue">Cấp token</button>
      </section>

      <div class="mcp-inline">
        <button v-if="catalog && !review" type="submit" :disabled="busy || previewing || !canPreview">
          {{ busy ? 'Đang tạo…' : previewing ? 'Đang xem trước…' : 'Xem trước quyền cấp' }}
        </button>
        <button v-if="canSaveTemplate && !source && draftTemplate" type="button" :disabled="busy" @click="$emit('saveTemplate', draftTemplate)">
          Lưu thành mẫu
        </button>
        <button type="button" :disabled="busy" @click="$emit('close')">Hủy</button>
      </div>
    </form>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, onMounted, ref, shallowRef, watch } from 'vue';
import { mcpSettingsApi, type McpAccessToken, type McpCombinedTokenCreate, type McpCombinedTokenPreview, type McpTokenNickSelection,
  type McpTokenPrincipal, type McpTokenSelection, type McpTokenTemplate, type McpTokenTemplateDraft, type McpToolSelection } from '@/api/mcp-settings';
import { mcpErrorCode, mcpErrorStatus, useMcpRead } from '@/composables/use-mcp-settings';
import { nickPermissionNames } from './mcp-labels';
import McpCombinedTokenReview from './McpCombinedTokenReview.vue';
import TokenToolPicker from './McpToolSelection.vue';

const props = defineProps<{
  canManage: boolean;
  canSaveTemplate: boolean;
  busy: boolean;
  catalogRevision: number;
  templates: McpTokenTemplate[];
  source?: McpAccessToken;
}>();
const emit = defineEmits<{
  create: [input: McpCombinedTokenCreate];
  saveTemplate: [input: McpTokenTemplateDraft];
  reloadTemplates: [];
  close: [];
}>();
const fullLabel = 'Toàn bộ quyền khả dụng';
const labelInput = ref<HTMLInputElement>();
const reviewPanel = ref<HTMLElement>();
const validationPanel = ref<HTMLElement>();
const label = ref(props.source ? props.source.label.slice(0, 69) + ' · Thay thế' : fullLabel);
const automaticLabel = ref(true);
const owner = ref<'self' | 'user' | 'service'>('self');
const userId = ref('');
const mode = ref<McpTokenSelection['mode']>('full');
const templateId = ref('');
const replacementMode = ref<'copy' | 'refresh' | 'custom'>('copy');
const replacementRequestId = props.source ? replacementId() : undefined;
const copySelection = (source?: McpAccessToken): McpToolSelection =>
  ({ groupIds: [], includeTools: source?.tools ?? [], excludeTools: [] });
const custom = ref<McpToolSelection>(copySelection(props.source));
const accountIds = ref<string[]>([...(props.source?.zaloAccountIds ?? [])]);
const nickMode = ref<McpTokenNickSelection['mode']>(accountIds.value.length ? 'selected' : 'none');
const expiry = ref('default');
const expiresAt = ref('');
const validation = ref('');
const acceptPartial = ref(false);
const review = shallowRef<{ input: McpCombinedTokenCreate; result: McpCombinedTokenPreview }>();
const previewing = ref(false);
let previewController: AbortController | undefined;

const principal = computed<McpTokenPrincipal | undefined>(() => {
  if (props.source) return { userId: props.source.userId, principalType: props.source.principalType };
  if (!props.canManage || owner.value === 'self') return {};
  if (userId.value) return { userId: userId.value, principalType: owner.value === 'service' ? 'service' : 'personal' };
});
const principalLabel = computed(() => {
  if (!principal.value?.userId) return 'Tài khoản của tôi';
  return (principal.value.principalType === 'service' ? 'Dịch vụ · ' : 'Người dùng · ') + principal.value.userId;
});
const { data: catalog, error, errorStatus, loading, reload } = useMcpRead(() => principal.value, mcpSettingsApi.tokenCatalog);
const catalogError = computed(() => [403, 404].includes(errorStatus.value ?? 0)
  ? 'Không có quyền cấp token cho danh tính này.'
  : 'Không thể tải danh mục công cụ.');
const template = computed(() => props.templates.find(item => item.id === templateId.value));
const templateGroups = computed(() => [
  { label: 'Mẫu tích hợp', items: props.templates.filter(item => item.source === 'builtin') },
  { label: 'Mẫu workspace', items: props.templates.filter(item => item.source === 'workspace') },
].filter(group => group.items.length));
const refreshTemplateId = computed(() => props.source?.selection?.mode === 'template' ? props.source.selection.templateId : undefined);
const refreshTemplate = computed(() => props.templates.find(item => item.id === refreshTemplateId.value));
const refreshTemplateMissing = computed(() => replacementMode.value === 'refresh' && refreshTemplateId.value && !refreshTemplate.value);
const customMode = computed(() => props.source ? replacementMode.value === 'custom' : mode.value === 'custom');
const editingNickSelection = computed(() => !props.source || replacementMode.value === 'custom');
const requestedSelection = computed<McpTokenSelection | undefined>(() => {
  if (props.source && replacementMode.value === 'copy') {
    const copy = copySelection(props.source);
    return copy.includeTools.length && copy.includeTools.length <= 512 ? { mode: 'custom', ...copy } : { mode: 'full' };
  }
  if (props.source && replacementMode.value === 'refresh') {
    if (refreshTemplateId.value) return fromTemplate(refreshTemplate.value);
    return props.source.selection ?? { mode: 'custom', ...copySelection(props.source) };
  }
  if (customMode.value) return { mode: 'custom', ...custom.value };
  return mode.value === 'template' ? fromTemplate(template.value) : { mode: 'full' };
});
const nickSelection = computed<McpTokenNickSelection>(() => {
  if (props.source && !editingNickSelection.value) {
    if (replacementMode.value === 'refresh' && props.source.nickSelection) return props.source.nickSelection;
    return props.source.zaloAccountIds.length ? { mode: 'selected', accountIds: props.source.zaloAccountIds } : { mode: 'none' };
  }
  return nickMode.value === 'selected' ? { mode: 'selected', accountIds: accountIds.value } : { mode: nickMode.value };
});
const canPreview = computed(() => {
  const selection = requestedSelection.value;
  return Boolean(catalog.value && principal.value && label.value.trim() && selection
    && (!customMode.value || custom.value.groupIds.length || custom.value.includeTools.length)
    && (nickSelection.value.mode !== 'selected' || nickSelection.value.accountIds.length));
});
const mayIssue = computed(() => Boolean(!props.busy && review.value?.result.tools.length
  && (!review.value.result.requiresPartialConfirmation || acceptPartial.value)));
const draftTemplate = computed<McpTokenTemplateDraft | undefined>(() => {
  const selectable = customMode.value && (custom.value.groupIds.length || custom.value.includeTools.length);
  const templateFields = { name: label.value, description: template.value?.description ?? '', requiredTools: [] };
  if (mode.value === 'template' && template.value) return {
    ...templateFields, ...toolSelection(template.value), requiredTools: template.value.requiredTools,
  };
  if (selectable) {
    const selected = new Set([
      ...custom.value.includeTools,
      ...(catalog.value?.groups.filter(group => custom.value.groupIds.includes(group.id))
        .flatMap(group => group.tools?.map(tool => tool.name) ?? []) ?? []),
    ]);
    for (const name of custom.value.excludeTools) selected.delete(name);
    return { ...templateFields, ...custom.value, requiredTools: template.value?.requiredTools.filter(name => selected.has(name)) ?? [] };
  }
  if (mode.value === 'full' && review.value?.result.tools.length) return {
    ...templateFields, groupIds: [], excludeTools: [],
    includeTools: review.value.result.tools.map(tool => tool.name),
  };
});

onMounted(() => labelInput.value?.focus());
watch(() => props.catalogRevision, reload);
watch(principal, () => { accountIds.value = []; }, { flush: 'sync' });
watch(catalog, value => {
  if (!value) return;
  if (editingNickSelection.value) pruneAccounts();
  if (!customMode.value) return;
  const validGroups = new Set(value.groups.map(group => group.id));
  const validTools = new Set(value.groups.flatMap(group => group.tools?.map(tool => tool.name) ?? []));
  custom.value = {
    groupIds: custom.value.groupIds.filter(id => validGroups.has(id)),
    includeTools: custom.value.includeTools.filter(name => validTools.has(name)),
    excludeTools: custom.value.excludeTools.filter(name => validTools.has(name)),
  };
}, { flush: 'sync' });
watch(replacementMode, () => { if (editingNickSelection.value) pruneAccounts(); }, { flush: 'sync' });
watch([catalog, requestedSelection], clearPreview, { flush: 'sync' });
watch([label, owner, userId, mode, templateId, custom, nickMode, accountIds, expiry, expiresAt, replacementMode], () => {
  clearPreview();
  validation.value = '';
}, { flush: 'sync' });
watch(label, () => { automaticLabel.value = false; }, { flush: 'sync' });
watch([mode, template], () => {
  if (!automaticLabel.value) return;
  label.value = mode.value === 'template' && template.value ? template.value.name : mode.value === 'full' ? fullLabel : label.value;
  automaticLabel.value = true;
});
onScopeDispose(clearPreview);

function replacementId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function pruneAccounts() {
  const accounts = new Set(catalog.value?.accounts?.map(account => account.id));
  accountIds.value = accountIds.value.filter(id => accounts.has(id));
}

function fromTemplate(item?: McpTokenTemplate): McpTokenSelection | undefined {
  if (item) return { mode: 'template', templateId: item.id, templateVersion: item.version };
}

function toolSelection(item: McpToolSelection): McpToolSelection {
  return { groupIds: item.groupIds, includeTools: item.includeTools, excludeTools: item.excludeTools };
}

function customizeTemplate() {
  if (!template.value) return;
  custom.value = toolSelection(template.value);
  mode.value = 'custom';
}

function clearPreview() {
  previewController?.abort();
  previewController = undefined;
  previewing.value = false;
  acceptPartial.value = false;
  review.value = undefined;
}

function showError(message: string) {
  validation.value = message;
  void nextTick(() => validationPanel.value?.focus());
}

function currentInput(): McpCombinedTokenCreate | undefined {
  const current = catalog.value;
  const selection = requestedSelection.value;
  if (!current || !selection || !canPreview.value) return;
  if (nickSelection.value.mode === 'selected' && nickSelection.value.accountIds.length > 100) {
    showError('Chọn tối đa 100 nick Zalo cho một token.');
    return;
  }
  if (selection.mode === 'custom' && (selection.includeTools.length > 512 || selection.excludeTools.length > 512)) {
    showError('Giảm số công cụ thêm hoặc loại trừ, hoặc chọn cả nhóm.');
    return;
  }
  let expiration: string | null | undefined;
  if (expiry.value === 'custom') {
    const end = Date.parse(expiresAt.value);
    const now = Date.now();
    if (!Number.isFinite(end) || end <= now || end - now > current.maxTokenAgeDays * 86_400_000) {
      showError('Chọn thời gian trong tương lai và trong giới hạn của workspace.');
      return;
    }
    expiration = new Date(end).toISOString();
  } else if (expiry.value === 'unlimited' && current.allowNonExpiringTokens) {
    expiration = null;
  }
  return {
    label: label.value.trim(), ...principal.value, selection, nickSelection: nickSelection.value,
    ...(expiration !== undefined && { expiresAt: expiration }),
    ...(props.source && replacementRequestId && { replacement: {
      sourceTokenId: props.source.id, sourceGeneration: props.source.generation, requestId: replacementRequestId,
      mode: replacementMode.value === 'copy' ? 'copy' : 'refresh',
    } }),
  };
}

async function preview() {
  if (props.busy || previewing.value || review.value) return;
  validation.value = '';
  const input = currentInput();
  if (!input) return;
  const controller = new AbortController();
  previewController = controller;
  previewing.value = true;
  try {
    const result = await mcpSettingsApi.previewCombinedToken(input, controller.signal);
    if (controller.signal.aborted) return;
    if (!result.selectionVersion) {
      showError('Không thể xác nhận quyền sẽ cấp. Hãy thử xem trước lại.');
      return;
    }
    review.value = { input, result };
    void nextTick(() => reviewPanel.value?.focus());
  } catch (error) {
    if (controller.signal.aborted) return;
    const status = mcpErrorStatus(error);
    const code = mcpErrorCode(error);
    if (code === 'MCP_TOKEN_TEMPLATE_CHANGED' || code === 'MCP_TOKEN_TEMPLATE_NOT_FOUND'
      || code === 'MCP_TOKEN_SELECTION_CHANGED' && input.selection.mode === 'template') {
      emit('reloadTemplates');
      showError('Mẫu đã thay đổi hoặc được lưu trữ. Kiểm tra mẫu rồi xem trước lại.');
    } else if (code === 'MCP_TOKEN_NICK_LIMIT') {
      showError('Có hơn 100 nick đủ điều kiện. Dùng Chọn nick để giới hạn phạm vi token.');
    } else if (code === 'MCP_TOKEN_REPLACEMENT_SOURCE_CHANGED' || status === 404 && props.source) {
      showError('Token cũ đã thay đổi hoặc không còn truy cập được. Hãy mở lại từ danh sách token.');
    } else if (status === 403) {
      showError('Danh tính hoặc nick đã chọn không đủ quyền cho các công cụ này.');
    } else if (status === 400 || status === 409 || status === 422) {
      showError('Quyền hoặc lựa chọn vừa thay đổi. Kiểm tra công cụ, nick và thời hạn.');
    } else {
      showError('Không thể xem trước quyền cấp. Hãy thử lại.');
    }
  } finally {
    if (previewController === controller) {
      previewController = undefined;
      previewing.value = false;
    }
  }
}

function confirmIssue() {
  const current = review.value;
  if (!current || !mayIssue.value || !currentInput()) return;
  const partial = current.result.requiresPartialConfirmation;
  clearPreview();
  emit('create', { ...current.input, selectionVersion: current.result.selectionVersion, ...(partial && { acceptPartial: true }) });
}
</script>
