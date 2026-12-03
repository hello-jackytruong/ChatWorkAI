import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import { getObjectStream } from '../../../shared/storage/minio-client.js';
import { isSafeObjectKey } from '../../../shared/storage/types.js';

const images: Record<string, string[]> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/gif': ['.gif'],
  'image/webp': ['.webp'],
};
const files: Record<string, string[]> = {
  'application/pdf': ['.pdf'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
  'application/vnd.ms-excel': ['.xls'],
  'text/csv': ['.csv'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
  'application/msword': ['.doc'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['.pptx'],
  'application/vnd.ms-powerpoint': ['.ppt'],
  'application/zip': ['.zip'],
  'application/x-zip-compressed': ['.zip'],
};

type Metadata = { kind: 'image' | 'file'; mimeType: string; sizeBytes: number; contentHash: string };
export type MediaObject = Metadata & { minioKey: string };

export function safeMediaFilename(meta: Metadata, name: string, originalFilename: string | null) {
  const extensions = (meta.kind === 'image' ? images : files)[meta.mimeType];
  const maxSize = (meta.kind === 'image' ? 15 : 500) * 1024 * 1024;
  if (!extensions || !Number.isInteger(meta.sizeBytes) || meta.sizeBytes <= 0 || meta.sizeBytes > maxSize ||
    !/^[0-9a-f]{64}$/.test(meta.contentHash)) return null;
  const original = originalFilename || name || 'media';
  const basename = original.replace(/[\\/\x00-\x1f\x7f]/g, '_').trim();
  const ext = extname(basename).toLowerCase();
  // CRM can transcode an image while keeping the original upload name.
  if (meta.kind === 'file' && ext && !extensions.includes(ext)) return null;
  const stem = (ext ? basename.slice(0, -ext.length) : basename).slice(0, 160);
  return (stem || 'media') + (extensions.includes(ext) ? ext : extensions[0]);
}

export function validMediaSignature(mime: string, prefix: Buffer) {
  const ascii = (start: number, length: number) => prefix.toString('ascii', start, start + length);
  const hex = (length: number) => prefix.subarray(0, length).toString('hex');
  switch (mime) {
    case 'image/jpeg': return hex(3) === 'ffd8ff';
    case 'image/png': return hex(8) === '89504e470d0a1a0a';
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(ascii(0, 6));
    case 'image/webp': return ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP';
    case 'application/pdf': return ascii(0, 5) === '%PDF-';
    case 'text/csv': return !prefix.includes(0);
    case 'application/msword':
    case 'application/vnd.ms-powerpoint':
    case 'application/vnd.ms-excel': return hex(8) === 'd0cf11e0a1b11ae1';
    default: return ['504b0304', '504b0506'].includes(hex(4));
  }
}

/** Use the library's resolved key and verify the content, including when the key has moved. */
async function verifyMediaObject(item: MediaObject, buffer: boolean) {
  if (!isSafeObjectKey(item.minioKey)) return null;
  let stream: Readable | undefined;
  try {
    const object = await getObjectStream(item.minioKey);
    if (!object) return null;
    stream = Readable.from(object as Readable);
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    let size = 0;
    let prefix: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > item.sizeBytes) return null;
      if (prefix.length < 16) prefix = Buffer.concat([prefix, bytes.subarray(0, 16 - prefix.length)]);
      hash.update(bytes);
      if (buffer) chunks.push(bytes);
    }
    if (size !== item.sizeBytes || hash.digest('hex') !== item.contentHash || !validMediaSignature(item.mimeType, prefix)) return null;
    return buffer ? Buffer.concat(chunks, size) : Buffer.alloc(0);
  } catch {
    return null;
  } finally {
    stream?.destroy();
  }
}

export const readPublishedMediaObject = (item: MediaObject) => verifyMediaObject(item, true);
export const verifyPublishedMediaObject = async (item: MediaObject) => !!await verifyMediaObject(item, false);
