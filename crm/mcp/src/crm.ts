import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { id, segment, tool } from './client.ts';
import type { CrmClient } from './client.ts';

const contact = { contactId: id };
const friend = { friendId: id };
const appointment = { appointmentId: id };
const schedule = {
  appointmentDate: z.iso.date().describe('CRM calendar date in YYYY-MM-DD'),
  appointmentTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).describe('Local time in HH:mm').optional(),
  title: z.string().trim().min(1).max(200).optional(),
  type: z.string().trim().min(1).max(80).optional(),
  notes: z.string().max(5000).optional(),
  durationMin: z.number().int().positive().max(1440).optional(),
  location: z.string().max(300).optional(),
};
const contactPath = (contactId: string) => '/contacts/' + segment(contactId);
const appointmentPath = (appointmentId: string) => '/appointments/' + segment(appointmentId);

export function registerCrmTools(server: McpServer, crm: CrmClient) {
  tool(server, 'get_contact', 'Read a CRM contact by ID.', contact, ({ contactId }) => crm(contactPath(contactId)));
  tool(server, 'list_contact_notes', 'Read notes on a contact.', contact,
    ({ contactId }) => crm(contactPath(contactId) + '/notes'));
  tool(server, 'add_contact_note', 'Add a CRM note or reply to a root note for this contact.', {
    ...contact, body: z.string().trim().min(1).max(5000), parentNoteId: id.optional(),
  }, ({ contactId, ...body }) => crm(contactPath(contactId) + '/notes', { method: 'POST', body }), false);
  tool(server, 'list_contact_statuses', 'List CRM pipeline statuses and their IDs for update_contact_status.', {},
    () => crm('/settings/statuses'));
  tool(server, 'update_contact_status', 'Set the CRM pipeline status of a contact. Use a statusId from list_contact_statuses.', {
    ...contact, statusId: id,
  }, ({ contactId, statusId }) => crm(contactPath(contactId), { method: 'PUT', body: { statusId } }), false);
  tool(server, 'create_appointment', 'Schedule a CRM appointment for a contact.', {
    ...contact, ...schedule,
  }, (body) => crm('/appointments', { method: 'POST', body }), false);
  tool(server, 'update_appointment', 'Update the schedule or details of an existing CRM appointment.', {
    ...appointment, ...schedule, appointmentDate: schedule.appointmentDate.optional(),
  }, ({ appointmentId, ...body }) => {
    if (!Object.values(body).some(value => value !== undefined)) throw new Error('Provide at least one appointment field to change.');
    return crm(appointmentPath(appointmentId), { method: 'PUT', body });
  }, false);
  tool(server, 'update_appointment_status', 'Change the status of an existing CRM appointment.', {
    ...appointment, status: z.enum(['scheduled', 'overdue', 'completed', 'cancelled', 'no_show']),
  }, ({ appointmentId, status }) => crm(appointmentPath(appointmentId) + '/status', {
    method: 'PATCH', body: { status },
  }), false);
  tool(server, 'remove_contact_tag', 'Remove a tag from a contact.', { ...contact, tagId: id },
    ({ contactId, tagId }) => crm(contactPath(contactId) + '/crm-tags/' + segment(tagId), { method: 'DELETE' }), false, true);
  tool(server, 'remove_friend_tag', 'Remove a tag from a CRM Friend record.', { ...friend, tagId: id },
    ({ friendId, tagId }) => crm('/friends/' + segment(friendId) + '/tags/' + segment(tagId), { method: 'DELETE' }), false, true);
}
