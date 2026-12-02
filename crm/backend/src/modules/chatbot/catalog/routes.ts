import { confirmMcpEffect, mcpRequest } from '../mcp-confirmation.js';
import {requireChatbotSchema} from '../schema-readiness.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { authMiddleware } from '../../auth/auth-middleware.js';
import { requireAnyGrant, requireGrant } from '../../rbac/rbac-middleware.js';
import type { Resource, Action } from '../../rbac/permission-types.js';
import { checkConnectedTools, connectedCatalog } from '../engine/connected-tools.js';
import { capabilities } from './capabilities.js';
import { registerAssistanceRoutes } from '../assistance-routes.js';
import * as agents from './service.js';
import { consumeConnectionCheck, createConnectionSecret, revokeConnectionSecret, saveOrganizationConnection } from './connections.js';
import * as docs from './documents.js';
import * as lessons from './lessons.js';
import { CatalogError, check, field, found } from './db.js';
import { format, googleSource, maxBytes } from './ingest.js';
import { viewer } from './scope.js';

type Fields = Record<string, unknown>;
const path = '/api/v1/chatbot';
const permission = (resource: Resource, action: Action = 'access') => ({ preHandler: requireGrant(resource, action) });
const agent = (action: Action = 'access') => permission('chatbot_agent', action);
const knowledge = (action: Action = 'access') => permission('chatbot_knowledge', action);
const publish = permission('chatbot_publish');

const body = (r: FastifyRequest): Fields => {
  const b = r.body ?? {};
  check(typeof b === 'object' && !Array.isArray(b), 'Nội dung không hợp lệ.');
  return b as Fields;
};
const params = (r: FastifyRequest) => r.params as Record<string, string>;
const query = (r: FastifyRequest) => r.query as Fields;
const org = (r: FastifyRequest) => r.user!.orgId;
async function upload(req: FastifyRequest, reply: FastifyReply, id?: string) {
  const v = await viewer(req, ['chatbot_knowledge', id ? 'edit' : 'create']);
  let input: Fields = {},
    file: { filename: string; data: Buffer; mime?: string; sourceUrl?: string } | undefined;
  if (req.isMultipart()) {
    for await (const p of req.parts({
      limits: { fileSize: maxBytes, files: 1, fields: 8, parts: 9, fieldSize: 2048 },
    })) {
      if (p.type === 'file') {
        check(!file && p.fieldname === 'file', 'Chỉ tải một tệp.');
        format(p.filename, p.mimetype);
        const parts: Buffer[] = [];
        for await (const part of p.file) parts.push(part);
        check(!p.file.truncated, 'Tệp vượt giới hạn 5 MiB.', 413);
        file = { filename: p.filename, mime: p.mimetype, data: Buffer.concat(parts) };
      } else {
        check(!p.valueTruncated && typeof p.value === 'string', 'Trường tải lên không hợp lệ.');
        if (['title', 'assistantId', 'accountId', 'threadId'].includes(p.fieldname))
          input[p.fieldname] = p.value;
      }
    }
  } else {
    input = body(req);
    check(
      (typeof input.text === 'string') !== (typeof input.url === 'string'),
      'Nhập văn bản hoặc đường dẫn Google.',
    );
    if (typeof input.url === 'string') {
      try {
        const source = googleSource(field(input.url, 2048, true));
        file = { filename: source.filename, data: Buffer.alloc(0), sourceUrl: source.url };
      } catch (err) {
        if (err instanceof CatalogError) throw err;
        throw new CatalogError(422, 'Không tải được tài liệu công khai.');
      }
    } else file = { filename: 'document.md', data: Buffer.from(field(input.text, maxBytes, true)) };
  }
  check(file, 'Thiếu tệp tải lên.');
  const result = await docs.ingestDocument(v, input, file, id);
  return reply.code(201).send(result);
}

