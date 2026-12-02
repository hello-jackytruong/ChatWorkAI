import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, segment, tool, type CrmClient } from './client.ts';

const settings = 'crm:admin';
const preferenceKey = z.string().regex(/^[a-z][a-z\d._-]{0,79}$/i);
const confirm = z.literal(true).describe('Confirm the described side effect.');
const operationId = id.describe('Unique ID for this action. Reuse it only to check or retry the same request.');
const label = z.string().trim().min(1).max(160);
const pagination = { limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).max(1_000_000).optional() };
const when = { from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() };
const imageMime = z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const maxInlineImageBytes = 512 * 1024;
const image = {
  imageBase64: z.base64().min(4).max(Math.ceil(maxInlineImageBytes / 3) * 4),
  mimeType: imageMime,
};
const imagesByMime = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' } as const;
const grants = z.record(z.string().max(80), z.record(z.string().max(30), z.boolean()));
const configuration = z.object({
  spreadsheetId: z.string().regex(/^[\w-]{1,256}$/).optional(),
  sheetName: z.string().trim().min(1).max(100).optional(),
  chatId: z.string().regex(/^(?:-?\d{1,22}|@[A-Za-z0-9_]{5,32})$/).optional(),
}).strict().optional();
const integrationFields = { name: label.optional(), enabled: z.boolean().optional(), config: configuration };

function imageForm(field: 'avatar' | 'image', base64: string, mimeType: z.infer<typeof imageMime>) {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.byteLength === 0 || bytes.byteLength > maxInlineImageBytes) throw new Error('Supply an image up to 512 KiB or upload it in CRM.');
  const form = new FormData();
  form.set(field, new Blob([Uint8Array.from(bytes)], { type: mimeType }), field + '.' + imagesByMime[mimeType]);
  return form;
}

const integrationLog = z.object({
  id: id.optional(), direction: z.string().optional(), recordCount: z.number().optional(),
  status: z.enum(['success', 'partial', 'failed']), createdAt: z.string().optional(),
  errorCode: z.literal('CONNECTOR_SYNC_FAILURE').nullish(),
});
const integration = z.object({
  id, type: z.enum(['google_sheets', 'telegram', 'zapier']), name: z.string(), enabled: z.boolean(),
  lastSyncAt: z.string().nullish(), createdAt: z.string().optional(), updatedAt: z.string().optional(),
  configured: z.boolean(), syncLogs: z.array(integrationLog).optional(),
});
const settingsPath = '/settings/dev/api';
const integrationPath = '/settings/channels/integrations';
const keyState = z.object({ configured: z.boolean(), updatedAt: z.string().nullable() });
const telegramState = z.object({
  botConfigured: z.boolean(), provisionerConfigured: z.boolean(), enabled: z.boolean(), linked: z.boolean(),
});

function project<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error('CRM returned an unexpected organization response.');
  return result.data;
}

