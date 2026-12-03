<template>
  <div class="mcp-review-content">
    <dl class="mcp-metadata">
      <div><dt>Danh tính</dt><dd>{{ principalLabel }}</dd></div>
      <div><dt>Phạm vi</dt><dd>{{ tokenScopeModes[result.scopeMode] }}</dd></div>
      <div>
        <dt>{{ defaultExpiry ? 'Hết hạn dự kiến' : 'Hết hạn' }}</dt>
        <dd>
          <time v-if="result.expiresAt" :datetime="result.expiresAt">{{ formatMcpTime(result.expiresAt) }}</time>
          <template v-else>Không hết hạn</template>
        </dd>
      </div>
    </dl>
    <p v-if="workspaceGroups.length" class="mcp-muted">Công cụ Workspace có thể truy cập dữ liệu ngoài danh sách nick theo quyền CRM hiện hành.</p>
    <div v-for="section in sections" v-show="section.groups.length" :key="section.title" class="mcp-review-section">
      <h5>{{ section.title }} ({{ section.groups.reduce((count, group) => count + group.tools.length, 0) }})</h5>
      <details v-for="group in section.groups" :key="group.id" class="mcp-tool-group" :open="result.tools.length <= 10">
        <summary>{{ tokenGroupNames[group.id] ?? group.id }} ({{ group.tools.length }})</summary>
        <ul class="mcp-item-results">
          <li v-for="tool in group.tools" :key="tool.name">
            <code>{{ tool.name }}</code>
            <small v-if="tool.nickPermission" class="mcp-muted"> · {{ nickPermissionNames[tool.nickPermission] }}</small>
            <ul v-if="tool.operations.length" class="mcp-item-results">
              <li v-for="operation in tool.operations" :key="operation.method + ' ' + operation.path">
                <code>{{ operation.method }} {{ operation.path }}</code>
              </li>
            </ul>
          </li>
        </ul>
      </details>
    </div>
    <dl v-if="nickRows.length" class="mcp-metadata" aria-label="Quyền theo nick Zalo">
      <div v-for="[permission, ids] in nickRows" :key="permission">
        <dt>{{ nickPermissionNames[permission] }}</dt>
        <dd>{{ ids.map(accountName).join(', ') }}</dd>
      </div>
    </dl>
    <div v-if="result.missingRequiredTools.length" class="mcp-notice">
      <h5>Thiếu công cụ bắt buộc của mẫu</h5>
      <p><code>{{ result.missingRequiredTools.join(', ') }}</code></p>
    </div>
    <details v-if="result.excluded.length" class="mcp-tool-group" :open="result.excluded.length <= 10">
      <summary>Không được cấp ({{ result.excluded.length }})</summary>
      <ul class="mcp-item-results">
        <li v-for="(item, index) in result.excluded" :key="index">
          <code v-if="item.tool">{{ item.tool }}</code>
          <span v-else-if="item.groupId">{{ tokenGroupNames[item.groupId] ?? item.groupId }}</span>
          <code v-if="item.operation"> {{ item.operation.method }} {{ item.operation.path }}</code>
          <span v-if="item.accountId"> · {{ accountName(item.accountId) }}</span>
          <span> · {{ tokenExclusionReasons[item.code] || item.code }}</span>
        </li>
      </ul>
    </details>
    <section v-if="result.replacementDiff" class="mcp-review-section" aria-label="So sánh với token cũ">
      <h5>So sánh với token cũ</h5>
      <p v-if="result.replacementDiff.sourceRestricted" class="mcp-notice">Quyền hiện hành của token cũ đã bị giới hạn bởi chính sách workspace hoặc quyền CRM.</p>
      <details v-if="result.replacementDiff.changedTools?.length" class="mcp-tool-group" open>
        <summary>Đổi phạm vi công cụ ({{ result.replacementDiff.changedTools.length }})</summary>
        <ul class="mcp-item-results">
          <li v-for="tool in result.replacementDiff.changedTools" :key="tool.name">
            <code>{{ tool.name }}</code> · {{ toolScope(tool.before) }} → {{ toolScope(tool.after) }}
          </li>
        </ul>
      </details>
      <p v-if="result.replacementDiff.removed.tools.length || result.replacementDiff.removed.operations.length || result.replacementDiff.removed.nicks.length"
        class="mcp-muted">Quyền trong mục Bỏ sẽ không có trong token thay thế. Xem lý do ở phần Không được cấp nếu quyền hiện hành đã thay đổi.</p>
      <details v-for="row in diffRows" :key="row.title" class="mcp-tool-group" :open="row.open">
        <summary>{{ row.title }} · {{ row.items.tools.length }} công cụ · {{ row.items.operations.length }} thao tác · {{ row.items.nicks.length }} quyền nick</summary>
        <ul v-if="row.items.tools.length || row.items.operations.length || row.items.nicks.length" class="mcp-item-results">
          <li v-for="name in row.items.tools" :key="'tool-' + name"><code>{{ name }}</code></li>
          <li v-for="operation in row.items.operations" :key="operation.tool + operation.method + operation.path">
            <code>{{ operation.tool }} · {{ operation.method }} {{ operation.path }}</code>
          </li>
          <li v-for="nick in row.items.nicks" :key="nick.accountId + nick.permission">{{ accountName(nick.accountId) }} · {{ nickPermissionNames[nick.permission] }}</li>
        </ul>
      </details>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { McpCatalogAccount, McpCombinedTokenPreview, McpGrantedTool, McpNickPermission, McpTokenToolScope } from '@/api/mcp-settings';
import { formatMcpTime, nickPermissionNames, tokenExclusionReasons, tokenGroupNames, tokenScopeModes } from './mcp-labels';

const props = defineProps<{
  result: McpCombinedTokenPreview;
  accounts: McpCatalogAccount[];
  principalLabel: string;
  defaultExpiry: boolean;
}>();
const workspaceGroups = computed(() => groupTools(props.result.tools.filter(tool => tool.scopeMode === 'workspace')));
const nickGroups = computed(() => groupTools(props.result.tools.filter(tool => tool.scopeMode === 'nick')));
const sections = computed(() => [
  { title: 'Công cụ Workspace', groups: workspaceGroups.value },
  { title: 'Công cụ theo nick Zalo', groups: nickGroups.value },
]);
const permissions: McpNickPermission[] = ['read', 'chat', 'admin'];
const nickRows = computed(() => permissions.map(permission => [permission, props.result.nickGrants[permission]] as const)
  .filter(([, ids]) => ids.length));
const diffRows = computed(() => {
  const diff = props.result.replacementDiff;
  return diff ? [
    { title: 'Thêm', items: diff.added, open: true },
    { title: 'Bỏ', items: diff.removed, open: true },
    { title: 'Giữ nguyên', items: diff.unchanged, open: false },
  ] : [];
});

function groupTools(tools: McpGrantedTool[]) {
  const groups = new Map<string, McpGrantedTool[]>();
  for (const tool of tools) {
    const group = groups.get(tool.groupId);
    if (group) group.push(tool);
    else groups.set(tool.groupId, [tool]);
  }
  return Array.from(groups, ([id, tools]) => ({ id, tools }));
}

function toolScope(tool: McpTokenToolScope) {
  const nick = tool.nickPermission ? ' · ' + nickPermissionNames[tool.nickPermission] : '';
  const group = tool.groupId ? ' · ' + (tokenGroupNames[tool.groupId] ?? tool.groupId) : '';
  return tokenScopeModes[tool.scopeMode] + nick + group + ' · ' + tool.scope;
}

function accountName(id: string) {
  return props.accounts.find(account => account.id === id)?.label || id;
}
</script>
