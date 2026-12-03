import type { FastifyReply } from 'fastify';
import type { Viewer } from './scope.js';
import { check, found } from './db.js';
import { readPublishedMediaObject, resolvePublishedMedia, type MediaScope } from './media.js';
import type { ReplyMedia } from '../reply-behavior.js';

export function previewIndex(raw: unknown) {
  check(typeof raw === 'string' && /^[0-5]$/.test(raw), 'Không tìm thấy tư liệu.', 404);
  return Number(raw);
}

export async function sendMediaPreview(reply: FastifyReply, viewer: Viewer, scope: MediaScope, selected: ReplyMedia) {
  const source = found(await resolvePublishedMedia(scope, { revisionId: selected.version, assetId: selected.assetId }, { viewer }));
  check(source.originalHash === selected.hash, 'Không tìm thấy tư liệu.', 404);
  check(source.sizeBytes <= 20 * 1024 * 1024, 'Tệp vượt giới hạn xem trước.', 413);
  const bytes = found(await readPublishedMediaObject(source));
  const inline = /^image\/(?:jpeg|png|webp|gif)$/i.test(source.mimeType);
  reply.header('Cache-Control', 'private, no-store');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Content-Disposition', inline ? 'inline' : 'attachment');
  return reply.type(inline ? source.mimeType : 'application/octet-stream').send(bytes);
}