export function registerOrganizationTools(server: McpServer, crm: CrmClient) {
  const admin = <S extends z.ZodRawShape>(
    name: string, description: string, schema: S,
    execute: (input: z.output<z.ZodObject<S>>) => Promise<unknown>,
    readOnly = true, destructive = false,
  ) => tool(server, name, description, schema, execute, readOnly, destructive, settings);

  tool(server, 'get_my_crm_profile', 'Read your own CRM profile, organization, department and current grants.', {}, () => crm('/profile'));
  tool(server, 'update_my_crm_profile', 'Change your own display name or remove your avatar.', {
    fullName: z.string().trim().min(2).max(80).optional(), avatarUrl: z.null().optional(),
  }, (body) => crm('/me/profile', { method: 'PATCH', body }), false);
  tool(server, 'upload_my_crm_avatar', 'Replace your CRM avatar with an attached image encoded as base64.', image,
    ({ imageBase64, mimeType }) => crm('/me/avatar', { method: 'POST', body: imageForm('avatar', imageBase64, mimeType) }), false);
  tool(server, 'list_my_crm_preferences', 'List your own server-stored CRM preferences.', {}, () => crm('/me/preferences'));
  tool(server, 'get_my_crm_preference', 'Read one of your server-stored CRM preferences.', { key: preferenceKey },
    ({ key }) => crm('/me/preferences/' + segment(key)));
  tool(server, 'set_my_crm_preference', 'Set one of your server-stored CRM preferences.', {
    key: preferenceKey, value: z.json(),
  }, ({ key, value }) => crm('/me/preferences/' + segment(key), { method: 'PUT', body: { value } }), false);
  tool(server, 'reset_my_crm_preference', 'Reset one of your server-stored CRM preferences.', { key: preferenceKey },
    ({ key }) => crm('/me/preferences/' + segment(key), { method: 'DELETE' }), false);

  tool(server, 'get_crm_organization', 'Read your organization profile and branding.', {}, () => crm('/organization'));
  admin('update_crm_organization', 'Update your organization profile or login branding. Pass an empty branding value to clear that field.', {
    name: label.optional(), timezone: z.string().regex(/^[+-](0\d|1[0-4]):(00|15|30|45)$/).optional(),
    logoUrl: z.string().max(2048).optional(), slogan: z.string().max(200).optional(),
    copyright: z.string().max(200).optional(), emailDomain: z.string().max(255).optional(),
  }, (body) => crm('/organization', { method: 'PUT', body }), false);
  tool(server, 'list_crm_employee_directory', 'Read the organization directory as the current caller, with role-based contact fields.', {}, () => crm('/users'));
  admin('list_crm_employees', 'List employees and their administrative role, department and permission-group assignments.', {
    departmentId: id.optional(), permissionGroupId: id.optional(), q: label.optional(), active: z.boolean().optional(), ...pagination,
  }, (query) => crm('/rbac/users', { query }));
  admin('prepare_crm_employee_creation', 'Get the authenticated CRM form where authorized staff can create an employee and enter the initial password.', {}, async () => {
    await crm('/users/creation-handoff');
    return { status: 'requires_web', settingsPath: '/settings/rbac/users?create=password' };
  });
  admin('update_crm_employee', 'Update an employee record. A separate backend permission governs role and organization-team changes.', {
    userId: id, fullName: z.string().trim().min(2).max(80).optional(), email: z.email().max(254).nullable().optional(),
    phone: z.string().max(30).nullable().optional(), role: z.enum(['admin', 'member']).optional(), teamId: id.nullable().optional(),
  }, ({ userId, ...body }) => crm('/users/' + segment(userId), { method: 'PUT', body }), false, true);
  admin('reactivate_crm_employee', 'Reactivate a deactivated employee as the organization owner.', { userId: id },
    ({ userId }) => crm('/users/' + segment(userId), { method: 'PUT', body: { isActive: true } }), false);
  admin('deactivate_crm_employee', 'Deactivate an employee as organization owner. Hand off assigned records first.', { userId: id, confirm },
    ({ userId }) => crm('/users/' + segment(userId), { method: 'DELETE' }), false, true);
  admin('handoff_crm_employee_records', 'Transfer the selected kinds of assigned records to an active colleague in the same organization.', {
    userId: id, toUserId: id, operationId, confirm,
    transfer: z.object({ contacts: z.boolean().optional(), nicks: z.boolean().optional(), appointments: z.boolean().optional() }).optional(),
  }, ({ userId, confirm: _confirm, ...body }) => crm('/users/' + segment(userId) + '/handoff', { method: 'POST', body }), false, true);
  admin('bulk_assign_crm_employees', 'Assign employees to a department, permission group or both. Use null to clear an assignment.', {
    userIds: z.array(id).min(1).max(100), departmentId: id.nullable().optional(), permissionGroupId: id.nullable().optional(),
  }, (body) => crm('/users/bulk-assign', { method: 'POST', body }), false, true);
  admin('assign_crm_employee_permission_group', 'Change one employee permission group. Use null to clear it.', {
    userId: id, permissionGroupId: id.nullable(),
  }, ({ userId, ...body }) => crm('/rbac/users/' + segment(userId) + '/permission-group', { method: 'PATCH', body }), false, true);

  admin('list_crm_departments', 'Read the organization department tree with member counts.', {}, () => crm('/departments'));
  admin('list_crm_department_members', 'List employees in a department and its children.', { departmentId: id },
    ({ departmentId }) => crm('/departments/' + segment(departmentId) + '/members-tree'));
  admin('create_crm_department', 'Create a department, optionally under an existing parent.', {
    name: z.string().trim().min(1).max(100), parentId: id.nullable().optional(), displayOrder: z.number().int().optional(), operationId,
  }, (body) => crm('/departments', { method: 'POST', body }), false);
  admin('update_crm_department', 'Rename, reorder or move a department.', {
    departmentId: id, name: z.string().trim().min(1).max(100).optional(), parentId: id.nullable().optional(), displayOrder: z.number().int().optional(),
  }, ({ departmentId, ...body }) => crm('/departments/' + segment(departmentId), { method: 'PATCH', body }), false, true);
  admin('archive_crm_department', 'Archive an empty department after moving its members and child departments.', { departmentId: id },
    ({ departmentId }) => crm('/departments/' + segment(departmentId), { method: 'DELETE' }), false, true);
  admin('assign_crm_department_member', 'Move an employee to a department with a member, leader or deputy assignment.', {
    departmentId: id, userId: id, deptRole: z.enum(['member', 'leader', 'deputy']).default('member'),
  }, ({ departmentId, ...body }) => crm('/departments/' + segment(departmentId) + '/members', { method: 'POST', body }), false, true);
  admin('remove_crm_department_member', 'Remove an employee from the named department.', { departmentId: id, userId: id },
    ({ departmentId, userId }) => crm('/departments/' + segment(departmentId) + '/members/' + segment(userId), { method: 'DELETE' }), false, true);

  admin('list_crm_permission_groups', 'Read the permission-group tree and current grants.', {}, () => crm('/permission-groups'));
  admin('list_crm_permission_actions', 'Read the organization permission resources and actions accepted in the grant matrix.', {}, () => crm('/permission-groups/meta'));
  admin('get_crm_permission_group', 'Read one permission group and its current grants.', { permissionGroupId: id },
    ({ permissionGroupId }) => crm('/permission-groups/' + segment(permissionGroupId)));
  admin('create_crm_permission_group', 'Create a permission group with grant values the caller can delegate.', {
    name: label, parentId: id.nullable().optional(), cloneFromId: id.optional(), grants: grants.optional(), operationId,
  }, (body) => crm('/permission-groups', { method: 'POST', body }), false, true);
  admin('update_crm_permission_group', 'Update a permission group. Replacing grants affects all assigned employees immediately.', {
    permissionGroupId: id, name: label.optional(), parentId: id.nullable().optional(),
    displayOrder: z.number().int().optional(), grants: grants.optional(),
  }, ({ permissionGroupId, ...body }) => crm('/permission-groups/' + segment(permissionGroupId), { method: 'PATCH', body }), false, true);
  admin('archive_crm_permission_group', 'Archive a custom permission group after moving its employees and child groups.', { permissionGroupId: id },
    ({ permissionGroupId }) => crm('/permission-groups/' + segment(permissionGroupId), { method: 'DELETE' }), false, true);

  tool(server, 'list_my_crm_notifications', 'Read your current CRM alerts for unreplied conversations, appointments and linked nick status.', {},
    () => crm('/notifications'));
  admin('list_crm_admin_audit_events', 'Read administrative audit events with actor, action, date and pagination filters.', {
    action: label.optional(), actorId: id.optional(), ...when, ...pagination,
  }, (query) => crm('/audit-logs', { query }));
  registerNotificationTools(admin, crm);
  registerIntegrationTools(admin, crm);

  tool(server, 'get_telegram_bridge_status', 'Read Telegram Bridge availability, nick state and your pairing status for an accessible nick.', {
    zaloAccountId: id,
  }, async ({ zaloAccountId }) => project(telegramState, await crm('/telegram-bridge/' + segment(zaloAccountId) + '/status')));
  tool(server, 'prepare_telegram_bridge_link', 'Get the authenticated CRM page for creating your Telegram pairing code.', {
    zaloAccountId: id,
  }, async ({ zaloAccountId }) => {
    const status = project(z.object({ botConfigured: z.boolean(), linked: z.boolean() }),
      await crm('/telegram-bridge/' + segment(zaloAccountId) + '/link-handoff'));
    return { status: 'requires_web', settingsPath: '/settings/channels/zalo?account=' + segment(zaloAccountId), ...status };
  });
  admin('enable_telegram_bridge', 'Provision or re-enable Telegram Bridge for a nick that you can manage.', { zaloAccountId: id, operationId, confirm },
    async ({ zaloAccountId, operationId }) => project(z.object({ ok: z.boolean(), enabled: z.boolean() }),
      await crm('/telegram-bridge/provision/' + segment(zaloAccountId), { method: 'POST', body: { operationId } })), false);
  admin('disable_telegram_bridge', 'Disable Telegram Bridge while preserving the paired group for reactivation.', { zaloAccountId: id, confirm },
    ({ zaloAccountId }) => crm('/telegram-bridge/disable/' + segment(zaloAccountId), { method: 'POST' }), false, true);
}

