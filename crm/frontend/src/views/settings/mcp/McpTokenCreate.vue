<template>
  <section class="mcp-detail" aria-labelledby="mcp-token-create-heading">
    <h3 id="mcp-token-create-heading">Tạo token MCP</h3>
    <form id="mcp-token-form" class="mcp-form" @submit.prevent="preview">
      <fieldset class="mcp-form mcp-token-draft" :disabled="busy">
        <label for="mcp-token-label">Tên token
          <input id="mcp-token-label" v-model="label" ref="labelInput" required maxlength="80" autocomplete="off" />
        </label>
        <template v-if="canManage">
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
        <template v-else-if="catalog?.groups.length">
          <label for="mcp-token-scope">Loại phạm vi
            <select id="mcp-token-scope" v-model="scope">
              <option value="workspace">Workspace</option>
              <option value="nick">Theo nick Zalo</option>
            </select>
          </label>
          <McpTokenCatalogPicker :scope="scope" :groups="groups" :accounts="catalog.accounts ?? []"
            v-model:tools-selected="toolNames" v-model:accounts-selected="accountIds"
          />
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
        <p v-else-if="catalog" role="status">Danh mục công cụ đang trống.</p>
      </fieldset>

      <p v-if="validation" role="alert">{{ validation }}</p>

      <section v-if="review" id="mcp-token-review" ref="reviewPanel" class="mcp-detail mcp-token-review" tabindex="-1" aria-labelledby="mcp-token-review-heading">
        <h4 id="mcp-token-review-heading">Quyền sẽ cấp cho token</h4>
        <dl class="mcp-metadata">
          <div><dt>Danh tính</dt><dd>{{ principalLabel }}</dd></div>
          <div><dt>Phạm vi</dt><dd>{{ review.result.zaloAccountIds.length ? 'Theo nick Zalo' : 'Workspace' }}</dd></div>
          <div v-if="review.result.zaloAccountIds.length"><dt>Nick Zalo</dt><dd>{{ reviewedAccounts.join(', ') }}</dd></div>
          <div><dt>Nhóm công cụ</dt><dd>{{ reviewedGroups.join(', ') }}</dd></div>
          <div><dt>Quyền MCP</dt><dd><code>{{ review.result.scopes.join(', ') }}</code></dd></div>
          <div>
            <dt>{{ review.input.expiresAt === undefined ? 'Hết hạn dự kiến' : 'Hết hạn' }}</dt>
            <dd>
              <time v-if="review.result.expiresAt" :datetime="review.result.expiresAt">{{ formatMcpTime(review.result.expiresAt) }}</time>
              <template v-else>Không hết hạn</template>
            </dd>
          </div>
        </dl>
        <ul class="mcp-item-results" :aria-label="reviewedTools.length + ' công cụ sẽ cấp'">
          <li v-for="tool in reviewedTools" :key="tool">
            <code>{{ tool }}</code>
            <small v-if="review.result.automaticTools?.includes(tool)" class="mcp-muted"> · Tự động cấp</small>
            <small v-else-if="approvalTools.has(tool)" class="mcp-muted"> · Cần duyệt trên CRM</small>
          </li>
        </ul>
        <button type="button" :disabled="busy" @click="confirmIssue">Cấp token</button>
      </section>
      <div class="mcp-inline">
        <button v-if="catalog?.groups.length && !review" type="submit" :disabled="busy || previewing || !canPreview">
          {{ busy ? 'Đang tạo…' : previewing ? 'Đang xem trước…' : 'Xem trước quyền cấp' }}
        </button>
        <button type="button" :disabled="busy" @click="$emit('close')">Hủy</button>
      </div>
    </form>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { mcpSettingsApi, type McpTokenCreate, type McpTokenPreview, type McpTokenPrincipal } from '@/api/mcp-settings';
import { mcpErrorStatus, useMcpRead } from '@/composables/use-mcp-settings';
import { formatMcpTime, tokenGroupNames } from './mcp-labels';
import McpTokenCatalogPicker from './McpTokenCatalogPicker.vue';

const props = defineProps<{ canManage: boolean; busy: boolean; catalogRevision: number }>();
const emit = defineEmits<{ create: [input: McpTokenCreate]; close: [] }>();
const labelInput = ref<HTMLInputElement>();
const reviewPanel = ref<HTMLElement>();
const label = ref('');
const owner = ref<'self' | 'user' | 'service'>('self');
const userId = ref('');
const scope = ref<'workspace' | 'nick'>('workspace');
const toolNames = ref<string[]>([]);
const accountIds = ref<string[]>([]);
const expiry = ref('default');
const expiresAt = ref('');
const validation = ref('');
const review = shallowRef<{ input: McpTokenCreate; result: McpTokenPreview }>();
const previewing = ref(false);
let previewController: AbortController | undefined;

