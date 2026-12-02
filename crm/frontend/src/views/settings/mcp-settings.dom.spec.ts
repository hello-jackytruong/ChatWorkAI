// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { confirmState, resolveConfirm } from '@/composables/use-confirm';
import SettingsLayout from './SettingsLayout.vue';
import McpSettingsView from './McpSettingsView.vue';

const { get, patch, post } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get, patch, post }, resetAuthSession: vi.fn() }));

const base = '/settings/mcp';
const path = '/settings/dev/mcp';
const date = '2026-12-02T01:00:00.000Z';
const connection = {
  id: 'connection-1', source: 'oauth', userId: 'me', clientId: 'client-1', clientName: 'CRM Client',
  scopes: ['crm.read'], consentedAt: date, connectedAt: date, lastUsedAt: null,
  status: 'paused', expiresAt: null, revokedAt: null,
};
const event = {
  id: 'event-1', traceId: 'trace-1', source: 'oauth', actorId: 'me', clientId: 'client-1',
  connectionId: 'connection-1', tool: 'search_contacts', operation: 'GET /contacts',
  outcome: 'denied', reason: 'MCP_WORKSPACE_PAUSED', durationMs: 12,
  details: { resourceType: 'contact', changedFields: ['stage'], raw: 'private-content' },
  createdAt: date, updatedAt: date,
};
const jobEvent = {
  ...event, id: 'job-event', traceId: 'job-trace', source: 'worker', outcome: 'success',
  details: { operationId: 'job-trace', parentTraceId: event.traceId },
};
const accessToken = {
  id: 'pat-1', userId: 'me', createdBy: 'me', label: 'Codex báo cáo', fingerprint: 'pat-fingerprint',
  principalType: 'personal', toolGroups: ['reports_read'], tools: ['get_report'], scopes: ['crm:read'],
  zaloAccountIds: ['nick-1'], createdAt: date, issuedAt: date, lastUsedAt: null,
  expiresAt: '2099-12-02T00:00:00.000Z', revokedAt: null, revokedReason: null, generation: 1, status: 'active',
};
const tokenCatalog = {
  groups: [{ id: 'reports_read', label: 'Chỉ đọc báo cáo', scopes: ['crm:read'], allowsAccountRestriction: true, toolCount: 1 }],
  scopes: ['crm:read'], defaultTokenAgeDays: 30, maxTokenAgeDays: 90, allowNonExpiringTokens: true,
};
const tokenPolicy = { maxTokenAgeDays: 90, allowNonExpiringTokens: true, version: 3, updatedAt: date, updatedBy: 'me' };
const approval = {
  approvalId: 'approval-1', operationId: 'operation-1', status: 'approval_required', expectedVersion: 'version-1',
  tool: 'send_message', operation: 'POST /messages', targetId: 'target-1', createdAt: date,
  expiresAt: '2099-12-02T00:00:00.000Z', canDecide: true,
  preview: { effect: 'Gửi một tin nhắn', recipient: 'Khách hàng thử nghiệm', text: 'Nội dung sẽ gửi' },
};
const secret = 'test-secret-one-time';
const webApprovalId = 'a60e27d4-0f02-40a7-b761-5a808e692f16';
const requiresWebProof = { isAxiosError: true, response: { status: 403, data: { code: 'MCP_APPROVAL_REQUIRES_WEB' } } };

const wrappers: VueWrapper[] = [];
let capabilities: {
  canManage: boolean; canViewWorkspace: boolean; canViewAudit: boolean; canViewAllAudit: boolean;
  hasOwnConnections: boolean; workspaceEnabled: boolean;
  canCreateToken?: boolean; canRotateToken?: boolean; hasOwnTokens?: boolean;
  patEnabled?: boolean; patIssuanceEnabled?: boolean; canApproveMcp?: boolean;
};
let stored: Map<string, string>;

beforeEach(() => {
  vi.resetAllMocks();
  stored = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  capabilities = {
    canManage: false, canViewWorkspace: false, canViewAudit: false, canViewAllAudit: false,
    hasOwnConnections: true, workspaceEnabled: false,
  };
  get.mockImplementation(async (url: string) => {
    if (url === `${base}/capabilities`) return { data: capabilities };
    if (url === `${base}/connections`) return { data: { items: [connection], nextCursor: null } };
    if (url === `${base}/connections/${connection.id}`) return { data: connection };
    if (url === `${base}/audit`) return { data: { items: [event], nextCursor: null } };
    if (url === `${base}/audit/${event.traceId}`) return { data: { items: [event] } };
    if (url === `${base}/audit/${jobEvent.traceId}`) return { data: { items: [jobEvent] } };
    if (url === `${base}/policy`) return { data: { enabled: false, version: 8, updatedAt: date } };
    if (url === `${base}/tokens`) return { data: { items: [accessToken], nextCursor: null } };
    if (url === `${base}/token-catalog`) return { data: tokenCatalog };
    if (url === `${base}/token-policy`) return { data: tokenPolicy };
    if (url === `${base}/approvals/${approval.approvalId}`) return { data: approval };
    throw new Error(`Unexpected API request ${url}`);
  });
});

