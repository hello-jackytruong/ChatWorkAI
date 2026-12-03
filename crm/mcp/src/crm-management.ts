import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, optionalIdempotencyKey, type CrmClient } from './client.ts';
import { registerCrmSettingsTools } from './crm-settings-tools.ts';
import { registerCrmMediaTools } from './crm-media-tools.ts';
import { registerCustomerProfileTools } from './customer-profiles.ts';

import { bindCrmTools, checkPeriod, confirmation, crmArtifact, dates, ids, limit, nameList, order, paging, text, title, xlsxMime } from './crm-tool-support.ts';

const tab = z.enum(['main', 'other']);
const threadType = z.enum(['user', 'group']);
const appointmentStatus = z.enum(['scheduled', 'overdue', 'completed', 'cancelled', 'no_show']);
const appointmentFields = {
  assignedUserId: id.optional(),
  appointmentDate: z.union([z.iso.date(), z.iso.datetime({ offset: true })]),
  appointmentTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable().optional(),
  title: text(200).nullable().optional(), type: text(80).optional(), status: appointmentStatus.optional(),
  notes: z.string().max(5000).nullable().optional(), durationMin: z.number().int().positive().max(1440).optional(),
  location: z.string().max(300).nullable().optional(),
};
const trueOnly = z.literal(true).optional();
const relationshipKindAny = z.array(z.enum([
  'friend', 'pending_friend', 'chatting_stranger', 'ghost', 'stranger', 'blocked',
])).min(1).max(8).optional();
const contactFilters = {
  search: title.optional(), statusId: id.optional(), assignedUserId: id.optional(), threadType: threadType.optional(),
  hasZalo: z.enum(['true', 'false', 'unknown']).optional(), scoreMin: z.number().int().min(0).max(100).optional(),
  scoreMax: z.number().int().min(0).max(100).optional(), relationshipKindAny, ...dates,
};
const nickScope = { accountId: id.optional(), folderId: id.optional() };
const inboxFilters = {
  ...contactFilters, ...nickScope, accountIds: ids().optional(), tab: tab.optional(),
  unread: trueOnly, unreplied: trueOnly, tags: nameList().optional(),
  sortMode: z.enum(['unread-first', 'recent']).optional(), autoTagsAny: nameList().optional(),
  stuck: trueOnly, ready: trueOnly, zaloLabels: nameList().optional(), engagementPattern: nameList().optional(),
  stages: ids().optional(), stuckDuration: z.enum(['>3d', '>7d', '>14d', '>30d']).optional(),
  lastMessageWithin: z.enum(['24h', '7d', '30d', '>30d']).optional(),
  customerWaitingReply: trueOnly, saleWaitingReply: trueOnly, birthdayWithin7d: trueOnly,
  appointmentWithin24h: trueOnly, appointmentOverdue: trueOnly,
  messageReplyState: z.enum(['unanswered', 'bot_no_sale', 'sale_replied']).optional(),
};
const contact = { contactId: id };
const conversation = { conversationId: id };
const friend = { friendId: id };
const confirm = { confirm: confirmation };
const contacts = '/contacts/:contactId';
const conversations = '/conversations/:conversationId';
const friends = '/friends/:friendId';
const lookup = {
  zaloGlobalId: id.optional(), zaloUsername: title.optional(), zaloUid: id.optional(), phone: text(32).optional(),
};
const profile = {
  fullName: title, crmName: title.optional(), phone: text(32).optional(), email: z.email().max(254).optional(),
  source: title.optional(), assignedUserId: id.optional(), notes: text(5000).optional(), tags: nameList(30).optional(),
  gender: text(32).optional(), addressLine: text(350).optional(), occupation: title.optional(),
  birthYear: z.number().int().gt(1900).lt(2100).optional(),
  phonesExtra: z.array(z.strictObject({ phone: text(32), label: text(64).optional() })).max(10).optional(),
};
const profilePatch = z.strictObject({
  ...profile, fullName: profile.fullName.optional(), assignedUserId: id.nullable().optional(), statusId: id.nullable().optional(),
  birthDate: z.iso.date().nullable().optional(), leadScore: z.number().int().min(0).max(100).optional(),
});
const timelineFilters = {
  cursor: z.iso.datetime({ offset: true }).optional(),
  cursorId: z.string().regex(/^(note|activity):[\w:-]{1,160}$/).optional(),
  limit, categories: nameList(15).optional(),
};
const activityFilters = {
  ...timelineFilters, cursorId: id.optional(), actors: nameList(10).optional(),
  from: z.iso.date().optional(), to: z.iso.date().optional(), search: title.optional(),
};
function filteredQuery<T extends { dateFrom?: string; dateTo?: string; scoreMin?: number; scoreMax?: number }>(args: T) {
  checkPeriod(args.dateFrom, args.dateTo);
  if (args.scoreMin !== undefined && args.scoreMax !== undefined && args.scoreMin > args.scoreMax) {
    throw new Error('The minimum score exceeds the maximum.');
  }
  return args;
}

