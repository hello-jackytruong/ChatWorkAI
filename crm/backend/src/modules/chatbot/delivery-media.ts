import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { safeMediaFilename, validMediaSignature } from './catalog/media-object.js';

export type MediaAction = 'image_album' | 'file';
export const isMediaAction = (type: string): type is MediaAction => type === 'image_album' || type === 'file';

export type MediaObject = {
  kind: 'image' | 'file';
  filename: string;
  mimeType: string;
  sizeBytes: number;
  minioKey: string;
  contentHash: string;
};

export type MediaReceipt = {
  source: 'sdk' | 'operator';
  attemptId: string;
  expected: number;
  textId: string | null;
  attachmentIds: string[];
  items: { remoteId: string; messageId?: string; index?: number }[];
  missingIndexes?: number[];
  missingEvidence?: { index: number; note: string }[];
};

export class MediaPreparationError extends Error {}

export type MediaReader = (item: MediaObject) => Promise<Buffer | NodeJS.ReadableStream | null>;
const hostTag = createHash('sha256').update(hostname()).digest('hex').slice(0, 12);
const tempPrefix = `zalocrm-chatbot-${hostTag}-`;
let reaping: Promise<void> | undefined;

function cleanDeadProcesses() {
  return reaping ??= (async () => {
    for (const entry of await readdir(tmpdir(), { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(tempPrefix)) continue;
      const pid = Number(entry.name.slice(tempPrefix.length).split('-')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH')
          await rm(join(tmpdir(), entry.name), { recursive: true, force: true });
      }
    }
  })().catch(() => {});
}

export async function prepareMedia(
  type: MediaAction,
  assets: MediaObject[],
  read: MediaReader,
) {
  const kind = type === 'file' ? 'file' : 'image';
  const maxBytes = (type === 'file' ? 500 : 60) * 1024 * 1024;
  if (!assets.length || assets.length > 4 || (type === 'file' && assets.length !== 1) ||
      assets.reduce((total, item) => total + item.sizeBytes, 0) > maxBytes)
    throw new MediaPreparationError('media_object_invalid');
  for (const asset of assets) {
    if (asset.kind !== kind || !asset.minioKey || Buffer.byteLength(asset.filename) > 255 ||
        safeMediaFilename(asset, asset.filename, asset.filename) !== asset.filename)
      throw new MediaPreparationError('media_object_invalid');
  }
  await cleanDeadProcesses();
  const dir = await mkdtemp(join(tmpdir(), `${tempPrefix}${process.pid}-`));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const paths: string[] = [];
  try {
    for (const [index, asset] of assets.entries()) {
      const folder = join(dir, String(index));
      await mkdir(folder, { mode: 0o700 });
      const target = join(folder, asset.filename);
      const data = await read(asset);
      if (!data) throw new MediaPreparationError('media_object_unavailable');
      const hash = createHash('sha256');
      let size = 0, prefix: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      const validation = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          if (size > asset.sizeBytes) return done(new MediaPreparationError('media_object_invalid'));
          if (prefix.length < 16) prefix = Buffer.concat([prefix, chunk.subarray(0, 16 - prefix.length)]);
          hash.update(chunk);
          done(null, chunk);
        },
        flush(done) {
          done(size === asset.sizeBytes && hash.digest('hex') === asset.contentHash && validMediaSignature(asset.mimeType, prefix)
            ? undefined : new MediaPreparationError('media_object_invalid'));
        },
      });
      await pipeline(Buffer.isBuffer(data) ? Readable.from([data]) : data, validation, createWriteStream(target, { mode: 0o600 }));
      paths.push(target);
    }
    return { paths, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function sendMedia(session: object, paths: string[], thread: string, group: boolean) {
  const api = session as {
    sendMessage: (payload: { msg: string; attachments: string[] }, thread: string, type: 0 | 1) => Promise<unknown>;
  };
  return api.sendMessage({ msg: '', attachments: paths }, thread, group ? 1 : 0);
}

function remoteId(row: unknown) {
  const raw = (row as { msgId?: unknown } | null)?.msgId;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return String(raw);
  return typeof raw === 'string' && raw.length <= 128 && raw.trim() === raw && raw.length ? raw : null;
}

export function normalizeMediaReceipt(attemptId: string, expected: number, response: unknown): MediaReceipt {
  const result = response as { message?: unknown; attachment?: unknown } | null;
  const textId = remoteId(result?.message);
  const attachments = Array.isArray(result?.attachment) ? result.attachment : [];
  const attachmentIds = [...new Set(attachments.map(remoteId).filter(id => id !== null))];
  // SDK indices do not establish a correspondence to individual catalog items in an album.
  const items = attachments.length > expected ? [] : attachmentIds
    .filter(id => id !== textId)
    .map(id => ({ remoteId: id, ...(expected === 1 ? { index: 0 } : {}) }));
  return { source: 'sdk', attemptId, expected, textId, attachmentIds, items };
}

export function confirmedManualMedia(response: unknown, expected: number) {
  return normalizeMediaReceipt('', expected, response).items.length === expected;
}
