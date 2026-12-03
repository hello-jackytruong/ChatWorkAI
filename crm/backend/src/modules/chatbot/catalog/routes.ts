import { confirmMcpEffect, mcpRequest } from '../mcp-confirmation.js';
import {requireChatbotSchema} from '../schema-readiness.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { authMiddleware } from '../../auth/auth-middleware.js';
import { requireAnyGrant, requireGrant } from '../../rbac/rbac-middleware.js';
import { writeEffectFailure } from '../../mcp-auth/workspace-writes.js';
import type { Resource, Action } from '../../rbac/permission-types.js';
import { checkConnectedTools, connectedCatalog } from '../engine/connected-tools.js';
import { capabilities } from './capabilities.js';
import { registerAssistanceRoutes } from '../assistance-routes.js';
import * as agents from './service.js';
import { consumeConnectionCheck, createConnectionSecret, revokeConnectionSecret, saveOrganizationConnection } from './connections.js';
import * as docs from './documents.js';
import * as lessons from './lessons.js';
import * as media from './media.js';
import { CatalogError, check, field, found, rows, sql } from './db.js';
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
const pat = (r: FastifyRequest) => r.mcpProvenance?.source === 'pat';
function connectionStatus(connection: { id: string; name: string; readOnlyTools: string[]; enabled: boolean;
  credentialReady: boolean; revision?: number; source?: string }) {
  const { id, name, readOnlyTools, enabled, credentialReady, revision, source } = connection;
  return { id, name, readOnlyTools, enabled, credentialReady, revision, source };
}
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
  app.get(path + '/assistant-prompt-templates', agent(), async (_r, reply) => {
    const [schema] = await rows<{ ready: boolean }>(sql`SELECT to_regclass('chatbot_prompt_templates') IS NOT NULL AS ready`);
    if (!schema?.ready)
      return reply.code(503).send({
        code: 'CHATBOT_MIGRATION_REQUIRED',
        error: 'Cơ sở dữ liệu chưa được nâng cấp cho thư viện mẫu chỉ dẫn.',
      });
    return { items: await rows<{ id: string; name: string; description: string; instructions: string }>(
      sql`SELECT id,name,description,instructions FROM chatbot_prompt_templates ORDER BY id`,
    ) };
  });
  app.get(path + '/assistant-resource-options', agent(), async (r) =>
    agents.assistantResourceOptions(await viewer(r), field(query(r).assistantId, 160) || null),
  );
  app.get(path + '/mcp-connections', permission('mcp', 'edit'), async (r) => {
    const catalog = await connectedCatalog(org(r));
    if (!pat(r)) return catalog;
    return { connections: catalog.connections.map(connectionStatus) };
  });
  app.post(path + '/mcp-connections', permission('mcp', 'edit'), async (r, reply) =>
    reply.code(201).send(await saveOrganizationConnection(await viewer(r), body(r))));
  app.patch(path + '/mcp-connections/:id', permission('mcp', 'edit'), async (r) => {
    const v = await (pat(r) ? viewer(r, ['mcp', 'edit'], ['chatbot_agent', 'edit']) : viewer(r));
    const connection = await saveOrganizationConnection(v, body(r), params(r).id);
    return pat(r) ? connectionStatus(connection) : connection;
  });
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
    const input = body(r);
    if (pat(r)) {
      await viewer(r, ['mcp', 'edit'], ['chatbot_agent', 'access']);
      check(Object.keys(input).every(key => key === 'assistantId'), 'Chỉ có thể thử cấu hình đã lưu.');
    }
    const assistantId = field(input.assistantId, 160);
    const assistant = assistantId ? await agents.getAssistant(org(r), assistantId) : undefined;
    if (assistant) check(!assistant.archived, 'Trợ lý đã lưu trữ.', 409);
    await consumeConnectionCheck(org(r));
    return found(await checkConnectedTools(org(r), id, assistant ? assistant.mcpToolIds ?? [] : undefined));
  });
  app.get(path + '/assistants', agent(), async (r) => {
    const data = await agents.assistants(org(r), query(r));
    return pat(r) ? { items: await agents.scopeAssistantDocuments(await viewer(r), data.items) } : data;
  });
  app.get(path + '/assistants/:id', agent(), async (r) => {
    const data = await agents.getAssistant(org(r), params(r).id);
    return pat(r) ? (await agents.scopeAssistantDocuments(await viewer(r), [data]))[0] : data;
  });
  app.post(path + '/assistants', agent('create'), async (r, reply) =>
    reply.code(201).send(await agents.createAssistant(await viewer(r), body(r))),
  );
  app.put(path + '/assistants/:id', agent('edit'), async (r) => agents.saveAssistant(await viewer(r), params(r).id, body(r)));
  app.delete(path + '/assistants/:id', agent('delete'), async r => {
    confirmMcpEffect(r, query(r).confirmArchive === 'true');
    return agents.saveAssistant(await viewer(r), params(r).id, { expectedRevision: Number(query(r).expectedRevision) }, true);
  });
  app.post(path + '/assistants/:id/publish', publish, async (r, reply) => {
    const input = body(r);
    confirmMcpEffect(r, input.confirmPublish);
    const v = await viewer(r, ['chatbot_publish', 'access']);
    const id = params(r).id;
    if (pat(r)) {
      if (!r.mcpWriteBeforeEffect) return reply.code(403).send({ code: 'MCP_WRITE_OPERATION_BLOCKED' });
      try {
        await agents.validateAssistantPublication(v.orgId, id, input.expectedRevision);
        let result: Awaited<ReturnType<typeof agents.publishValidatedAssistant>> | undefined;
        await r.mcpWriteBeforeEffect(undefined, async tx => {
          result = await agents.publishValidatedAssistant(v, id, input.expectedRevision, tx);
        });
        return result;
      } catch (err) {
        return writeEffectFailure(reply, err);
      }
    }
    return agents.publishAssistant(v, id, input.expectedRevision);
  });
  app.get(path + '/assistants/:id/revisions', agent(), async (r) => {
    const data = await agents.assistantRevisions(org(r), params(r).id, query(r));
    return pat(r) ? { items: await agents.scopeAssistantDocuments(await viewer(r), data.items) } : data;
  });
  app.get(path + '/assistants/:id/revisions/:revisionId', agent(), async (r) => {
    const data = await agents.getAssistantRevision(org(r), params(r).id, params(r).revisionId);
    return pat(r) ? (await agents.scopeAssistantDocuments(await viewer(r), [data]))[0] : data;
  });
  const mediaPath = path + '/assistants/:id/media-publications';
  const mediaSources = path + '/assistants/:id/media-sources';
  const readMedia = [
    ['chatbot_agent', 'access'], ['media', 'access'],
  ] as const;
  const publishMedia = [
    ['chatbot_agent', 'edit'], ['chatbot_publish', 'access'], ['media', 'access'],
  ] as const;
  const mediaViewer = async (r: FastifyRequest, ...grants: ReadonlyArray<readonly [Resource, Action]>) => {
    check(!mcpRequest(r), 'Quản lý tư liệu trong CRM.', 403);
    return viewer(r, ...grants);
  };
  const sendMedia = async (reply: FastifyReply, item: Parameters<typeof media.readPublishedMediaObject>[0] & { filename: string }) => {
    check(item.sizeBytes <= 20 * 1024 * 1024, 'Tệp vượt giới hạn xem trước.', 413);
    const data = found(await media.readPublishedMediaObject(item));
    const filename = encodeURIComponent(item.filename).replace(/['()]/g, char => '%' + char.charCodeAt(0).toString(16));
    return reply.header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `${item.kind === 'image' ? 'inline' : 'attachment'}; filename*=UTF-8''${filename}`)
      .type(item.mimeType).send(data);
  };
  app.get(mediaSources, publish, async r =>
    media.listMediaSources(await mediaViewer(r, ...publishMedia), params(r).id, query(r)));
  app.get(path + '/assistants/:id/media-accounts', publish, async r =>
    media.listMediaAccounts(await mediaViewer(r, ...publishMedia), params(r).id));
  app.get(mediaSources + '/:assetId/preview', publish, async (r, reply) => {
    const { id, assetId } = params(r);
    return sendMedia(reply, await media.previewMediaSource(await mediaViewer(r, ...publishMedia), id, assetId, query(r)));
  });
  app.get(mediaSources + '/:assetId/description', publish, async (r, reply) => {
    const { id, assetId } = params(r);
    const suggestion = await media.describeMediaSource(await mediaViewer(r, ...publishMedia), id, assetId, query(r));
    return reply.header('Cache-Control', 'private, no-store').send(suggestion);
  });
  app.get(mediaPath, agent(), async r =>
    media.listMediaPublications(await mediaViewer(r, ...readMedia), params(r).id, query(r)));
  app.post(mediaPath, publish, async (r, reply) =>
    reply.code(201).send(await media.publishMedia(await mediaViewer(r, ...publishMedia), params(r).id, body(r))));
  app.post(mediaPath + '/:publicationId/revoke', publish, async r =>
    media.revokeMedia(await mediaViewer(r, ...publishMedia), params(r).id, params(r).publicationId, body(r)));
  app.get(mediaPath + '/:publicationId/revisions/:revisionId/items/:assetId/preview', agent(), async (r, reply) => {
    const { id, publicationId, revisionId, assetId } = params(r);
    return sendMedia(reply, await media.adminMediaPreview(await mediaViewer(r, ...readMedia), id, publicationId, revisionId, assetId));
  });
  app.get(path + '/skills', agent(), (r) => agents.skills(org(r), query(r)));
  app.get(path + '/skills/:id/revisions', agent(), (r) => agents.skills(org(r), query(r), params(r).id));
  app.post(path + '/skills', agent('create'), async (r, reply) =>
    reply.code(201).send(await agents.saveSkill(org(r), body(r))),
  );
  app.put(path + '/skills/:id', agent('edit'), (r) => {
    const input = body(r);
    if (pat(r)) check(!Object.hasOwn(input, 'enabled'), 'Đổi trạng thái kỹ năng trong CRM.', 403);
    return agents.saveSkill(org(r), input, params(r).id);
  });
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
