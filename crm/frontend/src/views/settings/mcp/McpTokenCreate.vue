<template>
  <div class="mcp-detail">
    <h3>Tạo token MCP</h3>
    <p v-if="loading" role="status">Đang tải nhóm công cụ…</p>
    <div v-else-if="error" class="mcp-inline">
      <p role="alert">Không thể tải nhóm công cụ.</p>
      <button type="button" @click="reload">Thử lại</button>
    </div>
    <form v-else-if="catalog?.groups.length" id="mcp-token-form" class="mcp-form" @submit.prevent="submit">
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
          <input id="mcp-token-user" v-model="userId" required autocomplete="off" />
        </label>
      </template>
      <fieldset class="mcp-checklist">
        <legend>Nhóm công cụ</legend>
        <label v-for="group in catalog.groups" :key="group.id" class="mcp-check" :for="`mcp-token-group-${group.id}`">
          <input :id="`mcp-token-group-${group.id}`" v-model="groupIds" type="checkbox" :value="group.id" :disabled="groupUnavailable(group)" />
          <span>{{ groupNames[group.id] || group.label }} <small class="mcp-muted">({{ group.toolCount }} công cụ)</small></span>
        </label>
      </fieldset>
      <p v-if="selectedScopes.length" class="mcp-muted">Phạm vi cấp quyền: <code>{{ selectedScopes.join(', ') }}</code></p>
      <label v-if="allowsAccounts" for="mcp-token-accounts">ID tài khoản Zalo {{ requiresAccounts ? '(bắt buộc)' : '(tùy chọn)' }}
        <input id="mcp-token-accounts" v-model="accountIds" :required="requiresAccounts" aria-describedby="mcp-token-accounts-help" />
        <small id="mcp-token-accounts-help" class="mcp-muted">Phân tách nhiều ID bằng dấu phẩy.</small>
      </label>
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
      <p v-if="validation" role="alert">{{ validation }}</p>
      <div class="mcp-inline">
        <button type="submit" :disabled="busy || !groupIds.length">{{ busy ? 'Đang tạo…' : 'Cấp token' }}</button>
        <button type="button" :disabled="busy" @click="$emit('close')">Hủy</button>
      </div>
    </form>
    <p v-else role="status">Không có nhóm công cụ để cấp token.</p>
    <button v-if="!catalog?.groups.length" type="button" @click="$emit('close')">Hủy</button>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { mcpSettingsApi, type McpTokenCatalog, type McpTokenCreate } from '@/api/mcp-settings';
import { useMcpRead } from '@/composables/use-mcp-settings';
import { tokenGroupNames as groupNames } from './mcp-labels';

const props = defineProps<{ canManage: boolean; busy: boolean }>();
const emit = defineEmits<{ create: [input: McpTokenCreate]; close: [] }>();
const { data: catalog, error, loading, reload } = useMcpRead(() => true, (_, signal) => mcpSettingsApi.tokenCatalog(signal));
const labelInput = ref<HTMLInputElement>();
const label = ref('');
const owner = ref<'self' | 'user' | 'service'>('self');
const userId = ref('');
const groupIds = ref<string[]>([]);
const accountIds = ref('');
const expiry = ref('default');
const expiresAt = ref('');
const validation = ref('');
const groups = computed(() => catalog.value?.groups.filter(group => groupIds.value.includes(group.id)) ?? []);
const selectedScopes = computed(() => [...new Set(groups.value.flatMap(group => group.scopes))]);
const allowsAccounts = computed(() => groups.value.some(group => group.allowsAccountRestriction));
const requiresAccounts = computed(() => groups.value.some(group => group.requiresAccountRestriction));
watch(labelInput, input => input?.focus(), { flush: 'post' });

function groupUnavailable(group: McpTokenCatalog['groups'][number]) {
  return groups.value.some(selected => Boolean(selected.requiresAccountRestriction) !== Boolean(group.requiresAccountRestriction));
}

function submit() {
  const current = catalog.value;
  if (!current || props.busy || !groups.value.length) return;
  validation.value = '';
  const name = label.value.trim();
  const delegate = props.canManage && owner.value !== 'self';
  const delegateId = userId.value.trim();
  const accounts = allowsAccounts.value ? [...new Set(accountIds.value.split(',').map(id => id.trim()).filter(Boolean))] : [];
  if (!name || (delegate && !delegateId) || (requiresAccounts.value && !accounts.length)) {
    validation.value = 'Điền tên token và các ID bắt buộc.';
    return;
  }

  let expiration: string | null | undefined;
  if (expiry.value === 'custom') {
    const end = new Date(expiresAt.value).getTime();
    const now = Date.now();
    if (!Number.isFinite(end) || end <= now || end - now > current.maxTokenAgeDays * 86_400_000) {
      validation.value = 'Chọn thời gian trong tương lai và trong giới hạn của workspace.';
      return;
    }
    expiration = new Date(end).toISOString();
  } else if (expiry.value === 'unlimited' && current.allowNonExpiringTokens) {
    expiration = null;
  }

  emit('create', {
    label: name, toolGroups: groups.value.map(group => group.id), scopes: selectedScopes.value,
    ...(delegate && { userId: delegateId, principalType: owner.value === 'service' ? 'service' : 'personal' }),
    ...(accounts.length > 0 && { zaloAccountIds: accounts }),
    ...(expiration !== undefined && { expiresAt: expiration }),
  });
}
</script>
