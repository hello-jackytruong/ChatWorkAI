<template>
  <fieldset v-if="scope === 'nick'" class="mcp-checklist mcp-picker">
    <legend>Nick Zalo</legend>
    <p v-if="!eligibleAccounts.length" class="mcp-muted">Danh tính đã chọn chưa có nick phù hợp.</p>
    <p v-else class="mcp-muted">Chọn các nick mà token được phép truy cập.</p>
    <label v-for="account in eligibleAccounts" :key="account.id" class="mcp-check">
      <input :id="'mcp-token-account-' + account.id" v-model="accountIds" type="checkbox" :value="account.id"
        :disabled="!allowsSelection(account)"
      />
      <span>
        {{ account.label }} <small class="mcp-muted">· {{ account.permissions.map(permission => nickPermissionNames[permission]).join(', ') }}</small>
        <small v-if="!allowsSelection(account)" class="mcp-muted"> · Thiếu quyền cho công cụ đã chọn</small>
      </span>
    </label>
  </fieldset>

  <fieldset class="mcp-checklist mcp-picker">
    <legend>Công cụ MCP</legend>
    <div class="mcp-inline mcp-spread mcp-picker-heading">
      <label for="mcp-token-search">Tìm công cụ hoặc nhóm
        <input id="mcp-token-search" v-model="search" type="search" autocomplete="off" />
      </label>
      <p class="mcp-muted" aria-live="polite">Đã chọn {{ toolNames.length }} công cụ</p>
    </div>
    <p v-if="!visibleGroups.length" class="mcp-muted" role="status">Không tìm thấy công cụ trong phạm vi này.</p>
    <details v-for="group in visibleGroups" :key="group.id" :id="'mcp-token-group-' + group.id"
      class="mcp-tool-group" :open="query ? true : undefined"
    >
      <summary>
        {{ tokenGroupNames[group.id] || group.label }}
        <small class="mcp-muted">· {{ group.selectedCount }} đã chọn · {{ group.availableToolNames.length }} khả dụng</small>
      </summary>
      <p v-if="group.description" class="mcp-muted">{{ group.description }}</p>
      <div v-if="group.availableToolNames.length || group.selectedCount" class="mcp-inline">
        <button v-if="group.availableToolNames.length" type="button"
          :disabled="group.availableToolNames.every(name => toolNames.includes(name))"
          @click="selectGroup(group.availableToolNames)"
        >
          Chọn tất cả công cụ khả dụng
        </button>
        <button v-if="group.selectedCount" type="button" @click="clearGroup(group)">Bỏ chọn nhóm</button>
      </div>
      <p v-if="!group.visibleTools.length" class="mcp-muted">Danh sách công cụ chi tiết chưa khả dụng.</p>
      <ul v-else class="mcp-tool-list">
        <li v-for="tool in group.visibleTools" :key="tool.name">
          <label class="mcp-check mcp-tool-check">
            <input :id="'mcp-token-tool-' + tool.name" v-model="toolNames" type="checkbox" :value="tool.name"
              :disabled="!toolNames.includes(tool.name) && Boolean(toolBlockReason(tool))"
              :aria-describedby="'mcp-token-tool-help-' + tool.name"
            />
            <code>{{ tool.name }}</code>
          </label>
          <div :id="'mcp-token-tool-help-' + tool.name" class="mcp-tool-notes">
            <small class="mcp-badge">{{ tokenScopeNames[tool.scope] || tool.scope }}</small>
            <small v-if="tool.nickPermission" class="mcp-muted">Quyền nick: {{ nickPermissionNames[tool.nickPermission] }}</small>
            <small v-if="tool.organizationAdmin" class="mcp-muted">Dành cho quản trị tổ chức</small>
            <small v-if="tool.personalOnly && tool.reason !== 'personal_only'" class="mcp-muted">Chỉ tự cấp token</small>
            <small v-if="tool.requiredGrants?.length" class="mcp-muted">Quyền CRM · {{ tool.requiredGrants.join(', ') }}</small>
            <small v-if="tool.anyGrants?.length" class="mcp-muted">Cần một trong các quyền · {{ tool.anyGrants.join(', ') }}</small>
            <small v-if="tool.requiresApproval" class="mcp-badge" data-state="approval_required">Cần duyệt trên CRM</small>
            <small v-if="toolBlockReason(tool)" class="mcp-muted">{{ toolBlockReason(tool) }}</small>
            <RouterLink v-if="tool.reason === 'web_only' && tool.webPath && isKnownCrmPath(tool.webPath)" :to="tool.webPath">Mở trong CRM</RouterLink>
          </div>
        </li>
      </ul>
    </details>
  </fieldset>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import type { McpCatalogAccount, McpCatalogGroup, McpCatalogTool } from '@/api/mcp-settings';