type AdminTool = <S extends z.ZodRawShape>(
  name: string, description: string, schema: S, execute: (input: z.output<z.ZodObject<S>>) => Promise<unknown>,
  readOnly?: boolean, destructive?: boolean,
) => void;

function registerNotificationTools(admin: AdminTool, crm: CrmClient) {
  const prefix = '/system-notifications';
  const sendResult = z.object({ ok: z.boolean(), notification: z.object({ id, status: z.string(), channel: z.string(), createdAt: z.string().optional() }) });
  admin('get_system_notification_settings', 'Read the configured system-notification sender nick and eligible nicks.', {},
    () => crm(prefix + '/settings'));
  admin('set_system_notification_sender', 'Select a Zalo nick for system notifications. Use null to clear the selection.', { zaloAccountId: id.nullable() },
    (body) => crm(prefix + '/settings/sender', { method: 'PATCH', body }), false, true);
  admin('list_system_notification_recipients', 'List active employees and the status of each notification recipient.', pagination,
    (query) => crm(prefix + '/recipients', { query }));
  admin('get_system_notification_recipient_health', 'Read recipient readiness and verification status for the configured sender.', pagination,
    (query) => crm(prefix + '/recipients/health', { query }));
  admin('check_system_notification_recipient', 'Check a recipient through the configured Zalo sender and store verification status.', {
    userId: id, operationId,
  }, ({ userId, ...body }) => crm(prefix + '/recipients/' + segment(userId) + '/check-live', { method: 'POST', body }), false);
  admin('recheck_system_notification_recipients', 'Check all active recipients with a registered phone through the current sender.', {
    operationId,
  }, (body) => crm(prefix + '/recipients/recheck-all', { method: 'POST', body }), false);
  admin('get_system_notification_template', 'Read the organization welcome template, image and fallback contact settings.', {},
    () => crm(prefix + '/org-config'));
  admin('update_system_notification_template', 'Update the welcome template, approved image URL or fallback phone.', {
    welcomeMessageTemplate: z.string().max(4000).nullable().optional(), welcomeImageUrl: z.string().max(2048).nullable().optional(),
    adminFallbackPhone: z.string().max(30).nullable().optional(),
  }, (body) => crm(prefix + '/org-config', { method: 'PATCH', body }), false);
  admin('compile_system_notification_template', 'Compile formatted text for the system notification editor.', { template: z.string().max(4000) },
    (body) => crm(prefix + '/compile-template', { method: 'POST', body }));
  admin('preview_system_notification_template', 'Preview the welcome notification using sample employee data.', {
    templateOverride: z.string().max(4000).optional(), variant: z.enum(['friend', 'stranger']).optional(),
  }, (body) => crm(prefix + '/preview-welcome', { method: 'POST', body }));
  admin('upload_system_notification_welcome_image', 'Upload an image for the organization welcome template.', image,
    ({ imageBase64, mimeType }) => crm(prefix + '/welcome-image', { method: 'POST', body: imageForm('image', imageBase64, mimeType) }), false);
  admin('list_system_notification_logs', 'Read filtered system notification statuses and delivery times.', {
    type: label.optional(), status: label.optional(), channel: label.optional(), targetUserId: id.optional(), ...when, ...pagination,
  }, (query) => crm(prefix + '/logs', { query }));
  admin('send_test_system_notification', 'Send an actual test notification to an active employee through the configured system sender.', {
    targetUserId: id, title: label.optional(), content: z.string().max(2000).optional(), priority: z.enum(['low', 'normal', 'high']).optional(), operationId, confirm,
  }, async ({ confirm: _confirm, ...body }) => project(sendResult, await crm(prefix + '/test', { method: 'POST', body })), false, true);
  admin('retry_system_notification', 'Send an eligible failed system notification again. The original remains in history.', {
    notificationId: id, operationId, confirm,
  }, async ({ notificationId, confirm: _confirm, ...body }) => project(sendResult,
    await crm(prefix + '/logs/' + segment(notificationId) + '/retry', { method: 'POST', body })), false, true);
}