export function registerCrmManagementTools(server: McpServer, crm: CrmClient) {
  const { read, action } = bindCrmTools(server, crm);
  read('filter_crm_contacts', 'List contacts with Community filters for relationship, pipeline, assignment, score and date.', '/contacts', {
    ...contactFilters, ...paging, source: title.optional(), status: title.optional(), multiNick: trueOnly,
    sort: z.enum(['score', 'recent']).optional(), sequenceAttachMin: order.optional(), friendInviteMin: order.optional(),
  }, 'crm:read', filteredQuery);
  read('get_crm_contact_overview', 'Read contact counts, available sources or the pipeline in your contact scope.', '/contacts/:view',
    { view: z.enum(['stats', 'sources', 'pipeline']) });
  read('get_crm_contact_cockpit', 'Read the contact cockpit and engagement summary.', contacts + '/cockpit', contact);
  read('get_crm_contact_engagement', 'Read daily engagement signals, interaction counts and lead, engagement and priority scores.',
    contacts + '/engagement-timeline', { ...contact, days: z.number().int().min(7).max(84).default(28) },
    'crm:read', ({ days }) => ({ days }));
  read('get_crm_contact_teammates', 'Read the teammates caring for a contact.', contacts + '/teammates', contact);
  read('list_crm_contact_friendships', 'Read authorized per-nick Friend relationships for a contact.', contacts + '/friendships', contact);
  read('list_crm_contact_conversations', 'Read visible conversations for a contact and optional nick without creating a conversation.', contacts + '/conversations', {
    ...contact, zaloAccountId: id.optional(), ...paging,
  }, 'crm:read', ({ contactId, ...query }) => query);
  read('get_crm_contact_by_zalo_uid', 'Find a visible profile by Zalo UID. Workspace tokens require the accountId for the nick where the UID was observed.',
    '/contacts/by-zalo-uid/:zaloUid', { zaloUid: id, accountId: id.optional() },
    'crm:read', ({ accountId }) => ({ accountId }));
  action('resolve_crm_contact', 'Find a scoped contact by global ID, username, Zalo UID, or phone.', '/contacts/resolve-by-keys',
    'POST', lookup, 'crm:read', false, body => {
      if (!Object.values(body).some(Boolean)) throw new Error('Provide at least one contact identifier.');
      return body;
    });
  action('create_crm_contact', 'Create a CRM contact.', '/contacts', 'POST', { profile: z.strictObject(profile) },
    'crm:write', false, ({ profile }) => profile);
  action('quick_create_crm_contact', 'Add a contact using the quick-entry workflow, with duplicate phone handling.', '/contacts/quick-create', 'POST',
    { fullName: title, phone: text(32), leadSource: title.optional() }, 'crm:write', false, body => body);
  action('edit_crm_contact_profile', 'Edit the authorized contact’s profile. Workspace tokens support name, contact details, source, notes and demographics. Change stage or assignee in CRM.', contacts, 'PUT', {
    ...contact, updates: profilePatch.refine(value => Object.keys(value).length > 0),
  }, 'crm:write', false, ({ updates }) => updates);
  action('replace_crm_contact_profile_tags', 'Replace the legacy tag names shown on the CRM contact profile.', contacts + '/tags', 'PUT',
    { ...contact, tags: nameList(30), ...confirm }, 'crm:write', true, ({ tags }) => ({ tags }));
  action('delete_crm_contact', 'Permanently delete a CRM contact. Requires explicit confirmation.', contacts, 'DELETE',
    { ...contact, ...confirm }, 'crm:write', true);
  action('open_crm_virtual_contact_conversation', 'Open the contact’s internal virtual conversation without sending a Zalo message.', contacts + '/virtual-conversation',
    'POST', contact);
  read('list_crm_duplicate_contacts', 'Read paginated duplicate groups in your contact scope.', '/contacts/duplicates',
    { ...paging, resolved: z.boolean().default(false) }, 'crm:read', query => query);
  action('merge_crm_duplicate_contacts', 'Merge a duplicate group into a selected primary contact. Requires explicit confirmation.',
    '/contacts/duplicates/:groupId/merge', 'POST', { groupId: id, primaryContactId: id, ...confirm }, 'crm:write', true,
    ({ primaryContactId }) => ({ primaryContactId }));
  action('dismiss_crm_duplicate_contacts', 'Mark a duplicate group as reviewed without merging.', '/contacts/duplicates/:groupId/dismiss',
    'POST', { groupId: id, ...confirm }, 'crm:write', true);
  for (const operation of ['merge-into', 'link-parent'] as const) {
    action(operation === 'merge-into' ? 'merge_crm_contact_into_parent' : 'link_crm_contact_to_parent',
      operation === 'merge-into' ? 'Merge records into a parent contact. Requires explicit confirmation.' : 'Link a contact to an existing parent profile.',
      contacts + '/' + operation, 'POST', { ...contact, parentContactId: id, ...confirm }, 'crm:write', true,
      ({ parentContactId }) => ({ parentContactId }));
  }
  action('unlink_crm_contact_from_parent', 'Unlink a contact from its parent record.', contacts + '/unlink-parent', 'POST',
    { ...contact, ...confirm }, 'crm:write', true);
  read('list_crm_parent_contact_candidates', 'Read accessible proposed parent/contact matches.', '/contacts/parent-candidates', {});
  action('accept_crm_parent_contact_candidate', 'Accept a suggested parent/contact link.', '/contacts/parent-candidates/:candidateId/accept',
    'POST', { candidateId: id, parentContactId: id, ...confirm }, 'crm:write', true, ({ parentContactId }) => ({ parentContactId }));
  action('dismiss_crm_parent_contact_candidate', 'Dismiss a suggested parent/contact link.', '/contacts/parent-candidates/:candidateId/dismiss',
    'POST', { candidateId: id, ...confirm }, 'crm:write', true);
  action('promote_crm_friend_to_contact', 'Create or promote a contact profile from an authorized Friend identity.', friends + '/promote-to-parent',
    'POST', { ...friend, fullName: title.optional() }, 'crm:write', false, ({ fullName }) => ({ fullName }));
  action('edit_crm_friend_profile', 'Edit per-nick Friend status, score, tags or alias. Changing the alias can write to Zalo.',
    friends, 'PATCH', {
      ...friend, updates: z.strictObject({
        statusId: id.nullable().optional(), leadScore: z.number().int().min(0).max(100).optional(),
        crmTagsPerNick: nameList(20).optional(), aliasInNick: title.nullable().optional(),
      }).refine(value => Object.keys(value).length > 0), ...confirm,
    }, 'crm:write', false, ({ updates }) => updates);
  read('search_crm_globally', 'Search scoped CRM contacts, messages and appointments by keyword.', '/search',
    { q: z.string().trim().min(2).max(160) }, 'crm:read', query => query);

  const customer = '/customers/:contactId';
  read('get_crm_contact_timeline', 'Read the contact journey. Pass both nextCursor and nextCursorId to continue after the last item.', customer + '/timeline', {
    ...contact, ...timelineFilters,
  }, 'crm:read', ({ contactId, ...query }) => query);
  read('get_crm_contact_activity_log', 'Read detailed contact activity. Pass both nextCursor and nextCursorId to continue after the last item.', customer + '/activity-log', {
    ...contact, ...activityFilters,
  }, 'crm:read', ({ contactId, from, to, ...query }) => { checkPeriod(from, to); return { ...query, from, to }; });
  read('export_crm_contact_activity', 'Export authorized contact activity as XLSX. Returns base64 for files up to 512 KiB and a web download path for larger exports.',
    '/timeline/export', { ...contact, from: z.iso.date(), to: z.iso.date(), categories: nameList(15).optional() },
    'crm:read', ({ contactId, from, to, categories }) => {
      checkPeriod(from, to);
      return { customerId: contactId, format: 'base64', from, to, categories };
    }, crmArtifact('/contacts', [xlsxMime], true));
  const note = { noteId: id };
  const notePath = '/notes/:noteId';
  action('edit_crm_contact_note', 'Edit one of your notes.', notePath, 'PATCH', { ...note, body: text(5000) },
    'crm:write', false, ({ body }) => ({ body }));
  action('delete_crm_contact_note', 'Permanently delete an authorized note. Requires explicit confirmation.', notePath, 'DELETE',
    { ...note, ...confirm }, 'crm:write', true);
  action('toggle_crm_contact_note_reaction', 'Toggle an emoji reaction on a visible CRM note. Check the outcome before retrying.',
    notePath + '/reactions', 'POST', { ...note, emoji: text(16) }, 'crm:write', false, ({ emoji }) => ({ emoji }));
  action('draft_crm_appointment_from_note', 'Use the organization’s configured parser to draft an appointment from a note.',
    notePath + '/ai-parse', 'POST', { ...note, ...confirm }, 'crm:write');
  action('link_crm_note_appointment', 'Link a note to an appointment for the same contact.', notePath + '/link-appointment',
    'POST', { ...note, appointmentId: id }, 'crm:write', false, ({ appointmentId }) => ({ appointmentId }));
  read('filter_crm_appointments', 'List appointments with optional contact, date, status and source filters. Workspace tokens list manual CRM appointments.', '/appointments', {
    contactId: id.optional(), ...paging, ...dates, status: appointmentStatus.optional(), source: z.enum(['zalo', 'manual']).optional(),
  }, 'crm:read', filteredQuery);
  action('schedule_crm_appointment_with_assignee', 'Create a CRM appointment with optional assignee and status.',
    '/appointments', 'POST', { ...appointmentFields, ...contact, ...confirm }, 'crm:write', false,
    ({ confirm, ...body }) => body);
  action('edit_crm_appointment_with_assignee', 'Update CRM appointment details, contact or assignee.',
    '/appointments/:appointmentId', 'PUT', {
      ...appointmentFields, appointmentDate: appointmentFields.appointmentDate.optional(),
      appointmentId: id, contactId: id.optional(), ...confirm,
    }, 'crm:write', false, ({ appointmentId, confirm, ...body }) => {
      if (!Object.values(body).some(value => value !== undefined)) throw new Error('Provide an appointment field to change.');
      return body;
    });
  read('get_crm_appointment_queue', 'Read today’s or upcoming scheduled appointments.', '/appointments/:window',
    { window: z.enum(['today', 'upcoming']), ...paging }, 'crm:read', ({ window, ...query }) => query);
  read('get_crm_appointment', 'Read the details of an authorized appointment.', '/appointments/:appointmentId', { appointmentId: id });
  read('list_crm_contact_appointments', 'Read appointments for a specific contact.', contacts + '/appointments', contact);
  action('delete_crm_appointment', 'Delete an authorized appointment. Requires explicit confirmation.', '/appointments/:appointmentId',
    'DELETE', { appointmentId: id, ...confirm }, 'crm:write', true);

  read('filter_crm_inbox', 'List Inbox conversations by nick, folder, tab, assignment, status, date, relationship and tags. Use CRM for advanced activity and reply-state filters with a workspace token.',
    '/conversations', { ...inboxFilters, ...paging }, 'crm:read', filteredQuery);
  read('get_crm_inbox_counts', 'Read Inbox totals or event counts within the selected scope.', '/conversations/:view', {
    view: z.enum(['counts', 'event-counts']), ...nickScope, tab: tab.optional(), threadType: threadType.optional(),
  }, 'crm:read', ({ view, ...query }) => query);
  read('list_crm_inbox_sidebar_tags', 'List CRM and native Zalo tags visible in the selected Inbox scope.', '/conversations/sidebar-tags',
    { ...nickScope, accountIds: ids().optional() }, 'crm:read', query => query);
  read('read_crm_message_page', 'Read CRM conversation messages with an optional message cursor.', conversations + '/messages',
    { ...conversation, beforeMessageId: id.optional(), ...paging }, 'crm:read', ({ conversationId, ...query }) => query);
  action('send_crm_conversation_typing', 'Send a temporary Zalo typing indicator in an authorized conversation.',
    conversations + '/typing', 'POST', { ...conversation, ...confirm });
  action('touch_crm_conversation_profile', 'Refresh an authorized conversation’s profile from its Zalo nick.',
    conversations + '/touch-profile', 'POST', conversation);
  action('move_crm_inbox_conversation', 'Move a conversation to the main or priority Inbox tab.', conversations + '/tab', 'PATCH',
    { ...conversation, tab }, 'crm:write', false, ({ tab }) => ({ tab }));
  action('hide_crm_inbox_conversation', 'Hide a conversation in CRM. Its messages are retained.', conversations, 'DELETE',
    { ...conversation, ...confirm }, 'crm:write', true);
  action('restore_crm_inbox_conversation', 'Restore a previously hidden CRM conversation.', conversations + '/restore', 'POST', conversation);
  action('delete_crm_zalo_message', 'Invoke Zalo message deletion with the chosen visibility. Use recall_message for Zalo recall instead.',
    conversations + '/messages/:messageId', 'DELETE',
    { ...conversation, messageId: id, onlyMe: z.boolean(), ...confirm }, 'crm:write', true, ({ onlyMe }) => ({ onlyMe }));
  action('send_crm_conversation_block', 'Send a configured message block to a Zalo conversation. Requires explicit confirmation.',
    conversations + '/send-block', 'POST', { ...conversation, blockId: id, ...confirm }, 'crm:write', true, ({ blockId }) => ({ blockId }));
  action('send_crm_handoff_notice', 'Send a Zalo notice to a CRM teammate whose nick is already a friend of the sending nick. Set confirm to true.',
    '/chat/send-handoff', 'POST', {
      senderZaloAccountId: id, targetUserId: id, content: text(2000), ...confirm,
      idempotencyKey: optionalIdempotencyKey,
    }, 'crm:write', true, ({ confirm, idempotencyKey, ...body }) => body);

  read('list_crm_inbox_account_folders', 'List your personal Inbox account folders.', '/account-folders',
    { tab: tab.optional(), threadType: threadType.optional() }, 'crm:read', query => query);
  const folder = { folderId: id };
  const folderPath = '/account-folders/:folderId';
  const folderFields = { name: title, color: text(32).optional() };
  action('create_crm_inbox_account_folder', 'Create an Inbox folder for selected authorized nicks.', '/account-folders', 'POST',
    { ...folderFields, accountIds: ids(50, 0).optional() }, 'crm:write', false, body => body);
  action('edit_crm_inbox_account_folder', 'Rename or recolor a personal Inbox account folder.', folderPath, 'PUT',
    { ...folder, ...folderFields, name: title.optional(), sortOrder: order.optional() }, 'crm:write', false, ({ folderId, ...body }) => body);
  action('set_crm_inbox_folder_members', 'Replace the nicks in your Inbox account folder.', folderPath + '/members', 'PUT',
    { ...folder, accountIds: ids(50, 0) }, 'crm:write', false, ({ accountIds }) => ({ accountIds }));
  action('reorder_crm_inbox_account_folders', 'Reorder your Inbox account folders.', '/account-folders/reorder', 'POST',
    { folderIds: ids() }, 'crm:write', false, body => body);
  action('sync_crm_inbox_account_folders', 'Populate personal account folders by nick owner.', '/account-folders/sync-by-owner', 'POST', {});
  action('delete_crm_inbox_account_folder', 'Delete a personal Inbox account folder. Its conversations remain in CRM.', folderPath, 'DELETE',
    { ...folder, ...confirm }, 'crm:write', true);
  const presetPath = '/filter-presets/:presetId';
  const preset = { presetId: id };
  const presetFields = { name: title, emoji: text(16).optional(), filterJson: z.strictObject({
    folderId: id.nullable().optional(), saleAssigneeId: id.nullable().optional(),
    activeTab: z.enum(['personal', 'group', 'main', 'other']).optional(),
    quickPills: z.array(z.enum(['unread', 'unanswered', 'stuck', 'ready'])).max(4).optional(),
    tagsZalo: nameList().optional(), tagsCrm: nameList().optional(),
    sortMode: z.enum(['recent', 'unread-first']).optional(),
    timeAxis: z.enum(['last-interaction', 'oldest', 'crm-added', 'last-inbound']).optional(),
    timeRangePreset: z.enum(['today', '7d', '30d', 'custom']).optional(),
  }) };
  read('list_crm_inbox_filter_presets', 'List Inbox filters stored under your user profile.', '/filter-presets', {});
  action('create_crm_inbox_filter_preset', 'Save a personal Inbox filter.', '/filter-presets', 'POST', presetFields, 'crm:write', false, body => body);
  action('edit_crm_inbox_filter_preset', 'Update a personal Inbox filter.', presetPath,
    'PUT', { ...preset, ...presetFields, name: title.optional(), filterJson: presetFields.filterJson.optional(), sortOrder: order.optional() },
    'crm:write', false, ({ presetId, ...body }) => body);
  action('use_crm_inbox_filter_preset', 'Record use of a personal Inbox filter.', presetPath + '/use', 'POST', preset);
  action('delete_crm_inbox_filter_preset', 'Delete a saved Inbox filter. Requires explicit confirmation.', presetPath, 'DELETE',
    { ...preset, ...confirm }, 'crm:write', true);

  registerCrmSettingsTools(server, crm);
  registerCrmMediaTools(server, crm);
  registerCustomerProfileTools(server, crm);
}
