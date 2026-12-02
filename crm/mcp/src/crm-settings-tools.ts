import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, type CrmClient } from './client.ts';
import { bindCrmTools, confirmation, ids, nameList, order, text, title } from './crm-tool-support.ts';

const admin = 'crm:admin';
const write = 'crm:write';
const confirm = { confirm: confirmation };
const color = z.string().regex(/^#[a-f0-9]{6}$/i);
const emoji = text(16);
const statusFields = {
  name: title, order: order.optional(), color: color.nullable().optional(),
  isTerminal: z.boolean().optional(), isDefault: z.boolean().optional(),
};
const tagFields = {
  name: text(60), color: color.optional(), emoji: emoji.optional(),
  description: text(500).optional(), category: title.optional(),
};
const percent = z.number().min(0).max(100).optional();
const nativeLabel = z.number().int().min(0).max(2_147_483_647);
const nativeColor = z.enum(['#D91B1B', '#0068FF', '#FF6905', '#4BC377', '#FAC000', '#F31BC8', '#6F3FCF', '#FF6B6B']);

export function registerCrmSettingsTools(server: McpServer, crm: CrmClient) {
  const { read, action } = bindCrmTools(server, crm);
  action('create_crm_status', 'Create an organization pipeline status.', '/settings/statuses', 'POST',
    statusFields, admin, false, body => body);
  action('edit_crm_status', 'Edit an organization pipeline status.', '/settings/statuses/:statusId', 'PUT',
    { statusId: id, ...statusFields, name: title.optional() }, admin, false, ({ statusId, ...body }) => body);
  action('reorder_crm_statuses', 'Update the order of up to 50 existing pipeline statuses.', '/settings/statuses/reorder', 'POST',
    { items: z.array(z.strictObject({ id, order })).min(1).max(50).refine(items => new Set(items.map(item => item.id)).size === items.length) },
    admin, false, body => body);
  action('delete_crm_status', 'Delete an unused pipeline status after explicit confirmation.', '/settings/statuses/:statusId',
    'DELETE', { statusId: id, ...confirm }, admin, true);

  read('list_crm_taxonomy_tags', 'Read the organization CRM tag catalog.', '/crm-tags', {});
  read('list_crm_tag_groups', 'Read CRM tag groups.', '/crm-tag-groups', {});
  action('create_crm_taxonomy_tag', 'Create a manual tag in the organization CRM catalog.', '/crm-tags', 'POST',
    { ...tagFields, groupId: id.optional() }, admin, false, body => body);
  action('edit_crm_taxonomy_tag', 'Edit an organization CRM catalog tag.', '/crm-tags/:tagId', 'PATCH', {
    tagId: id, ...tagFields, name: tagFields.name.optional(), emoji: emoji.nullable().optional(),
    description: tagFields.description.nullable().optional(), category: title.nullable().optional(),
    order: order.optional(), isActive: z.boolean().optional(),
  }, admin, false, ({ tagId, ...body }) => body);
  action('delete_crm_taxonomy_tag', 'Delete an organization CRM catalog tag after explicit confirmation.', '/crm-tags/:tagId', 'DELETE',
    { tagId: id, ...confirm }, admin, true);
  action('reorder_crm_taxonomy_tags', 'Reorder catalog tags by ID.', '/crm-tags/reorder', 'POST',
    { ids: ids() }, admin, false, body => body);
  action('create_crm_tag_group', 'Create a group for CRM catalog tags.', '/crm-tag-groups', 'POST',
    { name: title, order: order.optional() }, admin, false, body => body);
  action('edit_crm_tag_group', 'Rename or reorder a CRM catalog tag group.', '/crm-tag-groups/:groupId', 'PATCH',
    { groupId: id, name: title.optional(), order: order.optional() }, admin, false, ({ groupId, ...body }) => body);
  action('delete_crm_tag_group', 'Delete a CRM catalog tag group after explicit confirmation.', '/crm-tag-groups/:groupId', 'DELETE',
    { groupId: id, ...confirm }, admin, true);
  read('list_crm_tag_nicks', 'List visible Zalo nicks for tag filtering.', '/tags/zalo-accounts', {});
  action('edit_crm_tag_definition', 'Edit Tag v2 grouping and priority. Use edit_crm_zalo_label for native metadata.', '/tags/:tagId', 'PATCH',
    { tagId: id, groupId: id.nullable().optional(), priority: order.optional() }, admin, false, ({ tagId, ...body }) => body);
  action('archive_crm_tag_definition', 'Archive a Tag v2 definition after explicit confirmation.', '/tags/:tagId', 'DELETE',
    { tagId: id, ...confirm }, admin, true);
  action('merge_crm_tag_definitions', 'Merge Tag v2 usages into another definition and archive the source. Requires explicit confirmation.',
    '/tags/merge', 'POST', { sourceTagId: id, targetTagId: id, ...confirm }, admin, true, ({ confirm, ...body }) => {
      if (body.sourceTagId === body.targetTagId) throw new Error('Choose two distinct tags.');
      return body;
    });

  const nick = { accountId: id };
  const labels = '/zalo-accounts/:accountId/labels';
  read('list_crm_zalo_labels', 'Read native Zalo labels for a nick, including optional assignment state for one thread.', labels,
    { ...nick, threadId: id.optional() }, 'crm:read', ({ threadId }) => ({ threadId }));
  read('get_crm_zalo_label_overview', 'Read native label and sync counts across your visible nicks.', '/zalo-accounts/labels-overview', {});
  action('sync_crm_zalo_labels', 'Synchronize native labels for an authorized Zalo nick.', labels + '/sync', 'POST', nick);
  action('touch_crm_zalo_labels', 'Refresh cached native labels if stale for the authorized nick.', labels + '/touch', 'POST', nick);
  action('edit_crm_zalo_label', 'Update a native Zalo label through the selected nick.', labels + '/:labelId', 'PATCH',
    { ...nick, labelId: nativeLabel, text: text(60).optional(), color: nativeColor.optional(), emoji: emoji.optional(), ...confirm },
    write, false, ({ accountId, labelId, confirm, ...body }) => body);
  action('set_crm_zalo_thread_label', 'Replace the native Zalo label on a thread in the selected nick. Use null to remove it.',
    labels + '/assign-thread', 'POST', { ...nick, threadId: id, labelId: nativeLabel.nullable(), ...confirm }, write, true,
    ({ threadId, labelId }) => ({ threadId, labelId }));
  action('set_crm_zalo_friend_label', 'Replace the native Zalo label for a CRM Friend. Use null to remove it.',
    '/friends/:friendId/zalo-label', 'POST', { friendId: id, labelId: nativeLabel.nullable(), ...confirm }, write, true,
    ({ labelId }) => ({ labelId }));

  read('get_crm_appointment_reminder_settings', 'Read organization Zalo appointment reminder settings.', '/appointments/settings', {}, admin);
  action('edit_crm_appointment_reminder_settings', 'Update Zalo reminder timing and whether future reminders can be sent.',
    '/appointments/settings', 'PUT', {
      enabled: z.boolean().optional(), actionDelayMinutes: z.number().int().min(0).max(1440).optional(),
      reminderOffsetsHours: z.tuple([z.number().gt(0).max(168), z.number().gt(0).max(168), z.number().gt(0).max(168)]).optional(),
      digestStopDays: z.number().int().min(0).max(365).optional(), ...confirm,
    }, admin, false, ({ confirm, ...body }) => body);

  read('get_crm_scoring_settings', 'Read scoring config, rules, stage transitions, stuck thresholds or next-best-action templates.',
    '/scoring/:section', { section: z.enum(['config', 'rules', 'stage-transitions', 'stuck-thresholds', 'nba-templates']) }, admin);
  action('edit_crm_scoring_config', 'Set lead scoring weights, decay and automatic promotion switches.', '/scoring/config', 'PUT', {
    weightEngagement: percent, weightIntent: percent, weightFit: percent, weightVelocity: percent,
    decayDay3to7: percent, decayDay7to14: percent, decayDay14to30: percent, decayDay30to60: percent,
    autoPromote: z.boolean().optional(), stuckDetectionEnabled: z.boolean().optional(),
    explainabilityEnabled: z.boolean().optional(), ...confirm,
  }, admin, false, ({ confirm, ...body }) => body);
  action('edit_crm_scoring_rule', 'Edit an organization scoring rule.', '/scoring/rules/:ruleId', 'PUT', {
    ruleId: id, delta: z.number().int().min(-100).max(100).optional(),
    capPerDay: order.nullable().optional(), capTotal: order.nullable().optional(),
    keywords: nameList(30).optional(), label: title.optional(), applicableStages: nameList(25).optional(), enabled: z.boolean().optional(),
  }, admin, false, ({ ruleId, ...body }) => body);
  action('seed_crm_scoring_defaults', 'Seed the organization’s default scoring rules and thresholds.', '/scoring/seed-defaults',
    'POST', confirm, admin, true);
  action('recompute_crm_lead_scores', 'Recompute lead scores across the organization. Requires explicit confirmation.', '/scoring/recompute-all',
    'POST', confirm, admin, true);
  read('get_crm_friend_score_breakdown', 'Read score details for a Friend in an authorized nick.', '/friends/:friendId/score-breakdown', { friendId: id });
  action('promote_crm_friend_stage', 'Move an authorized Friend to a pipeline stage.', '/friends/:friendId/promote',
    'POST', { friendId: id, statusId: id, reason: text(500).optional() }, write, false, ({ friendId, ...body }) => body);
  action('reevaluate_crm_friend_stage', 'Evaluate the configured auto-promotion rule for an authorized Friend.',
    '/friends/:friendId/evaluate-promote', 'POST', { friendId: id, ...confirm }, admin);
  read('list_crm_stuck_leads', 'Read stuck leads grouped by stage within your contact and nick scope.', '/leads/stuck', {});
  action('scan_crm_stuck_leads', 'Trigger the organization’s stuck-lead scan.', '/leads/stuck/scan', 'POST', confirm, admin);
  action('send_crm_stuck_lead_follow_up', 'Send a template or explicit follow-up to a stuck lead through its nick. Requires explicit confirmation.',
    '/leads/stuck/send-template', 'POST', {
      friendId: id, templateKey: id.optional(), overrideContent: text(2000).optional(), ...confirm,
    }, write, true, ({ confirm, ...body }) => body);
}
