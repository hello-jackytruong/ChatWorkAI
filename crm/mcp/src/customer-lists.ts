import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, page, segment, tool, type CrmClient } from './client.ts';

const base = '/customer-lists';
const list = { listId: id };
const entry = { ...list, entryId: id };
const confirm = z.literal(true).describe('Confirm the effect on the selected records.');
const rawTextInput = z.string().trim().min(1).max(200_000);
const importedRow = z.object({
  phone: z.string().trim().min(1).max(80),
  name: z.string().trim().max(160).nullish(),
  personalNote: z.string().max(400).nullish(),
});
const importInputs = {
  rawText: rawTextInput.optional(),
  rows: z.array(importedRow).min(1).max(1000).optional(),
};
const path = (listId: string) => base + '/' + segment(listId);
const entryPath = (listId: string, entryId: string) => path(listId) + '/entries/' + segment(entryId);

const listFields = ['id', 'name', 'iconEmoji', 'sourceType', 'status', 'archivedAt', 'startedAt', 'endedAt',
  'createdAt', 'createdById', 'totalEntries', 'validEntries', 'invalidEntries', 'dupInListEntries',
  'dupCrossListEntries', 'dupWithContactEntries', 'hasZaloEntries', 'noZaloEntries', 'pendingLookupEntries'];
const entryFields = ['id', 'rowIndex', 'phoneRaw', 'phoneLocal', 'phoneE164', 'phoneValid', 'nameRaw',
  'personalNote', 'status', 'hasZalo', 'zaloName', 'contactId', 'createdAt', 'enrichedAt'];

function pick(value: unknown, fields: string[]) {
  if (!value || typeof value !== 'object') return {};
  const record = value as Record<string, unknown>;
  return Object.fromEntries(fields.filter((field) => Object.hasOwn(record, field)).map((field) => [field, record[field]]));
}

