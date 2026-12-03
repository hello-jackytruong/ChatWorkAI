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
  groups: [
    { id: 'reports_read', label: 'Chỉ đọc báo cáo', scopes: ['crm:read'], allowsAccountRestriction: false, toolCount: 2,
      tools: ['get_report', 'list_saved_reports'].map(name => ({ name, scope: 'crm:read', available: true })) },
    { id: 'reports_manage', label: 'Quản lý báo cáo', scopes: ['crm:write'], allowsAccountRestriction: false, toolCount: 0,
      tools: [{ name: 'delete_saved_report', scope: 'crm:write', available: false, reason: 'web_only' }] },
    { id: 'chat_read', label: 'Đọc hội thoại', scopes: ['crm:read'], allowsAccountRestriction: true, requiresAccountRestriction: true, toolCount: 1,
      tools: [{ name: 'list_conversations', scope: 'crm:read', available: true, nickPermission: 'read' }] },
    { id: 'chat_send', label: 'Gửi tin nhắn', scopes: ['crm:write'], allowsAccountRestriction: true, requiresAccountRestriction: true, toolCount: 1,
      tools: [{ name: 'send_message', scope: 'crm:write', available: true, nickPermission: 'chat' }] },
  ],
  accounts: [
    { id: 'nick-read', label: 'Nick chỉ đọc', permissions: ['read'] },
    { id: 'nick-chat', label: 'Nick tư vấn', permissions: ['read', 'chat'] },
  ],
  scopes: ['crm:read', 'crm:write'], defaultTokenAgeDays: 30, maxTokenAgeDays: 90, allowNonExpiringTokens: true,
};
const reportInput = { label: 'Codex báo cáo', toolGroups: ['reports_read'], toolNames: ['get_report'], scopes: ['crm:read'] };
const reportPreview = {
  tools: ['get_report'], toolGroups: ['reports_read'], scopes: ['crm:read'], zaloAccountIds: [], expiresAt: accessToken.expiresAt,
  selectionVersion: 'report-selection-version',
};
const supportTemplate = {
  id: 'customer-support-reply', name: 'CSKH trả lời', description: 'Đọc và trả lời hội thoại.',
  version: 1, groupIds: ['chat_read'], includeTools: ['send_message'], excludeTools: [],
  requiredTools: ['send_message'], source: 'builtin',
};
const mixedPreview = {
  scopeMode: 'mixed', expiresAt: accessToken.expiresAt, selectionVersion: 'mixed-selection-version',
  tools: [
    { name: 'get_report', groupId: 'reports_read', scope: 'crm:read', scopeMode: 'workspace', operations: [{ method: 'GET', path: '/reports' }] },
    { name: 'send_message', groupId: 'chat_send', scope: 'crm:write', scopeMode: 'nick', nickPermission: 'chat', operations: [{ method: 'POST', path: '/messages' }] },
  ],
  nickGrants: { read: ['nick-read', 'nick-chat'], chat: ['nick-chat'], admin: [] },
  excluded: [{ tool: 'send_message', accountId: 'nick-read', code: 'missing_nick_permission' }],
  missingRequiredTools: [], requiresPartialConfirmation: true,
};
const enableCombined = (canManage = false) => Object.assign(capabilities, {
  canManage, workspaceEnabled: true, patEnabled: true, patIssuanceEnabled: true, canCreateToken: true, patCombinedEnabled: true,
});
const tokenPolicy = { maxTokenAgeDays: 90, allowNonExpiringTokens: true, version: 3, updatedAt: date, updatedBy: 'me' };
const secret = 'test-secret-one-time';

