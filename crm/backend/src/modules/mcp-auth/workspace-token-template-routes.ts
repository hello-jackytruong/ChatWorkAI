import type { FastifyInstance, FastifyReply } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import { AdministrationError } from '../rbac/administration-policy.js';
import { mcpTraceId } from './credential.js';
import { maxCombinedToolSelection } from './workspace-token-snapshot.js';
import { changeTokenTemplate, createTokenTemplate, listTokenTemplates, type TokenTemplateDraft } from './workspace-token-templates.js';

const base = '/api/v1/settings/mcp/token-templates';
const toolFields = ['includeTools', 'excludeTools', 'requiredTools'] as const;
const draftKeys = new Set(['name', 'description', 'groupIds', ...toolFields]);
const groupPattern = /^[a-z][a-z_-]{0,39}$/;
const toolPattern = /^[a-z_][a-z_0-9]{0,79}$/;

function record(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function textField(value: unknown, max: number, multiline = false) {
  if (typeof value !== 'string' || value.length > max) return;
  const text = value.normalize('NFC').trim();
  if (/[\p{Cc}\p{Cf}]/u.test(multiline ? text.replace(/[\r\n\t]/g, '') : text) || /zcrm_mcp_/i.test(text.normalize('NFKC'))) return;
  return text;
}

function strings(value: unknown, limit: number, pattern: RegExp): value is string[] {
  return Array.isArray(value) && value.length <= limit && value.length === new Set(value).size &&
    value.every(item => typeof item === 'string' && pattern.test(item));
}

function readDraft(body: Record<string, unknown>): Partial<TokenTemplateDraft> | undefined {
  if (Object.keys(body).some(key => !draftKeys.has(key))) return;
  const draft: Partial<TokenTemplateDraft> = {};
  if (Object.hasOwn(body, 'name')) {
    const name = textField(body.name, 80);
    if (!name) return;
    draft.name = name;
  }
  if (Object.hasOwn(body, 'description')) {
    const description = textField(body.description, 500, true);
    if (description === undefined) return;
    draft.description = description;
  }
  if (Object.hasOwn(body, 'groupIds')) {
    if (!strings(body.groupIds, 128, groupPattern)) return;
    draft.groupIds = body.groupIds;
  }
  for (const field of toolFields) {
    if (!Object.hasOwn(body, field)) continue;
    const value = body[field];
    if (!strings(value, maxCombinedToolSelection, toolPattern)) return;
    draft[field] = value;
  }
  return draft;
}

function validVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2_147_483_647;
}

function invalid(reply: FastifyReply) {
  return reply.code(400).send({ code: 'INVALID_MCP_TOKEN_TEMPLATE' });
}

function writeError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof AdministrationError)) throw error;
  return reply.code(error.statusCode).send({ code: error.code });
}

export function mountMcpWorkspaceTokenTemplates(app: FastifyInstance) {
  app.register(async routes => {
    routes.addHook('preHandler', authMiddleware);
    routes.addHook('preHandler', async (request, reply) => {
      if (request.mcpProvenance || request.user.typ !== 'access' || !request.user.sid) return reply.code(401).send();
    });
    routes.addHook('onSend', async (_request, reply, payload) => {
      reply.header('Cache-Control', 'no-store');
      return payload;
    });

    routes.get(base, async (request, reply) => {
      try { return { items: await listTokenTemplates(request.user) }; }
      catch (error) { return writeError(reply, error); }
    });

    routes.post(base, async (request, reply) => {
      const body = record(request.body);
      const draft = body && readDraft(body);
      if (!draft?.name) return invalid(reply);
      const { name, description = '', groupIds = [], includeTools = [], excludeTools = [], requiredTools = [] } = draft;
      try {
        const item = await createTokenTemplate(request.user, { name, description, groupIds, includeTools, excludeTools, requiredTools });
        return reply.code(201).send({ item });
      } catch (error) { return writeError(reply, error); }
    });

    routes.patch<{ Params: { id: string } }>(base + '/:id', async (request, reply) => {
      const { id } = request.params;
      if (!mcpTraceId.test(id)) return reply.code(404).send({ code: 'MCP_TOKEN_TEMPLATE_NOT_FOUND' });
      const body = record(request.body);
      if (!body) return invalid(reply);
      const { expectedVersion, archived, ...fields } = body;
      if (!validVersion(expectedVersion)) return invalid(reply);
      try {
        if (Object.hasOwn(body, 'archived')) {
          if (archived !== true || Object.keys(fields).length) return invalid(reply);
          return { item: await changeTokenTemplate(request.user, id, { expectedVersion, archived: true }) };
        }
        const draft = readDraft(fields);
        if (!draft || !Object.keys(draft).length) return invalid(reply);
        return { item: await changeTokenTemplate(request.user, id, { expectedVersion, draft }) };
      } catch (error) { return writeError(reply, error); }
    });
  });
}