const principal = computed<McpTokenPrincipal | undefined>(() => {
  if (!props.canManage || owner.value === 'self') return {};
  if (userId.value) return { userId: userId.value, principalType: owner.value === 'service' ? 'service' : 'personal' };
});
const principalLabel = computed(() => {
  if (!principal.value?.userId) return 'Tài khoản của tôi';
  return (owner.value === 'service' ? 'Dịch vụ · ' : 'Người dùng · ') + principal.value.userId;
});
const { data: catalog, error, errorStatus, loading, reload } = useMcpRead(() => principal.value, mcpSettingsApi.tokenCatalog);
const catalogError = computed(() => [403, 404].includes(errorStatus.value ?? 0)
  ? 'Không có quyền cấp token cho danh tính này.'
  : 'Không thể tải danh mục công cụ.');
const groups = computed(() => catalog.value?.groups.filter(group => Boolean(group.requiresAccountRestriction) === (scope.value === 'nick')) ?? []);
const selected = computed(() => groups.value.flatMap(group => (group.tools ?? [])
  .filter(tool => tool.available && toolNames.value.includes(tool.name)).map(tool => ({ group, tool }))));
const approvalTools = computed(() => new Set(selected.value.filter(({ tool }) => tool.requiresApproval).map(({ tool }) => tool.name)));
const canPreview = computed(() => Boolean(catalog.value && principal.value && label.value.trim() && selected.value.length
  && (scope.value === 'workspace' || accountIds.value.length)));
const reviewedAccounts = computed(() => review.value?.result.zaloAccountIds.map(id =>
  catalog.value?.accounts?.find(account => account.id === id)?.label || id) ?? []);
const reviewedGroups = computed(() => review.value?.result.toolGroups.map(id =>
  tokenGroupNames[id] || catalog.value?.groups.find(group => group.id === id)?.label || id) ?? []);
const reviewedTools = computed(() => [...new Set([...(review.value?.result.tools ?? []), ...(review.value?.result.automaticTools ?? [])])]);

watch(labelInput, input => input?.focus(), { flush: 'post' });
watch(() => props.catalogRevision, reload);
watch([catalog, principal, scope], () => {
  toolNames.value = [];
  accountIds.value = [];
}, { flush: 'sync' });
watch([label, principal, catalog, scope, toolNames, accountIds, expiry, expiresAt], () => {
  clearPreview();
  validation.value = '';
}, { flush: 'sync' });
onScopeDispose(clearPreview);

function clearPreview() {
  previewController?.abort();
  previewController = undefined;
  previewing.value = false;
  review.value = undefined;
}

function currentInput(): McpTokenCreate | undefined {
  const current = catalog.value;
  if (!current || !canPreview.value) return;
  let expiration: string | null | undefined;
  if (expiry.value === 'custom') {
    const end = Date.parse(expiresAt.value);
    const now = Date.now();
    if (!Number.isFinite(end) || end <= now || end - now > current.maxTokenAgeDays * 86_400_000) {
      validation.value = 'Chọn thời gian trong tương lai và trong giới hạn của workspace.';
      return;
    }
    expiration = new Date(end).toISOString();
  } else if (expiry.value === 'unlimited' && current.allowNonExpiringTokens) {
    expiration = null;
  }
  return {
    label: label.value.trim(),
    ...principal.value,
    toolGroups: [...new Set(selected.value.map(({ group }) => group.id))],
    toolNames: selected.value.map(({ tool }) => tool.name),
    scopes: [...new Set(selected.value.map(({ tool }) => tool.scope))],
    ...(scope.value === 'nick' && { zaloAccountIds: [...accountIds.value] }),
    ...(expiration !== undefined && { expiresAt: expiration }),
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
    const result = await mcpSettingsApi.previewToken(input, controller.signal);
    if (controller.signal.aborted) return;
    if (!result.selectionVersion) {
      validation.value = 'Không thể xác nhận quyền sẽ cấp. Hãy thử xem trước lại.';
      return;
    }
    review.value = { input, result };
    void nextTick(() => reviewPanel.value?.focus());
  } catch (error) {
    if (!controller.signal.aborted) {
      const status = mcpErrorStatus(error);
      validation.value = status === 403 ? 'Danh tính hoặc nick đã chọn không đủ quyền cho các công cụ này.'
        : status === 400 || status === 409 || status === 422 ? 'Quyền hoặc lựa chọn vừa thay đổi. Kiểm tra công cụ, nick và thời hạn.'
          : 'Không thể xem trước quyền cấp. Hãy thử lại.';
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
  if (!current || props.busy || !currentInput()) return;
  clearPreview();
  emit('create', { ...current.input, selectionVersion: current.result.selectionVersion });
}
</script>