const wrappers: VueWrapper[] = [];
let capabilities: {
  canManage: boolean; canViewWorkspace: boolean; canViewAudit: boolean; canViewAllAudit: boolean;
  hasOwnConnections: boolean; workspaceEnabled: boolean;
  canCreateToken?: boolean; canRotateToken?: boolean; hasOwnTokens?: boolean;
  patEnabled?: boolean; patIssuanceEnabled?: boolean; patCombinedEnabled?: boolean;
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
    if (url === `${base}/token-templates`) return { data: { items: [supportTemplate] } };
    if (url === `${base}/token-policy`) return { data: tokenPolicy };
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
    await view.get('#mcp-token-tool-get_report').setValue(true);
    post.mockResolvedValueOnce({ data: reportPreview });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    expect(post.mock.calls.map(call => call.slice(0, 2))).toEqual([[`${base}/tokens/preview`, reportInput]]);
    expect(view.get('#mcp-token-review').text()).toContain('get_report');
    expect(view.get('#mcp-token-review').text()).not.toContain('list_saved_reports');
    expect(view.find('#mcp-token-secret').exists()).toBe(false);
    post.mockResolvedValueOnce({ data: { token: accessToken, secret } });
    await findButton(view, 'Cấp token').trigger('click');
    await flushPromises();
    expect(post).toHaveBeenCalledWith(`${base}/tokens`, { ...reportInput, selectionVersion: reportPreview.selectionVersion });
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

  it('searches tool IDs, explains web-only tools, and clears the preview and selections when token scope changes', async () => {
    Object.assign(capabilities, { workspaceEnabled: true, patEnabled: true, patIssuanceEnabled: true, canCreateToken: true });
    const { view } = await open('?tab=tokens');
    await findButton(view, 'Tạo token').trigger('click');
    await flushPromises();
    await view.get('#mcp-token-search').setValue('delete_saved');
    expect(view.find('#mcp-token-tool-get_report').exists()).toBe(false);
    expect((view.get('#mcp-token-tool-delete_saved_report').element as HTMLInputElement).disabled).toBe(true);
    expect(view.get('details[open]').text()).toContain('Chỉ thao tác trên web');
    await view.get('#mcp-token-search').setValue('chi doc bao cao');
    expect(view.find('#mcp-token-tool-get_report').exists()).toBe(true);
    await findButton(view, 'Chọn tất cả công cụ khả dụng').trigger('click');
    await view.get('#mcp-token-label').setValue('Codex báo cáo');
    post.mockResolvedValueOnce({ data: { ...reportPreview, tools: ['get_report', 'list_saved_reports'] } });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    expect(post.mock.lastCall?.[1].toolNames).toEqual(['get_report', 'list_saved_reports']);
    expect(view.find('#mcp-token-review').exists()).toBe(true);
    await view.get('#mcp-token-scope').setValue('nick');
    await view.get('#mcp-token-search').setValue('');
    expect(view.find('#mcp-token-review').exists()).toBe(false);
    expect(view.find('#mcp-token-tool-get_report').exists()).toBe(false);
    await view.get('#mcp-token-account-nick-read').setValue(true);
    expect((view.get('#mcp-token-tool-send_message').element as HTMLInputElement).disabled).toBe(true);
    await view.get('#mcp-token-account-nick-read').setValue(false);
    await view.get('#mcp-token-account-nick-chat').setValue(true);
    await view.get('#mcp-token-tool-send_message').setValue(true);
    expect((view.get('#mcp-token-account-nick-read').element as HTMLInputElement).disabled).toBe(true);
    post.mockResolvedValueOnce({ data: {
      ...reportPreview, tools: ['send_message'], toolGroups: ['chat_send'], scopes: ['crm:write'],
      zaloAccountIds: ['nick-chat'],
    } });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    expect(post.mock.lastCall?.[1]).toEqual({ ...reportInput, toolGroups: ['chat_send'], toolNames: ['send_message'], scopes: ['crm:write'], zaloAccountIds: ['nick-chat'] });
    expect(view.get('#mcp-token-review').text()).toContain('Nick tư vấn');
    expect(view.get('#mcp-token-review').text()).toContain('send_message');
    await view.get('#mcp-token-account-nick-chat').setValue(false);
    expect(view.find('#mcp-token-review').exists()).toBe(false);
    await view.get('#mcp-token-tool-send_message').setValue(false);
    expect((view.get('#mcp-token-account-nick-read').element as HTMLInputElement).disabled).toBe(false);
  });

  it('loads the delegated catalog and discards an in-flight preview after the draft changes', async () => {
    Object.assign(capabilities, { canManage: true, workspaceEnabled: true, patEnabled: true, patIssuanceEnabled: true, canCreateToken: true });
    const { view } = await open('?tab=tokens');
    await findButton(view, 'Tạo token').trigger('click');
    await flushPromises();
    await view.get('#mcp-token-owner').setValue('service');
    await view.get('#mcp-token-user').setValue('workflow-user');
    await flushPromises();
    expect(get.mock.lastCall?.[1].params).toEqual({ userId: 'workflow-user', principalType: 'service' });
    await view.get('#mcp-token-label').setValue('Codex báo cáo');
    await view.get('#mcp-token-tool-get_report').setValue(true);
    let finishPreview: (response: { data: typeof reportPreview }) => void = () => {};
    post.mockImplementationOnce(() => new Promise(resolve => { finishPreview = resolve; }));
    await view.get('#mcp-token-form').trigger('submit');
    expect(post.mock.lastCall?.[1]).toEqual({ ...reportInput, userId: 'workflow-user', principalType: 'service' });
    await view.get('#mcp-token-label').setValue('Báo cáo mới');
    finishPreview({ data: reportPreview });
    await flushPromises();
    expect(view.find('#mcp-token-review').exists()).toBe(false);
    expect(post.mock.calls.every(call => call[0] === `${base}/tokens/preview`)).toBe(true);
  });

  it('refreshes the catalog and requires another preview when selection changes on the server', async () => {
    Object.assign(capabilities, { workspaceEnabled: true, patEnabled: true, patIssuanceEnabled: true, canCreateToken: true });
    const { view } = await open('?tab=tokens');
    await findButton(view, 'Tạo token').trigger('click');
    await flushPromises();
    await view.get('#mcp-token-label').setValue('Codex báo cáo');
    await view.get('#mcp-token-tool-get_report').setValue(true);
    post.mockResolvedValueOnce({ data: reportPreview });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 409, data: { code: 'MCP_TOKEN_SELECTION_CHANGED' } } });
    await findButton(view, 'Cấp token').trigger('click');
    await flushPromises();
    expect(view.find('#mcp-token-review').exists()).toBe(false);
    expect(view.find('#mcp-token-secret').exists()).toBe(false);
    expect(get.mock.calls.filter(call => call[0] === `${base}/token-catalog`)).toHaveLength(2);
    expect(view.get('[role=alert]').text()).toContain('Quyền cấp token vừa thay đổi');
    expect((findButton(view, 'Xem trước quyền cấp').element as HTMLButtonElement).disabled).toBe(true);
  });

  it('issues full access only after reviewing the mixed grants and accepting the partial result', async () => {
    enableCombined();
    const { view } = await open('?tab=tokens');
    await findButton(view, 'Tạo token').trigger('click');
    await flushPromises();
    await view.get('#mcp-token-issuance-mode').setValue('full');
    await view.get('#mcp-token-nick-mode').setValue('allEligible');
    post.mockResolvedValueOnce({ data: mixedPreview });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    const request = post.mock.lastCall?.[1];
    expect(request).toEqual({ label: 'Toàn bộ quyền khả dụng', selection: { mode: 'full' }, nickSelection: { mode: 'allEligible' } });
    const review = view.get('#mcp-token-review');
    expect(review.text()).toContain('Nick chỉ đọc');
    expect(review.text()).toContain('POST /messages');
    expect((findButton(view, 'Cấp token').element as HTMLButtonElement).disabled).toBe(true);
    await view.get('#mcp-token-accept-partial').setValue(true);
    post.mockResolvedValueOnce({ data: { token: accessToken, secret } });
    await findButton(view, 'Cấp token').trigger('click');
    await flushPromises();
    expect(post).toHaveBeenLastCalledWith(`${base}/tokens`, { ...request, selectionVersion: mixedPreview.selectionVersion, acceptPartial: true });
    expect(view.get('#mcp-token-secret').text()).toBe(secret);
  });

  it('copies a template into custom selection and preserves explicitly selected groups and exclusions after 409', async () => {
    enableCombined();
    const { view } = await open('?tab=tokens');
    await findButton(view, 'Tạo token').trigger('click');
    await flushPromises();
    await view.get('#mcp-token-issuance-mode').setValue('template');
    await view.get('#mcp-token-template').setValue(supportTemplate.id);
    expect(view.findAll('button').map(button => button.text())).not.toContain('Lưu thành mẫu');
    await findButton(view, 'Sửa quyền trong Tùy chỉnh').trigger('click');
    await view.get('#mcp-token-search').setValue('get report');
    await view.get('#mcp-token-select-group-reports_read').setValue(true);
    await view.get('#mcp-token-tool-get_report').setValue(false);
    expect(view.text()).toContain('Đã chọn 3 công cụ');
    post.mockResolvedValueOnce({ data: { ...mixedPreview, requiresPartialConfirmation: false } });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    const request = post.mock.lastCall?.[1];
    expect(request.selection).toEqual({ mode: 'custom', groupIds: ['chat_read', 'reports_read'], includeTools: ['send_message'], excludeTools: ['get_report'] });
    post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 409, data: { code: 'MCP_TOKEN_SELECTION_CHANGED' } } });
    await findButton(view, 'Cấp token').trigger('click');
    await flushPromises();
    expect(view.find('#mcp-token-review').exists()).toBe(false);
    expect((view.get('#mcp-token-select-group-reports_read').element as HTMLInputElement).checked).toBe(true);
    expect((view.get('#mcp-token-tool-get_report').element as HTMLInputElement).checked).toBe(false);
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
  });

  it('discards an old combined preview when nick selection changes and prevents issue for empty scope', async () => {
    enableCombined();
    const { view } = await open('?tab=tokens');
    await findButton(view, 'Tạo token').trigger('click');
    await flushPromises();
    let finishPreview: (response: { data: typeof mixedPreview }) => void = () => {};
    post.mockImplementationOnce(() => new Promise(resolve => { finishPreview = resolve; }));
    await view.get('#mcp-token-form').trigger('submit');
    await view.get('#mcp-token-nick-mode').setValue('selected');
    finishPreview({ data: mixedPreview });
    await flushPromises();
    expect(view.find('#mcp-token-review').exists()).toBe(false);
    await view.get('#mcp-token-account-nick-read').setValue(true);
    post.mockResolvedValueOnce({ data: { ...mixedPreview, tools: [], missingRequiredTools: ['send_message'] } });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    expect(view.get('#mcp-token-review').text()).toContain('send_message');
    expect((findButton(view, 'Cấp token').element as HTMLButtonElement).disabled).toBe(true);
  });

  it('lets workspace managers copy, edit and archive templates with their displayed version', async () => {
    enableCombined(true);
    const { view } = await open('?tab=tokens');
    await view.get('button[aria-label="Tạo bản sao CSKH trả lời"]').trigger('click');
    await flushPromises();
    await view.get('#mcp-template-name').setValue('Mẫu dùng chung');
    expect((view.get('#mcp-template-required-send_message').element as HTMLInputElement).checked).toBe(true);
    await view.get('#mcp-template-tool-send_message').setValue(false);
    await view.get('#mcp-template-tool-send_message').setValue(true);
    expect((view.get('#mcp-template-required-send_message').element as HTMLInputElement).checked).toBe(false);
    const item = { ...supportTemplate, id: 'workspace-template', name: 'Mẫu dùng chung', source: 'workspace', requiredTools: [] };
    const loadDefault = get.getMockImplementation()!;
    get.mockImplementation((url: string) => url === `${base}/token-templates` ? Promise.resolve({ data: { items: [supportTemplate, item] } }) : loadDefault(url));
    post.mockResolvedValueOnce({ data: { item } });
    await view.get('#mcp-template-form').trigger('submit');
    await flushPromises();
    expect(post).toHaveBeenLastCalledWith(`${base}/token-templates`, {
      name: item.name, description: item.description, groupIds: item.groupIds, includeTools: item.includeTools, excludeTools: [], requiredTools: [],
    });
    await view.get('button[aria-label="Chỉnh sửa Mẫu dùng chung"]').trigger('click');
    patch.mockRejectedValueOnce({ isAxiosError: true, response: { status: 409, data: { code: 'MCP_TOKEN_TEMPLATE_CHANGED' } } });
    await view.get('#mcp-template-form').trigger('submit');
    await flushPromises();
    expect(view.get('#mcp-token-templates [role=alert]').text()).toContain('Mẫu đã thay đổi');
    expect(patch).toHaveBeenLastCalledWith(`${base}/token-templates/${item.id}`, expect.objectContaining({ expectedVersion: 1 }));
    await view.get('button[aria-label="Lưu trữ Mẫu dùng chung"]').trigger('click');
    patch.mockResolvedValueOnce({ data: { item: { ...item, version: 2 } } });
    resolveConfirm(true, '');
    await flushPromises();
    expect(patch).toHaveBeenLastCalledWith(`${base}/token-templates/${item.id}`, { expectedVersion: 1, archived: true });
  });

  it('copies a legacy token scope, requires explicit refresh or custom and links to manual cutover', async () => {
    enableCombined();
    const { view } = await open('?tab=tokens');
    await view.get('button[aria-label="Tạo token thay thế Codex báo cáo"]').trigger('click');
    await flushPromises();
    expect((view.get('#mcp-token-replacement-mode').element as HTMLSelectElement).value).toBe('copy');
    const unchanged = { tools: ['get_report'], operations: [], nicks: [] };
    const change = {
      added: { tools: ['send_message'], operations: [{ tool: 'send_message', method: 'POST', path: '/messages' }], nicks: [] },
      removed: { tools: [], operations: [], nicks: [{ accountId: 'nick-read', permission: 'read' }] },
      unchanged, sourceRestricted: true,
      changedTools: [{ name: 'get_report', before: { scope: 'crm:read', scopeMode: 'workspace' },
        after: { scope: 'crm:read', scopeMode: 'nick', nickPermission: 'read' } }],
    };
    post.mockResolvedValueOnce({ data: { ...mixedPreview, requiresPartialConfirmation: false, replacementDiff: change } });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    const review = view.get('#mcp-token-review');
    expect(review.text()).toContain('Quyền hiện hành của token cũ đã bị giới hạn');
    expect(review.text()).toContain('Đổi phạm vi công cụ');
    expect(review.text()).toContain('Workspace · crm:read → Theo nick Zalo · Đọc · crm:read');
    expect(review.text()).toContain('Nick chỉ đọc · Đọc');
    expect(review.text()).toContain('Giữ nguyên');
    const first = post.mock.lastCall?.[1];
    expect(first).toMatchObject({
      userId: 'me', principalType: 'personal',
      selection: { mode: 'custom', includeTools: ['get_report'] },
      nickSelection: { mode: 'selected', accountIds: ['nick-1'] },
      replacement: { sourceTokenId: accessToken.id, sourceGeneration: 1, requestId: expect.any(String), mode: 'copy' },
    });
    await view.get('#mcp-token-replacement-mode').setValue('custom');
    expect(view.find('#mcp-token-review').exists()).toBe(false);
    await view.get('#mcp-token-nick-mode').setValue('none');
    post.mockResolvedValueOnce({ data: { ...mixedPreview, requiresPartialConfirmation: false } });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    const second = post.mock.lastCall?.[1];
    expect(second.replacement).toEqual({ ...first.replacement, mode: 'refresh' });
    post.mockResolvedValueOnce({ data: { token: { ...accessToken, id: 'replacement-token', replacementOf: accessToken.id }, secret } });
    await findButton(view, 'Cấp token').trigger('click');
    await flushPromises();
    expect(view.get('#mcp-token-secret').text()).toBe(secret);
    expect(view.text()).toContain('Chạy thử một công cụ đọc');
    const sourceLink = view.get(`a[href="#mcp-token-${accessToken.id}"]`);
    expect(sourceLink.text()).toContain('Thu hồi token cũ');
    await findButton(view, 'Đã hết hạn').trigger('click');
    expect(view.find(`#mcp-token-${accessToken.id}`).exists()).toBe(false);
    await sourceLink.trigger('click');
    await flushPromises();
    expect(document.activeElement).toBe(view.get(`#mcp-token-${accessToken.id} [data-mcp-token-revoke]`).element);
    expect(confirmState.value.open).toBe(false);
    expect(post.mock.calls.some(([url]) => url.endsWith('/revoke'))).toBe(false);
  });

  it('reloads a changed template version and preserves an edited token name for a new review', async () => {
    enableCombined();
    const { view } = await open('?tab=tokens');
    await findButton(view, 'Tạo token').trigger('click');
    await flushPromises();
    await view.get('#mcp-token-issuance-mode').setValue('template');
    await view.get('#mcp-token-template').setValue(supportTemplate.id);
    await view.get('#mcp-token-label').setValue('CSKH ca tối');
    const loadDefault = get.getMockImplementation()!;
    get.mockImplementation((url: string) => url === `${base}/token-templates`
      ? Promise.resolve({ data: { items: [{ ...supportTemplate, version: 2 }] } }) : loadDefault(url));
    post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 409, data: { code: 'MCP_TOKEN_SELECTION_CHANGED' } } });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    expect(view.get('[role=alert]').text()).toContain('Mẫu đã thay đổi');
    expect((view.get('#mcp-token-label').element as HTMLInputElement).value).toBe('CSKH ca tối');
    expect((view.get('#mcp-token-template').element as HTMLSelectElement).value).toBe(supportTemplate.id);
    post.mockResolvedValueOnce({ data: mixedPreview });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    expect(post.mock.lastCall?.[1].selection).toEqual({ mode: 'template', templateId: supportTemplate.id, templateVersion: 2 });
  });

  it('keeps revoke available to the service recipient without offering service self issuance', async () => {
    enableCombined();
    const loadDefault = get.getMockImplementation()!;
    get.mockImplementation((url: string) => url === `${base}/tokens` ? Promise.resolve({ data: {
      items: [{ ...accessToken, principalType: 'service' }], nextCursor: null,
    } }) : loadDefault(url));
    const { view } = await open('?tab=tokens');
    expect(view.find('button[aria-label="Tạo token thay thế Codex báo cáo"]').exists()).toBe(false);
    expect(view.find('button[aria-label="Thu hồi token Codex báo cáo"]').exists()).toBe(true);
  });

  it('identifies a replacement issued after a lost response and keeps the secret hidden', async () => {
    enableCombined();
    const { view } = await open('?tab=tokens');
    await view.get('button[aria-label="Tạo token thay thế Codex báo cáo"]').trigger('click');
    await flushPromises();
    post.mockResolvedValueOnce({ data: { ...mixedPreview, requiresPartialConfirmation: false } });
    await view.get('#mcp-token-form').trigger('submit');
    await flushPromises();
    post.mockRejectedValueOnce({
      isAxiosError: true, response: { status: 409, data: { code: 'MCP_TOKEN_REPLACEMENT_EXISTS', tokenId: 'existing-successor' } },
    });
    await findButton(view, 'Cấp token').trigger('click');
    await flushPromises();
    expect(view.get('[role=alert]').text()).toContain('existing-successor');
    expect(view.find('#mcp-token-form').exists()).toBe(false);
    expect(view.find('#mcp-token-secret').exists()).toBe(false);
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

  it('opens connections for a retired review link without requesting approval data', async () => {
    const { view } = await open('?tab=approvals&approvalId=retired');
    expect(view.get('#mcp-tab-connections').attributes('aria-selected')).toBe('true');
    expect(view.find('#mcp-tab-approvals').exists()).toBe(false);
    expect(view.text()).toContain(connection.clientName);
    expect(get.mock.calls.map(([url]) => url)).toEqual([`${base}/capabilities`, `${base}/connections`]);
  });
});
