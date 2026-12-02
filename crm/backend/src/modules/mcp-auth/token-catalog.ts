import type { Action, Resource } from '../rbac/permission-types.js';
import { isMcpApprovalsEnabled } from '../../config/features.js';
import { approvalDisposition } from './approval-operation-policy.js';
import { getMcpOperation } from './operation-policy.js';
import type { McpScope } from './provider.js';

export type Grant = readonly [Resource, Action];
type NickPermission = 'read' | 'chat' | 'admin';
type NickRestriction = { segment: number; permission: NickPermission; viaConversation?: true };
type Definition = {
  name: string;
  scope: McpScope;
  operations: readonly string[];
  grants: readonly Grant[];
  nick?: NickRestriction;
  organizationAdmin?: true;
};
type Group = {
  id: string;
  label: string;
  tools: readonly Definition[];
  accountBound?: true;
};

function tool(name: string, scope: McpScope, routes: string[], grants: readonly Grant[], options?: Pick<Definition, 'nick' | 'organizationAdmin'>): Definition {
  return {
    name, scope, grants, ...options,
    operations: routes.map(route => route.replace(' /', ' /api/v1/')),
  };
}
const read = 'crm:read';
const write = 'crm:write';
const admin = 'crm:admin';
const groupAdmin = 'group:admin';
const reportAccess = [['engagement_score', 'access']] as const;
const teamReports = [...reportAccess, ['engagement_score', 'view_all']] as const;
const auditAccess = [['audit_log', 'access'], ['audit_log', 'view_all']] as const;
const contactAccess = [['contact', 'access']] as const;
const contactEdit = [['contact', 'edit']] as const;
const nickAccess = [['zalo_account', 'access']] as const;
const dashboardSections = ['kpi', 'message-volume', 'pipeline', 'sources', 'appointments'];
const reports = ['messages', 'contacts', 'appointments', 'overview', 'nick-fleet', 'sales-performance', 'pipeline', 'engagement', 'crm-usage'];
const analytics = ['conversion-funnel', 'team-performance', 'response-time'];
const nickDetail = { nick: { segment: 5, permission: 'read' } } as const;
const nickGroup = { nick: { segment: 4, permission: 'read' } } as const;
const nickGroupAdmin = { nick: { segment: 4, permission: 'admin' } } as const;
const groups = '/zalo-accounts/:id/groups';
const group = groups + '/:id';
const conversation = '/conversations/:id';
const conversationNick = { nick: { segment: 4, permission: 'read', viaConversation: true } } as const;
const senderNick = { nick: { segment: 4, permission: 'chat', viaConversation: true } } as const;
const chatEdit = [['conversation', 'access'], ['conversation', 'edit']] as const;

export const patScopes: readonly McpScope[] = [read, write, groupAdmin, admin];
export const approvalStatusTool = 'get_mcp_approval_status';