export function registerCustomerListTools(server: McpServer, crm: CrmClient) {
  tool(server, 'list_customer_lists', 'List customer lists you may access, with counts and filters.', {
    ...page, status: z.enum(['active', 'archived', 'all']).optional(),
    platform: z.enum(['all', 'leadads', 'paste']).optional(), search: z.string().trim().max(160).optional(),
    leadSource: z.enum(['manual', 'fb-leadads', 'tiktok-leadgen', 'zalo-ads']).optional(),
  }, async (query) => {
    const result = await crm(base, { query });
    return { ...pick(result, ['total', 'page', 'limit', 'stats']),
      lists: Array.isArray(result.lists) ? result.lists.map((row: unknown) => pick(row, listFields)) : [] };
  });
  tool(server, 'get_customer_list', 'Read basic details and processing counts for a customer list.', list,
    async ({ listId }) => pick(await crm(path(listId)), listFields));
  tool(server, 'preview_customer_list_import', 'Preview candidate counts and duplicates for pasted text or mapped CSV/XLSX rows.', importInputs,
    async ({ rawText, rows }) => {
      if (Boolean(rawText) === Boolean(rows)) throw new Error('Supply one of rawText or rows.');
      const result = await crm(base + '/dry-run', { method: 'POST', body: { rawText, rows } });
      return pick(result, ['total', 'valid', 'invalid', 'dupInList', 'dupCrossList', 'dupWithCrm']);
    });
  tool(server, 'import_customer_list', 'Create a customer list from pasted text or rows mapped from CSV or XLSX.', {
    ...importInputs, name: z.string().trim().min(1).max(200), sourceType: z.enum(['paste', 'csv', 'excel']),
    iconEmoji: z.string().trim().max(24).optional(), confirm,
  }, ({ confirm: _, ...body }) => {
    const isPaste = body.sourceType === 'paste';
    const validInput = isPaste ? body.rawText && !body.rows : body.rows && !body.rawText;
    if (!validInput) {
      throw new Error('Use rawText for paste, or rows for CSV/XLSX.');
    }
    return crm(base, { method: 'POST', body });
  }, false);
  tool(server, 'update_customer_list', 'Rename a customer list or change its icon.', {
    ...list, name: z.string().trim().min(1).max(200).optional(), iconEmoji: z.string().trim().max(24).nullable().optional(),
  }, async ({ listId, ...body }) => {
    if (!Object.values(body).some(value => value !== undefined)) throw new Error('Provide at least one field to update.');
    return pick(await crm(path(listId), { method: 'PATCH', body }), ['ok', ...listFields]);
  }, false);
  for (const [verb, description] of [
    ['archive', 'Archive this customer list.'],
    ['unarchive', 'Restore this archived customer list.'],
    ['rescan-zalo', 'Queue a refresh of Zalo matches from existing CRM friend information.'],
  ] as const) {
    tool(server, verb.replaceAll('-', '_') + '_customer_list', description, { ...list, confirm },
      ({ listId }) => crm(path(listId) + '/' + verb, { method: 'POST' }), false, verb !== 'unarchive');
  }
  tool(server, 'delete_customer_list', 'Permanently delete this customer list and its entries. Associated CRM contacts are retained.', {
    ...list, confirm,
  }, ({ listId }) => crm(path(listId), { method: 'DELETE' }), false, true);
  tool(server, 'list_customer_list_entries', 'Read customer list entries under the caller’s scope.', {
    ...list, ...page, tab: z.enum(['all', 'valid', 'invalid', 'dup', 'dup_in_list', 'dup_cross_list',
      'dup_with_crm', 'has_zalo', 'no_zalo']).optional(), search: z.string().trim().max(160).optional(),
    sort: z.enum(['rowIndex', 'createdAt', 'enrichedAt', 'nameRaw', 'phoneRaw']).optional(),
    dir: z.enum(['asc', 'desc']).optional(),
  }, async ({ listId, ...query }) => {
    const result = await crm(path(listId) + '/entries', { query });
    return { ...pick(result, ['total', 'page', 'limit']),
      entries: Array.isArray(result.entries) ? result.entries.map((row: unknown) => pick(row, entryFields)) : [] };
  });
  tool(server, 'get_customer_list_entry', 'Read one customer list entry and its match status.', entry,
    ({ listId, entryId }) => crm(entryPath(listId, entryId)));
  tool(server, 'append_customer_list_entries', 'Add pasted records to a customer list and queue enrichment.', {
    ...list, rawText: rawTextInput, confirm,
  }, ({ listId, rawText }) => crm(path(listId) + '/entries', { method: 'POST', body: { rawText } }), false);
  tool(server, 'update_customer_list_entry', 'Edit the phone, name or note for one customer list entry.', {
    ...entry, phoneRaw: z.string().max(80).optional(), nameRaw: z.string().max(160).nullable().optional(),
    personalNote: z.string().max(400).nullable().optional(),
  }, async ({ listId, entryId, ...body }) => {
    const result = await crm(entryPath(listId, entryId), { method: 'PATCH', body });
    return { entry: pick(result.entry ?? result, entryFields) };
  }, false);
  tool(server, 'delete_customer_list_entry', 'Permanently remove a customer list entry.', { ...entry, confirm },
    ({ listId, entryId }) => crm(entryPath(listId, entryId), { method: 'DELETE' }), false, true);
  tool(server, 'resolve_customer_list_duplicates', 'Skip, keep, delete, or update the editable CRM contact name for selected duplicates with the same phone.', {
    ...list, entryIds: z.array(id).min(1).max(100), action: z.enum(['skip', 'overwrite', 'keep_both', 'delete']), confirm,
  }, ({ listId, entryIds, action }) => crm(path(listId) + '/entries/bulk', {
    method: 'POST', body: { entryIds: [...new Set(entryIds)], action },
  }), false, true);
  tool(server, 'find_zalo_for_customer_list_entry', 'Look up one valid entry with an explicitly selected and authorized nick.', {
    ...entry, accountId: id, confirm,
  }, ({ listId, entryId, accountId }) => crm(entryPath(listId, entryId) + '/find-zalo', { method: 'POST', body: { zaloAccountId: accountId } }), false);
}
