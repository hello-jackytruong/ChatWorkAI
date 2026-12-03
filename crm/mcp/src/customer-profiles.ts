import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, type CrmClient } from './client.ts';
import { bindCrmTools, confirmation, paging, text } from './crm-tool-support.ts';

const profileId = id.max(128);
const status = z.enum(['SUBMITTED', 'NEEDS_INFO', 'APPROVED', 'REJECTED']);
const activationStatus = z.enum(['NO_DEADLINE', 'PENDING', 'OVERDUE', 'ACTIVATED']);
const cccdLast6 = z.string().regex(/^[0-9]{6}$/).describe('Exact six-character suffix, including leading zeros.');
const date = z.iso.date().nullable().optional();
const dossier = {
  company: text(240).nullable().optional(), cccdLast6: cccdLast6.nullable().optional(),
  cardProductId: profileId.nullable().optional(), creditLimit: z.number().int().nonnegative().nullable().optional(),
  submittedOn: date, approvedOn: date, issuedOn: date, activatedOn: date, status: status.optional(),
};

const summary = z.object({
  items: z.array(z.object({
    id: profileId, contact: z.object({ id: profileId, fullName: z.string().nullable() }),
    cardProductName: z.string().nullable(), status, activationStatus, activationDueOn: z.iso.date().nullable(),
  })),
  total: z.number().int().nonnegative(),
  counts: z.record(status, z.number().int().nonnegative()),
});

export function registerCustomerProfileTools(server: McpServer, crm: CrmClient) {
  const { read, action } = bindCrmTools(server, crm);
  const profiles = '/customer-profiles';
  const individualProfile = profiles + '/:profileId';
  action('list_customer_profiles', 'Find authorized card application profiles by name, phone or exact six-digit CCCD suffix.', profiles + '/search', 'POST', {
    ...paging, q: text(240).optional(), cccdLast6: cccdLast6.optional(), contactId: profileId.optional(),
    status: status.optional(), cardProductId: profileId.optional(), activationStatus: activationStatus.optional(),
  }, 'crm:read', false, filters => filters, response => {
    const result = summary.safeParse(response);
    if (!result.success) throw new Error('CRM returned an invalid customer profile list.');
    return result.data;
  });
  read('get_customer_profile', 'Read the details of an authorized card application profile.', individualProfile, { profileId });
  read('list_card_products', 'List active card products and their activation and annual fee waiver policies.', '/card-products', {});
  action('create_customer_profile', 'Create a card application profile using the matching or a new CRM contact. Set confirm to true.', profiles, 'POST', {
    ...dossier, fullName: text(240), phone: text(40), email: z.email().max(254).nullable().optional(),
    contactId: profileId.optional(), confirm: confirmation,
  }, 'crm:write', false, body => body);
  action('update_customer_profile', 'Update a card application profile using profileId. Set confirm to true.', individualProfile, 'PATCH', {
    ...dossier, profileId, confirm: confirmation,
  }, 'crm:write', false, ({ profileId, confirm, ...fields }) => {
    if (!Object.values(fields).some(value => value !== undefined)) throw new Error('Provide a customer profile field to change.');
    return { ...fields, confirm };
  });
}
