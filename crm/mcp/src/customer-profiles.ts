import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, type CrmClient } from './client.ts';
import { bindCrmTools, paging, text } from './crm-tool-support.ts';

const profileId = id.max(128);
const date = z.iso.date().nullable();
const cardStatus = z.enum(['ISSUED', 'SPENT', 'CANCELLED']);
const cardStatusFilter = z.enum(['UNISSUED', 'ISSUED', 'SPENT', 'CANCELLED']);
const dossier = {
  note: text(4000).nullable().optional(), cardStatus: cardStatus.nullable().optional(),
  cardProductId: profileId.nullable().optional(), issuedOn: date.optional(),
};

const summary = z.object({
  items: z.array(z.object({
    id: profileId, contact: z.object({ id: profileId, fullName: z.string().nullable(), phone: z.string().nullable() }),
    cardProductName: z.string().nullable(), cardStatus: cardStatus.nullable(),
    issuedOn: date, spendDueOn: date, cancelDueOn: date,
  })),
  total: z.number().int().nonnegative(),
  cardCounts: z.record(cardStatusFilter, z.number().int().nonnegative()),
});

export function registerCustomerProfileTools(server: McpServer, crm: CrmClient) {
  const { read, action } = bindCrmTools(server, crm);
  const profiles = '/customer-profiles';
  const individualProfile = profiles + '/:profileId';
  action('list_customer_profiles', 'Find authorized card profiles by name or phone, card product, lifecycle status and issue or deadline date.', profiles + '/search', 'POST', {
    ...paging, q: text(240).optional(), contactId: profileId.optional(),
    cardProductId: profileId.optional(),
    cardStatus: cardStatusFilter.optional(), dateField: z.enum(['createdOn', 'issuedOn', 'spendDueOn', 'cancelDueOn']).optional(),
    from: z.iso.date().optional(), to: z.iso.date().optional(), outstanding: z.enum(['SPEND', 'CANCEL']).optional(),
  }, 'crm:read', false, filters => filters, response => {
    const result = summary.safeParse(response);
    if (!result.success) throw new Error('CRM returned an invalid customer profile list.');
    return result.data;
  });
  read('get_customer_profile', 'Read the details of an authorized card application profile.', individualProfile, { profileId });
  read('list_card_products', 'List active card products.', '/card-products', {});
  action('create_customer_profile', 'Create a card application profile using the matching or a new CRM contact.', profiles, 'POST', {
    ...dossier, fullName: text(240), phone: text(40),
    contactId: profileId.optional(),
  }, 'crm:write', false, body => body);
  action('update_customer_profile', 'Update a card application profile using profileId.', individualProfile, 'PATCH', {
    ...dossier, profileId,
    contact: z.object({ fullName: text(240).optional(), phone: text(40).optional() }).optional(),
  }, 'crm:write', false, ({ profileId, ...fields }) => {
    if (!Object.values(fields).some(value => value !== undefined)) throw new Error('Provide a customer profile field to change.');
    return fields;
  });
}