export async function registerCatalogRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler',requireChatbotSchema);
  app.addHook('onSend', async (_r, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof CatalogError) return reply.code(err.statusCode).send({ error: err.message });
    if (err.statusCode && err.statusCode < 500)
      return reply.code(err.statusCode).send({ error: err.message });
    req.log.error({ err }, 'chatbot catalog operation failed');
    return reply.code(500).send({ error: 'Không thể hoàn thành yêu cầu.' });
  });
  registerAssistanceRoutes(app);
  app.get(path + '/available-assistants', {
    preHandler: requireAnyGrant(['chatbot_agent', 'access'], ['chatbot', 'access']),
  }, (r) => agents.availableAssistants(org(r), query(r)));
  app.get(path + '/capabilities', agent(), (r) => capabilities(org(r)));
  app.get(path + '/assistant-resource-options', agent(), async (r) =>
    agents.assistantResourceOptions(await viewer(r), field(query(r).assistantId, 160) || null),
  );
  app.get(path + '/mcp-connections', permission('mcp', 'edit'), (r) => connectedCatalog(org(r)));
  app.post(path + '/mcp-connections', permission('mcp', 'edit'), async (r, reply) =>
    reply.code(201).send(await saveOrganizationConnection(await viewer(r), body(r))));
  app.patch(path + '/mcp-connections/:id', permission('mcp', 'edit'), async (r) =>
    saveOrganizationConnection(await viewer(r), body(r), params(r).id));
  app.post(path + '/mcp-secrets', { ...permission('mcp', 'edit'), bodyLimit: 8192 }, async (r, reply) => {
    check(!mcpRequest(r), 'Quản lý bí mật trong CRM.', 403);
    return reply.code(201).send(await createConnectionSecret(await viewer(r), body(r)));
  });
  app.delete(path + '/mcp-secrets/:id', permission('mcp', 'edit'), async (r) => {
    check(!mcpRequest(r), 'Quản lý bí mật trong CRM.', 403);
    return revokeConnectionSecret(await viewer(r), params(r).id);
  });
  app.post(path + '/mcp-connections/:id/test', permission('mcp', 'edit'), async (r) => {
    const id = field(params(r).id, 160, true);
    const assistantId = field(body(r).assistantId, 160);
    const assistant = assistantId ? await agents.getAssistant(org(r), assistantId) : undefined;
    if (assistant) check(!assistant.archived, 'Trợ lý đã lưu trữ.', 409);
    await consumeConnectionCheck(org(r));
    return found(await checkConnectedTools(org(r), id, assistant ? assistant.mcpToolIds ?? [] : undefined));
  });
  app.get(path + '/assistants', agent(), (r) => agents.assistants(org(r), query(r)));
  app.get(path + '/assistants/:id', agent(), (r) => agents.getAssistant(org(r), params(r).id));
  app.post(path + '/assistants', agent('create'), async (r, reply) =>
    reply.code(201).send(await agents.createAssistant(await viewer(r), body(r))),
  );
  app.put(path + '/assistants/:id', agent('edit'), async (r) => agents.saveAssistant(await viewer(r), params(r).id, body(r)));
  app.delete(path + '/assistants/:id', agent('delete'), async r => {
    confirmMcpEffect(r, query(r).confirmArchive === 'true');
    return agents.saveAssistant(await viewer(r), params(r).id, { expectedRevision: Number(query(r).expectedRevision) }, true);
  });
  app.post(path + '/assistants/:id/publish', publish, async r => {
    const input = body(r);
    confirmMcpEffect(r, input.confirmPublish);
    return agents.publishAssistant(await viewer(r), params(r).id, input.expectedRevision);
  });
  app.get(path + '/assistants/:id/revisions', agent(), (r) =>
    agents.assistantRevisions(org(r), params(r).id, query(r)),
  );
  app.get(path + '/assistants/:id/revisions/:revisionId', agent(), (r) =>
    agents.getAssistantRevision(org(r), params(r).id, params(r).revisionId),
  );
  app.get(path + '/skills', agent(), (r) => agents.skills(org(r), query(r)));
  app.get(path + '/skills/:id/revisions', agent(), (r) => agents.skills(org(r), query(r), params(r).id));
  app.post(path + '/skills', agent('create'), async (r, reply) =>
    reply.code(201).send(await agents.saveSkill(org(r), body(r))),
  );
  app.put(path + '/skills/:id', agent('edit'), (r) => agents.saveSkill(org(r), body(r), params(r).id));
  app.get(path + '/documents', knowledge(), async (r) => docs.documentList(await viewer(r), query(r)));
  app.get(path + '/documents/:id/versions', knowledge(), async (r) =>
    docs.documentList(await viewer(r), query(r), params(r).id),
  );
  app.post(path + '/documents', { ...knowledge('create'), bodyLimit: maxBytes + 16384 }, (r, reply) => upload(r, reply));
  app.post(path + '/documents/:id/versions', { ...knowledge('edit'), bodyLimit: maxBytes + 16384 }, (r, reply) =>
    upload(r, reply, params(r).id),
  );
  const version = path + '/documents/versions/:versionId';
  app.get(version + '/preview', knowledge(), async (r) => docs.preview(await viewer(r), params(r).versionId, query(r)));
  app.get(version + '/original', knowledge(), async (r, reply) => {
    const original = await docs.original(await viewer(r), params(r).versionId);
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(original.filename));
    return reply.type(original.mime).send(original.data);
  });
  app.post(version + '/publish', publish, async r => {
    const input = body(r);
    confirmMcpEffect(r, input.confirmPublish);
    return docs.publishDocument(await viewer(r), params(r).versionId, input);
  });
  app.post(version + '/revoke', publish, async r => {
    const input = body(r);
    confirmMcpEffect(r, input.confirmRevoke);
    return docs.publishDocument(await viewer(r), params(r).versionId, input, true);
  });
  app.post(version + '/retry', knowledge('edit'), async (r) =>
    docs.processVersion(await viewer(r), params(r).versionId, true),
  );
  app.get(path + '/lessons', knowledge(), async (r) => lessons.listLessons(await viewer(r), query(r)));
  app.post(path + '/lessons', knowledge('create'), async (r, reply) =>
    reply.code(201).send(await lessons.saveLesson(await viewer(r, ['chatbot_knowledge', 'create']), body(r))),
  );
  app.put(path + '/lessons/:id', knowledge('edit'), async (r) =>
    lessons.saveLesson(await viewer(r), body(r), params(r).id),
  );
  app.post(path + '/lessons/:id/publish', publish, async r => {
    const input = body(r);
    confirmMcpEffect(r, input.confirmPublish);
    return lessons.transitionLesson(await viewer(r), params(r).id, input, false);
  });
  app.post(path + '/lessons/:id/revoke', publish, async r => {
    const input = body(r);
    confirmMcpEffect(r, input.confirmRevoke);
    return lessons.transitionLesson(await viewer(r), params(r).id, input, true);
  });
}
