import type { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import type { Db } from './store.js';

/** Catalog reads also work before any chatbot table exists. Recheck to pick up migrations online. */
export async function chatbotSchemaReady(db: Pick<Db, '$queryRaw'> = prisma): Promise<boolean> {
  const [schema] = await db.$queryRaw<{ ready: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_attribute
      WHERE attrelid=to_regclass('chatbot_deliveries') AND attname='approval_session_id' AND NOT attisdropped)
      AND EXISTS (SELECT 1 FROM pg_attribute
      WHERE attrelid=to_regclass('chatbot_assistance') AND attname='assistant_revision_id' AND NOT attisdropped)
      AND (SELECT count(*)=7 FROM pg_attribute WHERE attrelid=to_regclass('chatbot_deliveries')
        AND attname IN ('position','action_type','reaction_kind','target_message_id','reaction_actor_uid','reaction_receipt','attempt_started_at') AND NOT attisdropped)
      AND EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('chatbot_deliveries')
        AND contype='u' AND (SELECT array_agg(a.attname::text ORDER BY cols.ord) FROM unnest(conkey) WITH ORDINALITY cols(attnum,ord)
          JOIN pg_attribute a ON a.attrelid=conrelid AND a.attnum=cols.attnum)=ARRAY['org_id','run_id','kind','position'])
      AND (SELECT count(*)=2 FROM pg_attribute WHERE attrelid=to_regclass('chatbot_drafts')
        AND attname IN ('original_plan','edited_plan') AND NOT attisdropped)
      AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('chatbot_runs') AND attname='reply_plan' AND NOT attisdropped)
      AND (SELECT count(*)=5 FROM pg_attribute WHERE attrelid=to_regclass('chatbot_deliveries')
        AND attname IN ('media_payload','media_receipt','call_started_at','recovery_of','recovery_index') AND NOT attisdropped)
      AND to_regclass('chatbot_media_publications') IS NOT NULL AND to_regclass('chatbot_media_publication_items') IS NOT NULL
      AND to_regclass('chatbot_quota_limits') IS NOT NULL AND to_regclass('chatbot_quota') IS NOT NULL
      AND to_regclass('chatbot_conversation_aliases') IS NOT NULL AND EXISTS (
        SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('chatbot_document_versions')
          AND attname='source_url' AND NOT attisdropped) AS ready`;
  return schema.ready;
}

/** An older CRM can serve the inbox while the additive assistant migrations are pending. */
export async function requireChatbotSchema(request: FastifyRequest, reply: FastifyReply) {
  if (await chatbotSchemaReady()) return;
  reply.header('Cache-Control', 'private, no-store');
  const path = request.routeOptions.url;
  if (request.method === 'GET' && path === '/api/v1/chatbot/threads/:id/control')
    return reply.send({
      mode: 'human',
      override: null,
      enabled: false,
      epoch: 0,
      holdUntil: null,
      botId: null,
    });
  if (request.method === 'GET' && path === '/api/v1/chatbot/threads/:id/drafts')
    return reply.send({ drafts: [] });
  return reply
    .code(503)
    .send({
      code: 'CHATBOT_MIGRATION_REQUIRED',
      error:
        'Cơ sở dữ liệu đang chờ nâng cấp cho Trợ lý. Quản trị viên cần áp dụng migration của bản đang chạy.',
    });
}
