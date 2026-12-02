<template>
  <div class="mcp-settings">
    <header class="mcp-heading">
      <h1>MCP</h1>
      <p>Kết nối ứng dụng bên ngoài vào ZaloCRM và tra cứu hoạt động MCP.</p>
    </header>

    <p v-if="capabilitiesLoading" class="mcp-message" role="status">Đang tải quyền truy cập…</p>
    <div v-else-if="capabilitiesError" class="mcp-message mcp-inline">
      <p role="alert">Không thể tải quyền truy cập MCP.</p>
      <button type="button" @click="reloadCapabilities">Thử lại</button>
    </div>
    <template v-else-if="capabilities">
      <p v-if="canViewPolicy && !capabilities.workspaceEnabled" class="mcp-notice">MCP đang tạm dừng trong workspace.</p>
      <p v-if="canViewPolicy && capabilities.transportStatus === 'unavailable'" class="mcp-notice">Dịch vụ MCP hiện không khả dụng.</p>
      <p v-else-if="canViewPolicy && capabilities.transportStatus === 'disabled'" class="mcp-notice">Dịch vụ MCP đang tắt.</p>
      <p v-if="tabDenied || workspaceDenied" class="mcp-notice" role="alert">
        {{ tabDenied ? 'Bạn không có quyền mở mục này.' : 'Bạn không có quyền xem dữ liệu toàn workspace.' }}
      </p>

      <div ref="tabList" role="tablist" aria-label="Cài đặt MCP" class="mcp-tabs" @keydown="onTabKey">
        <button
          v-for="tab in tabs" :id="`mcp-tab-${tab.id}`" :key="tab.id" :data-tab="tab.id"
          type="button" role="tab" :aria-controls="`mcp-panel-${tab.id}`" :aria-selected="activeTab === tab.id"
          :tabindex="activeTab === tab.id ? 0 : -1" @click="chooseTab(tab.id)"
        >{{ tab.label }}</button>
      </div>

      <section
        v-for="tab in tabs" :id="`mcp-panel-${tab.id}`" :key="tab.id" class="mcp-panel"
        role="tabpanel" :aria-labelledby="`mcp-tab-${tab.id}`" :hidden="activeTab !== tab.id" tabindex="0"
      >
        <template v-if="activeTab === tab.id">
          <div v-if="tab.id !== 'policy'" class="mcp-inline mcp-spread mcp-panel-heading">
            <h2>{{ panelHeading }}</h2>
            <label v-if="canUseWorkspace" class="mcp-inline" for="mcp-scope">
              Phạm vi
              <select id="mcp-scope" :value="scope" @change="chooseScope">
                <option value="mine">Của tôi</option>
                <option value="workspace">Toàn workspace</option>
              </select>
            </label>
          </div>

          <McpConnections
            v-if="tab.id === 'connections'" :key="scope" :scope="scope" :can-manage="capabilities.canManage"
            :connection-id="!tabDenied && !workspaceDenied ? queryValue('connectionId') : undefined" @select="selectDetail('connectionId', $event)"
          />
          <McpAudit
            v-else-if="tab.id === 'audit'" :key="scope" :scope="scope"
            :trace-id="!workspaceDenied ? queryValue('traceId') : undefined" @select="selectDetail('traceId', $event)"
          />
          <McpTokens v-else-if="tab.id === 'tokens'" :key="scope" :scope="scope" :capabilities="capabilities" />
          <McpApproval v-else-if="tab.id === 'approvals'" :key="approvalId" :approval-id="approvalId" />
          <McpPolicy
            v-else :can-manage="capabilities.canManage" :refresh-key="tokenPolicyUpdates"
            @changed="setWorkspaceEnabled" @updated="workspacePolicyUpdates++"
          >
            <McpTokenPolicy
              :can-manage="capabilities.canManage" :refresh-key="workspacePolicyUpdates" @updated="tokenPolicyUpdates++"
            />
          </McpPolicy>
        </template>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useMcpCapabilities } from '@/composables/use-mcp-settings';
import { type McpScope } from '@/api/mcp-settings';
import McpAudit from './mcp/McpAudit.vue';
import McpConnections from './mcp/McpConnections.vue';
import McpPolicy from './mcp/McpPolicy.vue';
import McpTokens from './mcp/McpTokens.vue';
import McpTokenPolicy from './mcp/McpTokenPolicy.vue';
import McpApproval from './mcp/McpApproval.vue';

type Tab = 'connections' | 'tokens' | 'audit' | 'approvals' | 'policy';

const route = useRoute();
const router = useRouter();
const tabList = ref<HTMLElement>();
const tokenPolicyUpdates = ref(0);
const workspacePolicyUpdates = ref(0);
const { data: capabilities, loading: capabilitiesLoading, error: capabilitiesError, reload: reloadCapabilities } = useMcpCapabilities();