afterEach(() => {
  resolveConfirm(false, '');
  wrappers.splice(0).forEach(wrapper => wrapper.unmount());
  vi.unstubAllGlobals();
});

async function open(query = '', grants: Record<string, Record<string, boolean>> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const auth = useAuthStore();
  auth.token = 'session';
  auth.user = { id: 'me', role: 'member', orgId: 'org', orgName: 'CRM', fullName: 'Member', email: null, grants };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/login', component: { template: '<div>Login</div>' } }, { path: '/settings', component: SettingsLayout, children: [
      { path: 'dev/mcp', component: McpSettingsView },
      { path: 'personal/profile', component: { template: '<div>Profile</div>' } },
      { path: 'channels/zalo', component: { template: '<div>Zalo</div>' } },
      { path: 'rbac/permission-groups', component: { template: '<div>RBAC</div>' } },
    ] }],
  });
  await router.push(path + query);
  const view = mount({ template: '<RouterView />' }, {
    attachTo: document.body,
    global: { plugins: [pinia, router], stubs: { VIcon: true } },
  });
  wrappers.push(view);
  await flushPromises();
  return { view, auth, router };
}

function findButton(view: VueWrapper, label: string) {
  const button = view.findAll('button:not([role=tab])').find(item => item.text() === label);
  if (!button) throw new Error(`Missing button ${label}`);
  return button;
}