import { nickPermissionNames, tokenGroupNames, tokenScopeNames, tokenToolReasons } from './mcp-labels';

const props = defineProps<{
  scope: 'workspace' | 'nick';
  groups: McpCatalogGroup[];
  accounts: McpCatalogAccount[];
}>();
const accountIds = defineModel<string[]>('accountsSelected', { required: true });
const toolNames = defineModel<string[]>('toolsSelected', { required: true });
const router = useRouter();
const search = ref('');
const query = computed(() => normalizeSearchText(search.value.trim()));
const tools = computed(() => props.groups.flatMap(group => group.tools ?? []));
const selectedTools = computed(() => tools.value.filter(tool => toolNames.value.includes(tool.name)));
const availableTools = computed(() => tools.value.filter(tool => tool.available));
const eligibleAccounts = computed(() => props.accounts.filter(account => availableTools.value.some(tool => allowsTool(account, tool))));
const selectedAccounts = computed(() => eligibleAccounts.value.filter(account => accountIds.value.includes(account.id)));
const visibleGroups = computed(() => props.groups.flatMap(group => {
  const groupTools = group.tools ?? [];
  const groupNames = [group.id, group.label, tokenGroupNames[group.id] || ''];
  const matchesGroup = groupNames.some(name => normalizeSearchText(name).includes(query.value));
  const visibleTools = matchesGroup
    ? groupTools
    : groupTools.filter(tool => normalizeSearchText(tool.name).includes(query.value));
  if (!matchesGroup && !visibleTools.length) return [];
  return [{
    ...group,
    visibleTools,
    selectedCount: groupTools.filter(tool => toolNames.value.includes(tool.name)).length,
    availableToolNames: groupTools.filter(tool => !toolBlockReason(tool)).map(tool => tool.name),
  }];
}));

function normalizeSearchText(value: string) {
  return value.toLocaleLowerCase('vi')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replaceAll('đ', 'd')
    .replaceAll('_', ' ');
}

function allowsTool(account: McpCatalogAccount, tool: McpCatalogTool) {
  return account.permissions.includes(tool.nickPermission ?? 'read');
}

function allowsSelection(account: McpCatalogAccount) {
  return selectedTools.value.every(tool => allowsTool(account, tool));
}

function toolBlockReason(tool: McpCatalogTool) {
  if (!tool.available) return tokenToolReasons[tool.reason || ''] || 'Công cụ hiện chưa khả dụng.';
  if (props.scope !== 'nick') return '';
  if (!selectedAccounts.value.length) return 'Chọn nick Zalo trước.';
  if (!selectedAccounts.value.every(account => allowsTool(account, tool))) {
    return 'Nick đã chọn thiếu quyền cho công cụ này.';
  }
  return '';
}

function selectGroup(names: string[]) {
  toolNames.value = [...new Set([...toolNames.value, ...names])];
}

function clearGroup(group: McpCatalogGroup) {
  const groupNames = new Set(group.tools?.map(tool => tool.name));
  toolNames.value = toolNames.value.filter(name => !groupNames.has(name));
}

function isKnownCrmPath(path: string) {
  if (!/^\/(?![\/\\])/.test(path) || path.includes('\\')) return false;
  return router.resolve(path).matched.some(record => record.name !== 'NotFound');
}
</script>
