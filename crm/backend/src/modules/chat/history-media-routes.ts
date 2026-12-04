import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import { requireGrant } from '../rbac/rbac-middleware.js';
import { buildPrivacyContext } from '../privacy/redact.js';
import { visibleZaloContentWhere } from '../zalo/zalo-access-middleware.js';
import { prisma } from '../../shared/database/prisma-client.js';
import { historyMediaObject, readHistoryMediaBytes } from '../zalo/zalo-history-media.js';

export async function historyMediaRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string; slot: string } }>('/api/v1/chat/history-media/:id/:slot', {
    preHandler: [authMiddleware, requireGrant('conversation', 'access')],
  }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (request.mcpProvenance) return reply.code(404).send({ error: 'Tệp không có sẵn.' });
    const { id, slot } = request.params;
    const orgId = request.user.orgId;
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || !/^\d{1,2}$/.test(slot)) {
      return reply.code(400).send({ error: 'Tệp không hợp lệ.' });
    }
    const authorizedMessage = async () => {
      const context = await buildPrivacyContext(request);
      return prisma.message.findFirst({
        where: { id, isDeleted: false, conversation: { orgId, deletedAt: null,
          zaloAccount: visibleZaloContentWhere(request.user.id, context.privacyUnlocked) } },
        select: { conversation: { select: { zaloAccountId: true } } },
      });
    };
    const message = await authorizedMessage();
    if (!message) return reply.code(404).send({ error: 'Tệp không có sẵn.' });
    const object = await historyMediaObject({ orgId, accountId: message.conversation.zaloAccountId }, id, Number(slot));
    if (!object || !Number.isSafeInteger(object.size) || object.size < 1) return reply.code(404).send({ error: 'Tệp không có sẵn.' });
    const total = object.size;
    const range = request.headers.range;
    let start = 0;
    let end = total - 1;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || (!match[1] && !match[2])) return reply.code(416).header('Content-Range', `bytes */${total}`).send();
      start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
      end = match[1] && match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= total) {
        return reply.code(416).header('Content-Range', `bytes */${total}`).send();
      }
    }
    const bytes = await readHistoryMediaBytes(object.key, start, end);
    const current = await authorizedMessage();
    if (!bytes || current?.conversation.zaloAccountId !== message.conversation.zaloAccountId) {
      return reply.code(404).send({ error: 'Tệp không có sẵn.' });
    }
    reply.type(object.mime || 'application/octet-stream');
    if (!/^(image|audio|video)\//.test(object.mime)) reply.header('Content-Disposition', 'attachment');
    reply.header('Accept-Ranges', 'bytes');
    if (range) return reply.code(206).header('Content-Range', `bytes ${start}-${end}/${total}`).send(bytes);
    return reply.send(bytes);
  });
}
