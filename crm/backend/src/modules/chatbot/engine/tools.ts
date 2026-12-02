import type { ModelTool } from '../../ai/providers/openai-compat.js';
import { internalToolPolicy, internalMcpTools, type InternalRule } from '../../mcp-auth/internal-tool-policy.js';

export type Permission = 'suggest' | 'read_docs' | 'write' | 'full';
export const documentTools = ['list_documents', 'search_documents', 'read_document'];
const definitions: Record<string, { description: string; fields: string[]; required: string[] }> = {
  list_documents: { description: 'List documents available in this conversation.', fields: [], required: [] },
  search_documents: {
    description: 'Find evidence by keyword in the available documents.',
    fields: ['query'],
    required: ['query'],
  },
  read_document: {
    description: 'Read a cited chunk by version and chunk ID.',
    fields: ['versionId', 'chunkId'],
    required: ['versionId', 'chunkId'],
  },
  add_contact_note: {
    description: 'Propose or record an internal note for the contact in this conversation.',
    fields: ['body'],
    required: ['body'],
  },
  create_appointment: {
    description: 'Propose or schedule an appointment for the current contact.',
    fields: ['appointmentDate', 'appointmentTime', 'title'],
    required: ['appointmentDate', 'title'],
  },
};
export function builtinToolCatalog() {
  const existing = Object.keys(definitions).map(id => ({
    id, server: documentTools.includes(id) ? 'knowledge' : 'crm',
    permission: documentTools.includes(id) ? 'read_docs' : id === 'add_contact_note' ? 'write' : 'full',
  }));
  return [...existing, ...internalMcpTools.filter(id => !Object.hasOwn(definitions, id)).map(id => ({
    id, server: 'crm_internal', permission: (internalToolPolicy[id] as InternalRule).write ? 'write' : 'read_docs',
  }))];
}
export function visibleTools(level: Permission, allow: string[], granted: string[]) {
  if (level === 'suggest') return [];
  return Object.keys(definitions).filter(
    (name) =>
      allow.includes(name) &&
      (documentTools.includes(name) ||
        (granted.includes(name) && (level === 'full' || (level === 'write' && name === 'add_contact_note')))),
  );
}
export function toolSchema(name: string): ModelTool {
  const def = definitions[name];
  return {
    type: 'function',
    function: {
      name,
      description: def.description,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(def.fields.map((k) => [k, { type: 'string' }])),
        required: def.required,
        additionalProperties: false,
      },
    },
  };
}
export function validArgs(name: string, args: Record<string, unknown>): args is Record<string, string> {
  const def = Object.hasOwn(definitions, name) ? definitions[name] : null;
  if (
    !def ||
    !Object.keys(args).every(
      (k) => def.fields.includes(k) && typeof args[k] === 'string' && args[k].length <= 2000,
    )
  )
    return false;
  return def.required.every((k) => typeof args[k] === 'string' && args[k].trim().length > 0);
}