function registerIntegrationTools(admin: AdminTool, crm: CrmClient) {
  const prefix = '/integrations';
  admin('list_crm_integrations', 'List Community integrations and recent sync statuses.', {}, async () => ({
    integrations: project(z.array(integration), await crm(prefix)), settingsPath: integrationPath,
  }));
  admin('create_crm_integration', 'Create a Community integration. Complete credential configuration in the authenticated CRM settings page.', {
    type: z.enum(['google_sheets', 'telegram', 'zapier']), ...integrationFields, operationId,
  }, async (body) => ({ ...project(integration, await crm(prefix, { method: 'POST', body })), settingsPath: integrationPath }), false);
  admin('update_crm_integration', 'Change an integration name, enabled state, or noncredential connector settings.', {
    integrationId: id, ...integrationFields,
  }, async ({ integrationId, ...body }) => ({
    ...project(integration, await crm(prefix + '/' + segment(integrationId), { method: 'PUT', body })), settingsPath: integrationPath,
  }), false, true);
  admin('delete_crm_integration', 'Delete a Community integration and its sync history.', { integrationId: id },
    ({ integrationId }) => crm(prefix + '/' + segment(integrationId), { method: 'DELETE' }), false, true);
  admin('sync_crm_integration', 'Run an enabled integration and read the result. The connector can send organization data to its configured destination.', {
    integrationId: id, operationId, confirm,
  }, async ({ integrationId, confirm: _confirm, ...body }) => project(integrationLog,
    await crm(prefix + '/' + segment(integrationId) + '/sync', { method: 'POST', body })), false, true);
  admin('list_crm_integration_logs', 'Read the integration sync history with pagination.', {
    integrationId: id, limit: z.number().int().min(1).max(100).optional(), offset: pagination.offset,
  }, async ({ integrationId, ...query }) => ({
    logs: project(z.array(integrationLog), await crm(prefix + '/' + segment(integrationId) + '/logs', { query })),
  }));
  admin('get_crm_webhook_status', 'Read whether an organization webhook and signing secret are configured.', {}, async () => ({
    ...project(z.object({ configured: z.boolean(), secretConfigured: z.boolean(), updatedAt: z.string().nullable() }), await crm('/settings/webhook')),
    settingsPath,
  }));
  admin('update_crm_webhook', 'Set or clear the HTTPS webhook URL. Manage the signing secret in authenticated CRM settings.', {
    url: z.union([z.url().max(2048), z.literal('')]),
  }, (body) => crm('/settings/webhook', { method: 'PUT', body }), false, true);
  admin('test_crm_webhook', 'Send a real test event to the configured webhook and read its actual outcome.', { operationId, confirm },
    async ({ confirm: _confirm, ...body }) => project(z.object({ status: z.enum(['blocked', 'unconfigured', 'failed', 'accepted', 'delivered']) }),
      await crm('/settings/webhook/test', { method: 'POST', body })), false, true);
  admin('get_crm_developer_api_status', 'Read whether a developer API key exists and when it last changed.', {}, async () => ({
    ...project(keyState, await crm('/settings/api-key')), settingsPath,
  }));
  admin('prepare_crm_api_key_rotation', 'Get the authenticated CRM settings page to rotate and view the new key.', {}, async () => ({
    ...project(keyState, await crm('/settings/api-key/rotation-handoff')), status: 'requires_web', settingsPath,
  }));
}
