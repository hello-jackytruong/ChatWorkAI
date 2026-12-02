import type { Action, Resource } from '../rbac/permission-types.js';

export type InternalRule = {
  resource: Resource;
  action: Action;
  operation: string;
  write?: true;
  additionalGrant?: Action;
};
export const internalToolPolicy = {
  search_contacts: { resource: 'contact', action: 'access', operation: 'GET /api/v1/contacts' },
  list_conversations: { resource: 'conversation', action: 'access', operation: 'GET /api/v1/conversations' },
  list_conversation_messages: { resource: 'conversation', action: 'access', operation: 'GET /api/v1/conversations/:id/messages' },
  list_appointments: { resource: 'appointment', action: 'access', operation: 'GET /api/v1/appointments' },
  get_crm_report: { resource: 'engagement_score', action: 'access', additionalGrant: 'view_all', operation: 'GET /api/v1/reports/' },
  add_contact_note: { resource: 'contact', action: 'edit', operation: 'POST /api/v1/contacts/:id/notes', write: true },
  send_message: { resource: 'conversation', action: 'access', operation: 'POST /api/v1/conversations/:id/messages', write: true },
} satisfies Record<string, InternalRule>;

export const internalMcpTools = Object.keys(internalToolPolicy) as (keyof typeof internalToolPolicy)[];