const canViewPolicy = computed(() => Boolean(capabilities.value?.canViewWorkspace || capabilities.value?.canManage));
const tokensVisible = computed(() => {
  const current = capabilities.value;
  return Boolean(canViewPolicy.value || current?.patEnabled || current?.hasOwnTokens || current?.canCreateToken || current?.canRotateToken);
});
const approvalId = computed(() => queryValue('approvalId'));
const tabs = computed<{ id: Tab; label: string }[]>(() => {
  const allowed: { id: Tab; label: string }[] = [{ id: 'connections', label: 'Kết nối' }];
  if (tokensVisible.value) allowed.push({ id: 'tokens', label: 'Token' });
  if (capabilities.value?.canViewAudit) allowed.push({ id: 'audit', label: 'Nhật ký' });
  if (approvalId.value || capabilities.value?.canApproveMcp) allowed.push({ id: 'approvals', label: 'Phê duyệt' });
  if (canViewPolicy.value) allowed.push({ id: 'policy', label: 'Quyền & chính sách' });
  return allowed;
});

const requestedTab = computed(() => queryValue('tab'));
const activeTab = computed(() => tabs.value.find(tab => tab.id === requestedTab.value)?.id ?? 'connections');
const tabDenied = computed(() => ['tokens', 'audit', 'approvals', 'policy'].includes(requestedTab.value ?? '') && requestedTab.value !== activeTab.value);
const canUseWorkspace = computed(() => {
  if (activeTab.value === 'audit') return Boolean(capabilities.value?.canViewAllAudit);
  if (activeTab.value === 'approvals') return false;
  return canViewPolicy.value;
});
const isScopedTab = computed(() => activeTab.value !== 'policy' && activeTab.value !== 'approvals');
const workspaceRequested = computed(() => queryValue('scope') === 'workspace');
const workspaceDenied = computed(() => isScopedTab.value && workspaceRequested.value && !canUseWorkspace.value && !tabDenied.value);
const scope = computed<McpScope>(() => workspaceRequested.value && canUseWorkspace.value && !tabDenied.value ? 'workspace' : 'mine');
const panelHeading = computed(() => {
  const workspace = scope.value === 'workspace';
  if (activeTab.value === 'audit') return workspace ? 'Nhật ký workspace' : 'Nhật ký của tôi';
  if (activeTab.value === 'tokens') return workspace ? 'Token MCP trong workspace' : 'Token MCP của tôi';
  if (activeTab.value === 'approvals') return 'Yêu cầu phê duyệt';
  return workspace ? 'Kết nối đến ZaloCRM trong workspace' : 'Kết nối của tôi đến ZaloCRM';
});

function queryValue(key: string) {
  const value = route.query[key];
  return typeof value === 'string' && value ? value : undefined;
}

function chooseTab(tab: Tab) {
  if (tab === activeTab.value && !tabDenied.value && !workspaceDenied.value) return;
  return router.push({ query: { tab: tab === 'connections' ? undefined : tab, ...(tab === 'approvals' && { approvalId: approvalId.value }) } });
}

function chooseScope(event: Event) {
  const selected = (event.target as HTMLSelectElement).value;
  return router.push({ query: { tab: activeTab.value, scope: selected === 'workspace' ? 'workspace' : undefined } });
}

function selectDetail(key: 'connectionId' | 'traceId', id: string | null) {
  return router.push({ query: { tab: activeTab.value, scope: scope.value === 'workspace' ? 'workspace' : undefined, [key]: id ?? undefined } });
}

async function onTabKey(event: KeyboardEvent) {
  const ids = tabs.value.map(tab => tab.id);
  const focused = (event.target as HTMLElement).dataset.tab;
  const index = ids.findIndex(id => id === focused);
  if (index < 0) return;
  let next: number;
  switch (event.key) {
    case 'ArrowRight': next = (index + 1) % ids.length; break;
    case 'ArrowLeft': next = (index + ids.length - 1) % ids.length; break;
    case 'Home': next = 0; break;
    case 'End': next = ids.length - 1; break;
    default: return;
  }
  event.preventDefault();
  const tab = ids[next];
  if (!tab) return;
  await chooseTab(tab);
  await nextTick();
  tabList.value?.querySelector<HTMLElement>(`[data-tab="${tab}"]`)?.focus();
}

function setWorkspaceEnabled(enabled: boolean) {
  if (capabilities.value) capabilities.value = { ...capabilities.value, workspaceEnabled: enabled };
}
</script>

<style src="./mcp/mcp-settings.css"></style>