// A group is a menu of existing tools. Issuance stores concrete names and operation templates.
export const patToolGroups: readonly Group[] = [
  { id: 'reports_read', label: 'Báo cáo chỉ đọc', tools: [
    tool('get_crm_dashboard', read, dashboardSections.map(value => 'GET /dashboard/' + value), reportAccess),
    tool('get_dashboard_action_hub_me', read, ['GET /dashboard/action-hub/me'], reportAccess),
    tool('get_dashboard_action_hub_team', read, ['GET /dashboard/action-hub/team'], reportAccess),
    tool('list_dashboard_picker_users', read, ['GET /dashboard/action-hub/picker/users'], reportAccess),
    tool('list_dashboard_picker_departments', read, ['GET /dashboard/action-hub/picker/depts'], reportAccess),
    tool('get_crm_report', read, reports.map(value => 'GET /reports/' + value), teamReports),
    tool('get_crm_analytics', read, analytics.map(value => 'GET /analytics/' + value), reportAccess),
    tool('run_custom_report', read, ['POST /analytics/custom'], reportAccess),
    tool('list_saved_reports', read, ['GET /saved-reports'], reportAccess),
    tool('get_saved_report', read, ['GET /saved-reports/:id'], reportAccess),
    tool('run_saved_report', read, ['POST /saved-reports/:id/run'], reportAccess),
    tool('export_crm_report', read, ['GET /reports/export'], teamReports),
  ] },
  { id: 'reports_manage', label: 'Chỉnh sửa báo cáo đã lưu', tools: [
    tool('create_saved_report', write, ['POST /saved-reports'], reportAccess),
    tool('update_saved_report', write, ['PUT /saved-reports/:id'], reportAccess),
    tool('delete_saved_report', write, ['DELETE /saved-reports/:id'], reportAccess),
  ] },
  { id: 'reports_admin', label: 'Báo cáo quản trị', tools: [
    tool('get_audit_report', admin, ['GET /reports/audit'], auditAccess),
    tool('get_dashboard_action_hub_system', admin, ['GET /dashboard/action-hub/system'], auditAccess, { organizationAdmin: true }),
  ] },
  { id: 'crm_read', label: 'Đọc khách hàng CRM', tools: [
    tool('get_contact', read, ['GET /contacts/:id'], contactAccess),
    tool('list_contact_notes', read, ['GET /contacts/:id/notes'], contactAccess),
    tool('list_contact_statuses', read, ['GET /settings/statuses'], contactAccess),
  ] },
  { id: 'crm_write', label: 'Cập nhật khách hàng và lịch hẹn', tools: [
    tool('add_contact_note', write, ['POST /contacts/:id/notes'], contactEdit),
    tool('update_contact_status', write, ['PUT /contacts/:id'], contactEdit),
    tool('create_appointment', write, ['POST /appointments'], [['appointment', 'create']]),
    tool('update_appointment', write, ['PUT /appointments/:id'], [['appointment', 'edit']]),
    tool('update_appointment_status', write, ['PATCH /appointments/:id/status'], [['appointment', 'edit']]),
    tool('remove_contact_tag', write, ['DELETE /contacts/:id/crm-tags/:id'], contactEdit),
    tool('remove_friend_tag', write, ['DELETE /friends/:id/tags/:id'], [['friend', 'edit']]),
  ] },
  { id: 'chat_read', label: 'Đọc hội thoại của nick đã chọn', accountBound: true, tools: [
    tool('get_conversation', read, ['GET ' + conversation], [['conversation', 'access']], conversationNick),
  ] },
  { id: 'chat_send', label: 'Đề xuất gửi tin nhắn từ nick đã chọn', accountBound: true, tools: [
    tool('send_message', write, ['POST ' + conversation + '/messages'], chatEdit, senderNick),
    tool('send_attachments', write, ['POST ' + conversation + '/attachments'], chatEdit, senderNick),
    tool('send_sticker', write, ['POST ' + conversation + '/sticker'], chatEdit, senderNick),
    tool('send_link', write, ['POST ' + conversation + '/link'], chatEdit, senderNick),
  ] },
  { id: 'media_trash', label: 'Đề xuất dọn thùng rác phương tiện', tools: [
    tool('empty_crm_media_trash', write, ['DELETE /media/trash/empty'], [['media', 'access'], ['media', 'delete']]),
  ] },
  { id: 'zalo_health', label: 'Sức khỏe của nick đã chọn', accountBound: true, tools: [
    tool('get_zalo_account_health', read, ['GET /zalo-accounts/health/:id'], nickAccess, nickDetail),
    tool('get_zalo_account_sdk_limits', read, ['GET /zalo-accounts/health/:id/sdk-limits'], nickAccess, nickDetail),
  ] },
  { id: 'zalo_groups_read', label: 'Đọc nhóm của nick đã chọn', accountBound: true, tools: [
    tool('list_groups', read, ['GET ' + groups], nickAccess, nickGroup),
    tool('get_group_details', read, ['GET ' + group], nickAccess, nickGroup),
    tool('list_group_members', read, ['GET ' + group + '/members'], nickAccess, nickGroup),
    tool('list_group_polls', read, ['GET ' + group + '/polls'], nickAccess, nickGroup),
    tool('get_group_poll', read, ['GET ' + group + '/polls/:id'], nickAccess, nickGroup),
  ] },
  { id: 'zalo_groups_admin', label: 'Đọc thông tin quản trị nhóm của nick đã chọn', accountBound: true, tools: [
    tool('get_group_invite_link', groupAdmin, ['GET ' + group + '/link'], nickAccess, nickGroupAdmin),
    tool('list_pending_group_members', groupAdmin, ['GET ' + group + '/pending'], nickAccess, nickGroupAdmin),
    tool('list_blocked_group_members', groupAdmin, ['GET ' + group + '/blocked'], nickAccess, nickGroupAdmin),
  ] },
];
const definitions = new Map(patToolGroups.flatMap(item => item.tools.map(definition => [definition.name, definition] as const)));

export function patToolDefinition(name: string) {
  return definitions.get(name);
}

export function isPatOperationAvailable(operation: string) {
  const [method = '', path = ''] = operation.split(' ');
  const rule = getMcpOperation({ method, url: path.replaceAll(':id', 'pat-check') });
  const disposition = approvalDisposition(method, path);
  return !!rule && `${rule.method} ${rule.path}` === operation &&
    (disposition === 'allow' || (disposition === 'approval' && isMcpApprovalsEnabled()));
}

export function canRequestPatApproval(tools: string[], operations: string[]) {
  const approvedRoutes = new Set(operations.filter(operation => {
    const [method = '', path = ''] = operation.split(' ');
    return approvalDisposition(method, path) === 'approval' && isPatOperationAvailable(operation);
  }));
  return tools.some(name => definitions.get(name)?.operations.some(operation => approvedRoutes.has(operation)));
}

export type PatAllowlist = {
  tools: readonly string[];
  operations: readonly string[];
  zaloAccountIds: readonly string[];
};

export function patAllowsOperation(auth: PatAllowlist, operation: string, tool: string | undefined, url: string | undefined) {
  if (!tool || !url || !auth.tools.includes(tool) || !auth.operations.includes(operation) || !isPatOperationAvailable(operation)) return false;
  const definition = definitions.get(tool);
  if (!definition?.operations.includes(operation)) return false;
  const method = operation.slice(0, operation.indexOf(' '));
  const rule = getMcpOperation({ method, url });
  if (!rule || `${rule.method} ${rule.path}` !== operation) return false;
  if (!auth.zaloAccountIds.length) return !definition.nick;
  const targetId = patResourceId(definition, url);
  return !!targetId && (definition.nick?.viaConversation || auth.zaloAccountIds.includes(targetId));
}

export function patResourceId(definition: Definition, url: string) {
  const index = definition.nick?.segment;
  if (index === undefined) return;
  return url.split('?')[0]!.split('/')[index]?.replace(/%3A/gi, ':');
}

export function publicPatCatalog() {
  return patToolGroups.flatMap(({ id, label, accountBound, tools }) => {
    const available = tools.filter(item => item.operations.some(isPatOperationAvailable));
    if (!available.length) return [];
    return [{ id, label, scopes: [...new Set(available.map(item => item.scope))], toolCount: available.length,
      allowsAccountRestriction: !!accountBound, requiresAccountRestriction: !!accountBound }];
  });
}