describe('MCP settings', () => {
  it('shows existing personal connections while paused even after losing MCP access, and rejects a workspace audit deep link', async () => {
    const { view } = await open('?tab=audit&scope=workspace&traceId=trace-1');
    expect(view.find(`a[href="${path}"]`).exists()).toBe(true);
    expect(view.findAll('[role=tab]').map(tab => tab.text())).toEqual(['Kết nối']);
    expect(view.get('[role=alert]').text()).toContain('Bạn không có quyền');
    expect(view.text()).toContain('CRM Client');
    expect(get.mock.calls.map(call => call[0])).toEqual([`${base}/capabilities`, `${base}/connections`]);
    expect(get.mock.lastCall?.[1].params.scope).toBe('mine');
  });

  it('hides the menu when no grant or connection exists and preserves the directly linked personal view', async () => {
    capabilities.hasOwnConnections = false;
    const { view } = await open();
    expect(view.find(`a[href="${path}"]`).exists()).toBe(false);
    expect(view.find('[role=tabpanel]').exists()).toBe(true);
  });

  it('shows the menu to a user with the MCP usage grant before their first connection', async () => {
    capabilities.hasOwnConnections = false;
    const { view } = await open('', { mcp: { access: true } });
    expect(view.find(`a[href="${path}"]`).exists()).toBe(true);
  });

  it('shows loading, failures and the filtered empty state, and resets cursors when filters change', async () => {
    const loadDefault = get.getMockImplementation()!;
    let resolvePage!: (value: unknown) => void;
    get.mockImplementation((url: string) => url === `${base}/connections`
      ? new Promise(resolve => { resolvePage = resolve; }) : loadDefault(url));
    const { view } = await open();
    expect(view.get('[role=status]').text()).toContain('Đang tải');
    resolvePage({ data: { items: [connection], nextCursor: 'cursor-2' } });
    await flushPromises();
    get.mockRejectedValueOnce({ response: { status: 503 } });
    await findButton(view, 'Trang sau').trigger('click');
    await flushPromises();
    expect(get.mock.lastCall?.[1].params).toMatchObject({ scope: 'mine', cursor: 'cursor-2' });
    expect(view.get('[role=alert]').text()).toContain('Không thể tải');
    get.mockResolvedValueOnce({ data: { items: [], nextCursor: null } });
    await view.get('#mcp-connection-client').setValue('client-2');
    await view.get('#mcp-connection-status').setValue('revoked');
    await view.get('#mcp-connection-filters').trigger('submit');
    await flushPromises();
    expect(get.mock.lastCall?.[1].params).toMatchObject({ scope: 'mine', clientId: 'client-2', status: 'revoked' });
    expect(get.mock.lastCall?.[1].params).not.toHaveProperty('cursor');
    expect(view.text()).toContain('Không tìm thấy kết nối');
  });

  it('requires confirmation for revoking an own connection and reloads its state', async () => {
    const { view } = await open();
    await findButton(view, 'Thu hồi').trigger('click');
    expect(confirmState.value.open).toBe(true);
    expect(post).not.toHaveBeenCalled();
    resolveConfirm(false, '');
    await flushPromises();
    expect(post).not.toHaveBeenCalled();
    await findButton(view, 'Thu hồi').trigger('click');
    const revoked = { ...connection, status: 'revoked', revokedAt: date };
    post.mockResolvedValueOnce({ data: revoked });
    get.mockResolvedValueOnce({ data: { items: [revoked], nextCursor: null } });
    resolveConfirm(true, '');
    await flushPromises();
    expect(post).toHaveBeenCalledWith(`${base}/connections/connection-1/revoke`, {}, { params: { scope: 'mine' } });
    expect(view.text()).toContain('Đã thu hồi');
    expect(view.findAll('button').some(button => button.text() === 'Thu hồi')).toBe(false);
  });

  it('uses keyboard tabs, linked policy, and confirmed versioned resume and pause', async () => {
    capabilities.canManage = true;
    capabilities.canViewWorkspace = true;
    capabilities.canViewAudit = true;
    capabilities.canViewAllAudit = true;
    const { view, router } = await open('', { permission_group: { access: true } });
    const tabs = view.findAll('[role=tab]');
    expect(tabs.map(tab => tab.attributes('tabindex'))).toEqual(['0', '-1', '-1', '-1']);
    await tabs[0]!.trigger('keydown', { key: 'End' });
    await flushPromises();
    expect(router.currentRoute.value.query.tab).toBe('policy');
    expect(document.activeElement).toBe(tabs[3]!.element);
    expect(view.find('a[href="/settings/rbac/permission-groups"]').exists()).toBe(true);
    await findButton(view, 'Mở lại MCP').trigger('click');
    expect(confirmState.value.open).toBe(true);
    expect(patch).not.toHaveBeenCalled();
    patch.mockResolvedValueOnce({ data: { enabled: true, version: 9, updatedAt: date } });
    resolveConfirm(true, '');
    await flushPromises();
    expect(patch).toHaveBeenNthCalledWith(1, `${base}/policy`, { enabled: true, expectedVersion: 8 });
    await findButton(view, 'Tạm dừng MCP').trigger('click');
    expect(confirmState.value.open).toBe(true);
    patch.mockResolvedValueOnce({ data: { enabled: false, version: 10, updatedAt: date } });
    resolveConfirm(true, '');
    await flushPromises();
    expect(patch).toHaveBeenNthCalledWith(2, `${base}/policy`, { enabled: false, expectedVersion: 9 });
  });

  it('loads an authorized trace and renders only supported audit metadata', async () => {
    capabilities.canViewAudit = true;
    capabilities.canViewAllAudit = true;
    const { view } = await open('?tab=audit&scope=workspace&traceId=trace-1');
    expect(get.mock.calls.find(call => call[0] === `${base}/audit/trace-1`)?.[1].params.scope).toBe('workspace');
    expect(view.text()).toContain('search_contacts');
    expect(view.text()).toContain('trace-1');
    expect(view.text()).toContain('stage');
    expect(view.text()).not.toContain('private-content');
    await view.get('#mcp-audit-tool').setValue('search_contacts');
    await view.get('#mcp-audit-operation').setValue('GET /api/v1/contacts');
    await view.get('#mcp-audit-outcome').setValue('denied');
    await view.get('#mcp-audit-filters').trigger('submit');
    await flushPromises();
    const auditCalls = get.mock.calls.filter(call => call[0] === `${base}/audit`);
    expect(auditCalls.at(-1)?.[1].params).toMatchObject({
      scope: 'workspace', tool: 'search_contacts', operation: 'GET /api/v1/contacts', outcome: 'denied',
    });
  });

  it('refreshes capabilities and closes a privileged tab when the current grants change', async () => {
    capabilities.canViewAudit = true;
    const { auth, view } = await open('?tab=audit&traceId=trace-1', { mcp_audit: { access: true } });
    expect(view.text()).toContain('search_contacts');
    capabilities = { ...capabilities, canViewAudit: false };
    auth.user!.grants = {};
    await flushPromises();
    expect(view.text()).not.toContain('search_contacts');
    expect(view.get('[role=alert]').text()).toContain('Bạn không có quyền');
  });

  it('opens the original request from a completed job in the same audit scope', async () => {
    capabilities.canViewAudit = true;
    capabilities.canViewAllAudit = true;
    const { view, router } = await open('?tab=audit&scope=workspace&traceId=job-trace');
    await findButton(view, 'Xem yêu cầu gốc').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.query).toMatchObject({ scope: 'workspace', traceId: event.traceId });
    expect(get.mock.calls.find(call => call[0] === `${base}/audit/${event.traceId}`)?.[1].params.scope).toBe('workspace');
  });

  it('issues a selected report token, keeps its one-time secret out of storage and URL, and clears the reveal when closed', async () => {
    Object.assign(capabilities, { workspaceEnabled: true, patEnabled: true, patIssuanceEnabled: true, canCreateToken: true });
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
    const { view, router } = await open('?tab=tokens');
    await findButton(view, 'Tạo token').trigger('click');
    await flushPromises();
    await view.get('#mcp-token-label').setValue('  Codex báo cáo  ');
    await view.get('#mcp-token-group-reports_read').setValue(true);
    post.mockResolvedValueOnce({ data: { token: accessToken, secret } });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    expect(post).toHaveBeenCalledWith(`${base}/tokens`, {
      label: 'Codex báo cáo', toolGroups: ['reports_read'], scopes: ['crm:read'],
    });
    expect(view.get('#mcp-token-secret').text()).toBe(secret);
    expect(view.text()).toContain('bearer_token_env_var');
    expect(router.currentRoute.value.fullPath).not.toContain(secret);
    expect([...stored.values()].join()).not.toContain(secret);
    await findButton(view, 'Sao chép token').trigger('click');
    expect(copy).toHaveBeenCalledWith(secret);
    await findButton(view, 'Đóng').trigger('click');
    expect(view.text()).not.toContain(secret);
    expect(view.text()).toContain(accessToken.fingerprint);
  });

  it('lists and revokes personal tokens during pause without exposing issuance, rotation, or workspace data', async () => {
    Object.assign(capabilities, { patEnabled: true, patIssuanceEnabled: true, hasOwnTokens: true, canRotateToken: true });
    const { view } = await open('?tab=tokens&scope=workspace');
    expect(get.mock.calls.find(call => call[0] === `${base}/tokens`)?.[1].params.scope).toBe('mine');
    expect(view.findAll('button').map(button => button.text())).not.toContain('Tạo token');
    expect(view.findAll('button').map(button => button.text())).not.toContain('Xoay token');
    await findButton(view, 'Thu hồi token').trigger('click');
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ data: { ...accessToken, status: 'revoked', revokedAt: date } });
    resolveConfirm(true, '');
    await flushPromises();
    expect(post).toHaveBeenCalledWith(`${base}/tokens/pat-1/revoke`, {}, { params: { scope: 'mine' } });
  });

  it('rotates an active token with its current generation and reveals only the replacement', async () => {
    Object.assign(capabilities, { workspaceEnabled: true, patEnabled: true, patIssuanceEnabled: true, canRotateToken: true, hasOwnTokens: true });
    const { view } = await open('?tab=tokens');
    await findButton(view, 'Xoay token').trigger('click');
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ data: { token: { ...accessToken, generation: 2 }, secret } });
    resolveConfirm(true, '');
    await flushPromises();
    expect(post).toHaveBeenCalledWith(`${base}/tokens/pat-1/rotate`, { expectedGeneration: 1 }, { params: { scope: 'mine' } });
    expect(view.get('#mcp-token-secret').text()).toBe(secret);
  });

  it('previews token expiry policy impact and patches only after a matching explicit confirmation', async () => {
    Object.assign(capabilities, { canManage: true, canViewWorkspace: true, patEnabled: true });
    const loadDefault = get.getMockImplementation()!;
    let workspaceVersion = 3;
    get.mockImplementation((url: string) => url === `${base}/policy`
      ? Promise.resolve({ data: { enabled: false, version: workspaceVersion, updatedAt: date } }) : loadDefault(url));
    const { view } = await open('?tab=policy');
    const impact = { activeCount: 6, shortenedCount: 2, revokedCount: 1 };
    const update = { expectedVersion: 3, maxTokenAgeDays: 15, allowNonExpiringTokens: false };
    await view.get('#mcp-token-max-age').setValue(15);
    await view.get('#mcp-token-unlimited').setValue(false);
    post.mockResolvedValueOnce({ data: impact });
    await view.get('#mcp-token-policy-form').trigger('submit');
    await flushPromises();
    expect(post).toHaveBeenCalledWith(`${base}/token-policy/preview`, update);
    expect(view.text()).toContain('2 token sẽ rút ngắn thời hạn');
    expect(view.text()).toContain('1 token sẽ bị thu hồi');
    expect(patch).not.toHaveBeenCalled();
    workspaceVersion = 4;
    patch.mockResolvedValueOnce({ data: { ...tokenPolicy, ...update, version: 4, ...impact } });
    await findButton(view, 'Xác nhận cập nhật').trigger('click');
    await flushPromises();
    expect(patch).toHaveBeenCalledWith(`${base}/token-policy`, update);
    await findButton(view, 'Mở lại MCP').trigger('click');
    patch.mockResolvedValueOnce({ data: { enabled: true, version: 5, updatedAt: date } });
    resolveConfirm(true, '');
    await flushPromises();
    expect(patch).toHaveBeenLastCalledWith(`${base}/policy`, { enabled: true, expectedVersion: 4 });
  });

  it('renders an authorized approval preview and submits the exact displayed version only on approve', async () => {
    const { view } = await open(`?tab=approvals&approvalId=${approval.approvalId}`);
    expect(view.text()).toContain(approval.preview.recipient);
    expect(view.text()).toContain(approval.preview.text);
    expect(view.text()).toContain('Chờ phê duyệt');
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ data: { ...approval, status: 'success', preview: null } });
    await findButton(view, 'Phê duyệt').trigger('click');
    await flushPromises();
    expect(post).toHaveBeenCalledWith(`${base}/approvals/approval-1/approve`, { expectedVersion: approval.expectedVersion });
    expect(view.text()).toContain('Đã thực hiện');
    expect(view.findAll('button:not([role=tab])').map(button => button.text())).not.toContain('Phê duyệt');
  });

  it.each([
    [{ ...approval, canDecide: false }, 'Bạn không có quyền quyết định'],
    [{ ...approval, expiresAt: date }, 'Đã hết hạn'],
  ])('prevents deciding an approval without permission or within an expired window', async (projection, notice) => {
    const loadDefault = get.getMockImplementation()!;
    get.mockImplementation((url: string) => url.endsWith('/approval-1') ? Promise.resolve({ data: projection }) : loadDefault(url));
    const { view } = await open(`?tab=approvals&approvalId=${approval.approvalId}`);
    expect(view.text()).toContain(notice);
    expect(view.findAll('button:not([role=tab])').map(button => button.text())).not.toContain('Phê duyệt');
    expect(post).not.toHaveBeenCalled();
  });

  it('rejects an authorized approval and does not ask MCP to rerun an outcome that is unknown', async () => {
    const { view } = await open(`?tab=approvals&approvalId=${approval.approvalId}`);
    post.mockResolvedValueOnce({ data: { ...approval, status: 'rejected', preview: null } });
    await findButton(view, 'Từ chối').trigger('click');
    await flushPromises();
    expect(post).toHaveBeenCalledWith(`${base}/approvals/approval-1/reject`, {});
    expect(view.text()).toContain('Đã từ chối');
    get.mockResolvedValueOnce({ data: { ...approval, status: 'unknown', preview: null } });
    await findButton(view, 'Làm mới trạng thái').trigger('click');
    await flushPromises();
    expect(view.text()).toContain('Chưa xác định kết quả');
    expect(view.findAll('button:not([role=tab])').map(button => button.text())).not.toContain('Phê duyệt');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(['preview', 'approve'])('links back to browser login when %s requires fresh session proof', async failure => {
    const loadDefault = get.getMockImplementation()!;
    get.mockImplementation((url: string) => url.endsWith(webApprovalId)
      ? failure === 'preview' ? Promise.reject(requiresWebProof) : Promise.resolve({ data: { ...approval, approvalId: webApprovalId } })
      : loadDefault(url));
    const { view } = await open(`?tab=approvals&approvalId=${webApprovalId}`);
    if (failure === 'approve') {
      post.mockRejectedValueOnce(requiresWebProof);
      await findButton(view, 'Phê duyệt').trigger('click');
      await flushPromises();
    }
    expect(view.get('[role=alert]').text()).toContain('Đăng nhập lại');
    expect(view.find(`a[href="/login?mcpApprovalId=${webApprovalId}"]`).exists()).toBe(true);
    expect(view.text()).not.toContain(approval.preview.text);
    expect(view.findAll('button:not([role=tab])').map(button => button.text())).not.toContain('Phê duyệt');
    expect(post).toHaveBeenCalledTimes(failure === 'approve' ? 1 : 0);
  });
});
