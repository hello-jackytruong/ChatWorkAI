import { isChatbotEnabled, isEnabledByDefault, isMcpApprovalsEnabled, isMcpPatRolloutEnabled } from '../../config/features.js';
import { approvalDisposition, enableBotOperation } from './approval-operation-policy.js';
import { getMcpOperation } from './operation-policy.js';
import { assistantPatGroups } from './pat-assistant-catalog.js';
import { organizationPatGroups } from './pat-organization-catalog.js';
import { zaloPatGroups } from './pat-zalo-catalog.js';
import { patTool as tool, type PatGroup as Group, type PatToolDefinition as Definition } from './pat-catalog-types.js';
import type { McpScope } from './provider.js';

export type { Grant, NickPermission } from './pat-catalog-types.js';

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
const legacyGroups: readonly Group[] = [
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
const conversationRead = [['conversation', 'access']] as const;
const friendRead = [['friend', 'access']] as const;
const friendEdit = [['friend', 'access'], ['friend', 'edit']] as const;
const nickRead = { nick: { permission: 'read' } } as const;
const nickChat = { nick: { permission: 'chat' } } as const;

function webOnly(name: string, webPath: string, routes: string[]): Definition {
  return { ...tool(name, write, routes, chatEdit, senderNick), webPath };
}

const expandedGroups: readonly Group[] = [
  { id: 'crm_search', label: 'Tìm khách hàng và đọc lịch hẹn', rollout: 'inbox', tools: [
    tool('search_contacts', read, ['GET /contacts'], contactAccess),
    tool('list_appointments', read, ['GET /appointments'], [['appointment', 'access']]),
  ] },
  { id: 'inbox_read', label: 'Tìm hội thoại và đọc tin nhắn', accountBound: true, rollout: 'inbox', tools: [
    tool('list_conversations', read, ['GET /conversations'], conversationRead, nickRead),
    tool('list_conversation_messages', read, ['GET ' + conversation + '/messages'], conversationRead, conversationNick),
  ] },
  { id: 'inbox_manage', label: 'Cập nhật hội thoại CRM theo nick', accountBound: true, rollout: 'inbox', tools: [
    tool('open_direct_conversation', write, ['POST /friends/:id/ensure-conversation', 'POST /conversations/ensure-by-uid'], chatEdit,
      { ...nickChat, anyGrant: [...contactAccess, ...friendRead] }),
    tool('mark_conversation_read', write, ['POST ' + conversation + '/mark-read'], chatEdit, conversationNick),
    tool('edit_message', write, ['POST ' + conversation + '/messages/:id/edit'], chatEdit, senderNick),
    webOnly('pin_conversation', '/chat', ['POST ' + conversation + '/pin']),
    webOnly('unpin_conversation', '/chat', ['POST ' + conversation + '/unpin']),
  ] },
  { id: 'inbox_send_card', label: 'Đề xuất gửi thẻ liên hệ theo nick', accountBound: true, rollout: 'inbox', tools: [
    tool('send_contact_card', write, ['POST ' + conversation + '/card'], [...chatEdit, ...friendRead], senderNick),
  ] },
  { id: 'inbox_zalo_actions', label: 'Tương tác tin nhắn Zalo', accountBound: true, rollout: 'inbox', tools: [
    webOnly('add_message_reaction', '/chat', ['POST ' + conversation + '/reactions']),
    webOnly('remove_message_reaction', '/chat', ['DELETE ' + conversation + '/reactions']),
    webOnly('remove_zalo_message_reaction', '/chat', ['DELETE ' + conversation + '/reactions']),
    webOnly('forward_message', '/chat', ['POST ' + conversation + '/forward']),
    webOnly('recall_message', '/chat', ['POST ' + conversation + '/messages/:id/undo']),
  ] },
  { id: 'crm_tags_read', label: 'Đọc nhãn của khách hàng CRM', rollout: 'inbox', tools: [
    tool('list_contact_tags', read, ['GET /contacts/:id/crm-tags'], contactAccess),
  ] },
  { id: 'crm_tags_write', label: 'Tạo và gắn nhãn CRM', rollout: 'inbox', tools: [
    tool('assign_contact_tag', write, ['POST /contacts/:id/crm-tags'], [...contactAccess, ...contactEdit]),
    tool('create_tag', write, ['POST /tags'], [['settings', 'edit']]),
  ] },
  { id: 'nick_tags_read', label: 'Tra nhãn Zalo và sticker theo nick', accountBound: true, rollout: 'inbox', tools: [
    tool('list_tags', read, ['GET /tags'], [...contactAccess, ...friendRead, ...nickAccess], nickRead),
    tool('list_friend_tags', read, ['GET /friends/:id/tags'], friendRead, { nick: { ...nickRead.nick, segment: 4, viaFriend: true } }),
    tool('search_stickers', read, ['GET /zalo-sticker-list'], nickAccess, nickRead),
  ] },
  { id: 'nick_tags_write', label: 'Gắn nhãn bạn bè theo nick', accountBound: true, rollout: 'inbox', tools: [
    tool('assign_friend_tag', write, ['POST /friends/:id/tags'], friendEdit, { nick: { ...nickChat.nick, segment: 4, viaFriend: true } }),
  ] },
  { id: 'zalo_health_summary', label: 'Tổng hợp sức khỏe nick đã chọn', accountBound: true, rollout: 'inbox', tools: [
    tool('list_zalo_account_health', read, ['GET /zalo-accounts/health'], nickAccess, nickRead),
    tool('get_zalo_health_summary', read, ['GET /zalo-accounts/health-summary'], nickAccess, nickRead),
  ] },
  { id: 'zalo_org_limits', label: 'Đọc giới hạn SDK của tổ chức', rollout: 'inbox', tools: [
    tool('get_zalo_org_sdk_limits', admin, ['GET /zalo-accounts/health-sdk-limits'], [['settings', 'edit']]),
  ] },
  { id: 'reports_delete', label: 'Đề xuất xóa báo cáo đã lưu', rollout: 'inbox', tools: [
    tool('delete_saved_report', write, ['DELETE /saved-reports/:id'], reportAccess),
  ] },
];

export const patToolGroups = [...legacyGroups, ...expandedGroups, ...assistantPatGroups, ...organizationPatGroups, ...zaloPatGroups];
const definitions = new Map(patToolGroups.flatMap(group => group.tools.map(definition =>
  [definition.name, { ...definition, rollout: group.rollout, personalOnly: definition.personalOnly ?? group.personalOnly }] as const)));

export function patToolDefinition(name: string) {
  return definitions.get(name);
}

export const patOperationGrant = (name: string, operation: string) => name + ' ' + operation;

// Rows predating paired grants retain the exact operations they could acquire before expansion.
export function legacyPatOperationGrants(tools: readonly string[], operations: readonly string[]) {
  return legacyGroups.flatMap(group => group.tools.flatMap(tool => tools.includes(tool.name)
    ? tool.operations.filter(operation => operations.includes(operation)).map(operation => patOperationGrant(tool.name, operation)) : []));
}

function operationApproval(operation: string) {
  const [method = '', path = ''] = operation.split(' ');
  return approvalDisposition(method, path, 'pat');
}

export function isPatOperationAvailable(operation: string, scope?: McpScope) {
  const [method = '', path = ''] = operation.split(' ');
  const rule = getMcpOperation({ method, url: path.replaceAll(':id', 'pat-check') });
  const disposition = operationApproval(operation);
  if (method === 'POST' && path.startsWith('/api/v1/chatbot/')) {
    const replay = path.endsWith('/replay-operations');
    if (replay && !isEnabledByDefault(process.env.MCP_CHATBOT_REPLAY_ENABLED)) return false;
    if ((replay || path.endsWith('/draft-replay-operations') || path === enableBotOperation) && !isChatbotEnabled()) return false;
  }
  return !!rule && (!scope || scope === rule.scope) && `${rule.method} ${rule.path}` === operation &&
    (disposition === 'allow' || (disposition === 'approval' && isMcpApprovalsEnabled()));
}

type AvailabilityReason = 'web_only' | 'rollout_disabled' | 'approval_disabled' | 'tool_unavailable';
function availability(name: string): AvailabilityReason | undefined {
  const definition = definitions.get(name);
  if (!definition) return 'tool_unavailable';
  if (definition.webPath) return 'web_only';
  if (definition.rollout && !isMcpPatRolloutEnabled(definition.rollout)) return 'rollout_disabled';
  if (definition.operations.some(operation => isPatOperationAvailable(operation, definition.scope))) return;
  return !isMcpApprovalsEnabled() && definition.operations.some(operation => operationApproval(operation) === 'approval')
    ? 'approval_disabled' : 'tool_unavailable';
}

export function availablePatOperations(name: string) {
  const definition = definitions.get(name);
  return !definition || availability(name) ? []
    : definition.operations.filter(operation => isPatOperationAvailable(operation, definition.scope));
}

export function canRequestPatApproval(operationGrants: readonly string[]) {
  return operationGrants.some(grant => {
    const [name] = grant.split(' ', 1);
    const operation = grant.slice(name!.length + 1);
    return availablePatOperations(name!).includes(operation) && operationApproval(operation) === 'approval';
  });
}

export type PatAllowlist = {
  tools: readonly string[];
  operationGrants: readonly string[];
  zaloAccountIds: readonly string[];
};

export function patAllowsOperation(auth: PatAllowlist, operation: string, name: string | undefined, url: string | undefined) {
  if (!name || !url || !auth.tools.includes(name) || !auth.operationGrants.includes(patOperationGrant(name, operation)) ||
    !availablePatOperations(name).includes(operation)) return false;
  const definition = definitions.get(name)!;
  const method = operation.slice(0, operation.indexOf(' '));
  const rule = getMcpOperation({ method, url });
  if (!rule || `${rule.method} ${rule.path}` !== operation || rule.scope !== definition.scope) return false;
  if (!definition.nick) return !auth.zaloAccountIds.length;
  if (!auth.zaloAccountIds.length) return false;
  if (definition.nick.segment === undefined) return true;
  const targetId = patResourceId(definition, url);
  return !!targetId && (definition.nick.viaConversation || definition.nick.viaFriend || auth.zaloAccountIds.includes(targetId));
}

export function patResourceId(definition: Definition, url: string) {
  const index = definition.nick?.segment;
  if (index === undefined) return;
  return url.split('?')[0]!.split('/')[index]?.replace(/%3A/gi, ':');
}

type PersonalizedReason = 'missing_permission' | 'no_eligible_nick' | 'issuance_disabled' | 'tool_unavailable' | 'personal_only';
export function publicPatCatalog(restriction?: (tool: Definition, groupId: string) => PersonalizedReason | undefined) {
  return patToolGroups.map(({ id, label, accountBound, tools }) => {
    const entries = tools.map(({ name }) => {
      const tool = definitions.get(name)!;
      const reason = availability(tool.name) ?? restriction?.(tool, id);
      return {
        name: tool.name, scope: tool.scope, available: reason === undefined, reason,
        requiresApproval: tool.operations.some(operation => operationApproval(operation) === 'approval'),
        nickPermission: tool.nick?.permission, webPath: tool.webPath,
        requiredGrants: tool.grants.map(grant => grant.join('.')),
        anyGrants: tool.anyGrant?.map(grant => grant.join('.')),
        organizationAdmin: tool.organizationAdmin,
        personalOnly: tool.personalOnly,
      };
    });
    return { id, label, scopes: [...new Set(entries.filter(tool => tool.available).map(tool => tool.scope))],
      toolCount: entries.filter(tool => tool.available).length, tools: entries,
      allowsAccountRestriction: !!accountBound, requiresAccountRestriction: !!accountBound };
  });
}
