import { runSystemQuery } from '../../shared/tenant/tenant-context.js';
import { createHash, hkdfSync, randomUUID } from 'node:crypto';
import { request } from 'node:https';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { config, envValue } from '../../config/index.js';
import { decrypt, encrypt } from '../../shared/crypto/aes-gcm.js';
import { tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import { claimHistoryWriter } from './zalo-history-repository.js';
import { lookupPublicAddress, validatePublicHttpsUrl } from '../../shared/utils/public-https-post.js';

type State = 'pending' | 'retryable' | 'unavailable' | 'expired' | 'ready';
type Entry = { slot: number; name?: string; state: State };
type MediaDescriptor = { display: { caption?: string; historyMedia: Entry[] }; sources: { slot: number; url: string }[] };
type Scope = { orgId: string; accountId: string };
const kinds = new Set(['image', 'gif', 'video', 'file', 'voice', 'audio', 'sticker']);
const originals = ['hdUrl', 'href', 'normalUrl', 'fileUrl', 'url', 'rawUrl', 'hd'];
const maxBytes = 24 * 1024 * 1024;

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
function parse(content: string) {
  try { return record(JSON.parse(content)); } catch { return { url: content }; }
}
function clipped(value: unknown, length: number) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f]/g, '').trim().slice(0, length) || undefined : undefined;
}
export function historyMediaUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const url = validatePublicHttpsUrl(value);
    return /\.(?:zalo\.me|zadn\.vn|zdn\.vn|dlfl\.vn|zaloapp\.com)$/.test(url.hostname) ? url : null;
  } catch { return null; }
}

export function extractHistoryMedia(kind: string, content: string): MediaDescriptor | null {
  if (!kinds.has(kind)) return null;
  const body = parse(content);
  const items = Array.isArray(body.images) && body.images.length ? body.images.slice(0, 100) : [body];
  const sources: MediaDescriptor['sources'] = [];
  const historyMedia = items.map((item, slot): Entry => {
    const fields = typeof item === 'string' ? { url: item } : record(item);
    const params = typeof fields.params === 'string' ? parse(fields.params) : record(fields.params);
    const url = originals.map(key => historyMediaUrl(fields[key] ?? params[key])).find(Boolean);
    if (url) sources.push({ slot, url: url.toString() });
    return { slot, name: clipped(fields.name ?? fields.title ?? fields.fileName, 240), state: url ? 'pending' : 'unavailable' };
  });
  return { display: { caption: clipped(body.caption ?? body.description, 4000), historyMedia }, sources };
}

export function historyMediaFailure(status: number): State {
  if ([401, 403, 404, 408, 410, 425, 429].includes(status) || status >= 500) return 'retryable';
  return 'unavailable';
}

function privateTarget() {
  const root = envValue('ZALO_HISTORY_MEDIA_PRIVATE_DIR') || '/var/lib/zalo-crm/history-media';
  const bucket = envValue('ZALO_HISTORY_MEDIA_PRIVATE_BUCKET');
  if (config.storageDriver === 'r2') return bucket && bucket !== config.s3Bucket ? { bucket } : null;
  if (!root || !isAbsolute(root)) return null;
  const real = (path: string) => {
    try { return realpathSync(path); } catch { return null; }
  };
  const target = real(root);
  if (!target) return null;
  const staticRoot = fileURLToPath(new URL('../../../static', import.meta.url));
  for (const publicDirectory of [config.uploadDir, staticRoot]) {
    const publicRoot = real(publicDirectory) ?? resolve(publicDirectory);
    const isOutside = (parent: string, child: string) => relative(parent, child).startsWith('..' + sep);
    if (!isOutside(publicRoot, target) || !isOutside(target, publicRoot)) return null;
  }
  return { root: target };
}
export function isHistoryMediaEnabled() {
  return envValue('ZALO_HISTORY_MEDIA_ENABLED') !== '0' && !!privateTarget() && canStageHistoryMedia();
}

const r2 = new S3Client({
  region: config.s3Region, endpoint: config.s3Endpoint, forcePathStyle: true,
  credentials: { accessKeyId: config.s3AccessKey, secretAccessKey: config.s3SecretKey },
});
function urlKey() { return envValue('ZALO_HISTORY_MEDIA_URL_KEY'); }
function fallbackUrlKey() {
  const secret = envValue('ENCRYPTION_KEY');
  return secret && secret.length >= 32
    ? Buffer.from(hkdfSync('sha256', secret, '', 'zalo-history-media:provider-url', 32)).toString('hex')
    : undefined;
}
export function canStageHistoryMedia() {
  return /^[0-9a-f]{64}$/i.test(urlKey() ?? '') || !!fallbackUrlKey();
}
function encryptMediaUrl(url: string) {
  const key = urlKey();
  if (key && /^[0-9a-f]{64}$/i.test(key)) return encrypt(url, key);
  const fallback = fallbackUrlKey();
  return fallback ? 'derived:' + encrypt(url, fallback) : null;
}
function decryptMediaUrl(url: string) {
  if (!url.startsWith('derived:')) return decrypt(url, urlKey());
  const fallback = fallbackUrlKey();
  if (!fallback) throw new Error('History media key unavailable');
  return decrypt(url.slice('derived:'.length), fallback);
}
function storageKey(scope: Scope, messageId: string, slot: number) {
  const id = createHash('sha256').update(JSON.stringify([scope.orgId, scope.accountId, messageId, slot, randomUUID()])).digest('hex');
  return id.slice(0, 2) + '/' + id;
}

async function storeBytes(key: string, buffer: Buffer, mime: string) {
  const target = privateTarget();
  if (!target) throw new Error('History media storage unavailable');
  if (target.bucket) {
    await r2.send(new PutObjectCommand({ Bucket: target.bucket, Key: key, Body: buffer,
      ContentType: mime, CacheControl: 'private, no-store' }));
  } else if (target.root) {
    const path = resolve(target.root, key);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = path + '.' + randomUUID();
    try {
      await writeFile(temporary, buffer, { mode: 0o600 });
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }
}

async function deleteHistoryBytes(key: string) {
  const target = privateTarget();
  if (!target || !/^[a-f0-9]{2}\/[a-f0-9]{64}$/.test(key)) return;
  if (target.bucket) await r2.send(new DeleteObjectCommand({ Bucket: target.bucket, Key: key }));
  else if (target.root) await rm(resolve(target.root, key), { force: true });
}

export async function readHistoryMediaBytes(key: string, start: number, end: number) {
  const target = privateTarget();
  const size = end - start + 1;
  if (!target || !/^[a-f0-9]{2}\/[a-f0-9]{64}$/.test(key) || start < 0 || end >= maxBytes || size < 1) return null;
  try {
    if (target.bucket) {
      const object = await r2.send(new GetObjectCommand({ Bucket: target.bucket, Key: key, Range: `bytes=${start}-${end}` }));
      if (!object.Body || object.ContentLength !== size) return null;
      return Buffer.from(await object.Body.transformToByteArray());
    }
    if (target.root) {
      const file = await open(resolve(target.root, key), 'r');
      try {
        const buffer = Buffer.alloc(size);
        const { bytesRead } = await file.read(buffer, 0, size, start);
        if (bytesRead === size) return buffer;
      } finally { await file.close(); }
    }
  } catch { /* A missing object is rendered as unavailable. */ }
  return null;
}

export async function stageHistoryMedia(tx: TxClient, scope: Scope, messageId: string, kind: string, media: MediaDescriptor) {
  for (const entry of media.display.historyMedia) {
    const url = media.sources.find(source => source.slot === entry.slot)?.url;
    await tx.$executeRaw`
      INSERT INTO zalo_history_media (org_id, account_id, message_id, slot, source_ciphertext, status, kind, name)
      VALUES (${scope.orgId}, ${scope.accountId}, ${messageId}, ${entry.slot},
        ${url ? encryptMediaUrl(url) : null}, ${entry.state}, ${kind}, ${entry.name ?? null})
      ON CONFLICT (message_id, slot) DO UPDATE SET source_ciphertext = EXCLUDED.source_ciphertext,
        status = 'pending', name = coalesce(EXCLUDED.name, zalo_history_media.name)
      WHERE zalo_history_media.org_id = EXCLUDED.org_id AND zalo_history_media.account_id = EXCLUDED.account_id
        AND zalo_history_media.status IN ('retryable','unavailable','expired') AND EXCLUDED.source_ciphertext IS NOT NULL
    `;
  }
}

type Download = { bytes: Buffer; mime: string } | { state: State };
function detectMime(bytes: Buffer) {
  const text = bytes.subarray(0, 16).toString('latin1');
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (text.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (text.startsWith('GIF87a') || text.startsWith('GIF89a')) return 'image/gif';
  if (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP') return 'image/webp';
  if (text.slice(4, 8) === 'ftyp') return /M4A|M4B/.test(text.slice(8)) ? 'audio/mp4' : 'video/mp4';
  if (text.startsWith('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (text.startsWith('OggS')) return 'audio/ogg';
  if (text.startsWith('%PDF-')) return 'application/pdf';
  return 'application/octet-stream';
}

async function downloadMedia(source: string): Promise<Download> {
  const url = historyMediaUrl(source);
  if (!url) return { state: 'unavailable' };
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = request(url, {
      method: 'GET', agent: false, family: 4, lookup: lookupPublicAddress, signal: AbortSignal.timeout(12_000),
      headers: { 'Accept-Encoding': 'identity' },
    }, resolve);
    req.on('error', reject);
    req.end();
  });
  try {
    if (response.statusCode !== 200) return { state: historyMediaFailure(response.statusCode ?? 0) };
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') return { state: 'unavailable' };
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxBytes) return { state: 'unavailable' };
      chunks.push(chunk);
    }
    if (size === 0) return { state: 'retryable' };
    const bytes = Buffer.concat(chunks, size);
    return { bytes, mime: detectMime(bytes) };
  } finally { response.destroy(); }
}

type QueuedEntry = { messageId: string; slot: number; source: string };
export async function persistAccountHistoryMedia(scope: Scope, checkpoint: () => Promise<void>, progress: (counts: Record<string, number>) => Promise<void>, lease: () => Promise<void>) {
  if (!isHistoryMediaEnabled()) return {};
  const write = await claimHistoryWriter(scope, lease);
  const visited = new Set<string>();
  const counts: Record<string, number> = {};
  const stopAt = Date.now() + 5 * 60_000;
  while (Date.now() < stopAt) {
    await checkpoint();
    // Work in small batches and yield to the ordinary live listener between batches.
    const items = await tenantTransaction(tx => tx.$queryRaw<QueuedEntry[]>`
      SELECT q.message_id AS "messageId", q.slot, q.source_ciphertext AS source
      FROM zalo_history_media q JOIN messages m ON m.id = q.message_id
      JOIN conversations c ON c.id = m.conversation_id
      WHERE q.org_id = ${scope.orgId} AND q.account_id = ${scope.accountId} AND q.status IN ('pending','retryable')
        AND q.source_ciphertext IS NOT NULL AND NOT m.is_deleted AND c.deleted_at IS NULL
        AND NOT ((q.message_id || ':' || q.slot::text) = ANY(${[...visited]}::text[]))
      ORDER BY q.created_at, q.message_id, q.slot LIMIT 3
    `);
    if (!items.length) break;
    await Promise.all(items.map(async item => {
      visited.add(item.messageId + ':' + item.slot);
      let downloaded: Download;
      try { downloaded = await downloadMedia(decryptMediaUrl(item.source)); }
      catch { downloaded = { state: 'retryable' }; }
      await checkpoint();
      let state: State = 'ready';
      let key: string | null = null;
      let size: number | null = null;
      let mime: string | null = null;
      if ('state' in downloaded) state = downloaded.state;
      else {
        key = storageKey(scope, item.messageId, item.slot);
        size = downloaded.bytes.length;
        mime = downloaded.mime;
        try { await storeBytes(key, downloaded.bytes, mime); }
        catch { state = 'retryable'; key = null; }
      }
      let saved = 0;
      try {
        await checkpoint();
        saved = await write(tx => tx.$executeRaw`
          UPDATE zalo_history_media q SET status = ${state}, storage_key = ${key}, size_bytes = ${size}, mime_type = ${mime},
            source_ciphertext = CASE WHEN ${state} = 'retryable' THEN q.source_ciphertext ELSE NULL END
          FROM messages m, conversations c
          WHERE q.org_id = ${scope.orgId} AND q.account_id = ${scope.accountId} AND q.message_id = ${item.messageId} AND q.slot = ${item.slot}
            AND q.status IN ('pending','retryable') AND m.id = q.message_id AND NOT m.is_deleted
            AND c.id = m.conversation_id AND c.deleted_at IS NULL
        `);
      } finally {
        if (!saved && key) await deleteHistoryBytes(key).catch(() => {});
      }
      if (saved) counts[state] = (counts[state] ?? 0) + saved;
    }));
    await progress(counts);
  }
  const rows = await tenantTransaction(tx => tx.$queryRaw<{ status: State; count: number }[]>`
    SELECT q.status, count(*)::int AS count FROM zalo_history_media q
      JOIN messages m ON m.id = q.message_id JOIN conversations c ON c.id = m.conversation_id
    WHERE q.org_id = ${scope.orgId} AND q.account_id = ${scope.accountId}
      AND NOT m.is_deleted AND c.deleted_at IS NULL GROUP BY q.status
  `);
  return Object.fromEntries(rows.map(({ status, count }) => [status, count])) as Record<string, number>;
}

type MediaStatus = { messageId: string; slot: number; state: State; name: string | null; size: number | null; mime: string | null };
export async function historyMediaStatuses(scope: Scope, messageIds: string[]) {
  if (!messageIds.length) return [];
  return tenantTransaction(tx => tx.$queryRaw<MediaStatus[]>`
    SELECT message_id AS "messageId", slot, status AS state, name, size_bytes AS size, mime_type AS mime
    FROM zalo_history_media WHERE org_id = ${scope.orgId} AND account_id = ${scope.accountId}
      AND message_id = ANY(${messageIds}::text[]) ORDER BY message_id, slot
  `);
}

export async function historyMediaObject(scope: Scope, messageId: string, slot: number) {
  const [object] = await tenantTransaction(tx => tx.$queryRaw<{ key: string; mime: string; name: string | null; size: number }[]>`
    SELECT storage_key AS key, mime_type AS mime, name, size_bytes AS size FROM zalo_history_media
    WHERE org_id = ${scope.orgId} AND account_id = ${scope.accountId} AND message_id = ${messageId}
      AND slot = ${slot} AND status = 'ready' AND storage_key IS NOT NULL
  `);
  return object ?? null;
}

export async function cleanHistoryMediaObjects() {
  if (!privateTarget()) return;
  return runSystemQuery(async () => {
    const queued = await tenantTransaction(tx => tx.$queryRaw<{ key: string }[]>`
      SELECT storage_key AS key FROM zalo_history_media_deletes ORDER BY created_at, storage_key LIMIT 100
    `);
    for (const { key } of queued) {
      try {
        await deleteHistoryBytes(key);
        await tenantTransaction(tx => tx.$executeRaw`DELETE FROM zalo_history_media_deletes WHERE storage_key = ${key}`);
      } catch { /* Retry on the next sweep. */ }
    }
    await tenantTransaction(tx => tx.$executeRaw`
      UPDATE zalo_history_media SET source_ciphertext = NULL, status = 'unavailable'
      WHERE source_ciphertext IS NOT NULL AND created_at < now() - interval '30 days' AND status IN ('pending','retryable')
    `);
  });
}

type MediaIndexPage = { items: Array<{ group_id?: string; global_msg_id?: string | number; src_url?: string }>;
  isLimitPermission?: boolean; last_id?: string | number; has_more?: number };
type MediaIndexApi = { getConversationMedia?: (query: {
  groupId: string; mediaType: 'media' | 'file'; limit: number; lastId?: string;
}) => Promise<MediaIndexPage> };

export async function recoverHistoryMediaSources(
  scope: Scope, api: MediaIndexApi, checkpoint: () => Promise<void>, lease: () => Promise<void>,
) {
  if (!isHistoryMediaEnabled() || !api.getConversationMedia) return;
  const targets = await tenantTransaction(tx => tx.$queryRaw<{
    groupId: string; zaloId: string; messageId: string; kind: string;
  }[]>`
    SELECT c.external_thread_id AS "groupId", m.zalo_msg_id AS "zaloId", m.id AS "messageId", q.kind
      FROM zalo_history_media q JOIN messages m ON m.id = q.message_id
      JOIN conversations c ON c.id = m.conversation_id
    WHERE q.org_id = ${scope.orgId} AND q.account_id = ${scope.accountId} AND q.slot = 0
      AND q.status IN ('unavailable','retryable') AND NOT m.is_deleted AND c.deleted_at IS NULL
      AND c."threadType" = 'group' AND c.external_thread_id IS NOT NULL AND m.zalo_msg_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM zalo_history_media other WHERE other.message_id = q.message_id AND other.slot > 0)
    ORDER BY q.created_at, m.id LIMIT 1000
  `);
  const byGroup = new Map<string, typeof targets>();
  for (const item of targets) {
    const group = byGroup.get(item.groupId) ?? [];
    group.push(item);
    byGroup.set(item.groupId, group);
  }
  const write = await claimHistoryWriter(scope, lease);
  const deadline = Date.now() + 90_000;
  for (const [groupId, group] of byGroup) {
    for (const mediaType of ['media', 'file'] as const) {
      const missing = new Map(group.filter(row => (row.kind === 'file') === (mediaType === 'file')).map(item => [item.zaloId, item]));
      const cursors = new Set<string>();
      let cursor: string | undefined;
      while (missing.size && Date.now() < deadline) {
        await checkpoint();
        let index: MediaIndexPage;
        try { index = await api.getConversationMedia({ groupId, mediaType, limit: 50, lastId: cursor }); }
        catch { break; }
        if (index.isLimitPermission || !Array.isArray(index.items)) break;
        for (const candidate of index.items) {
          if (candidate.group_id !== undefined && String(candidate.group_id) !== groupId) continue;
          const id = candidate.global_msg_id;
          if (typeof id !== 'string' && !Number.isSafeInteger(id)) continue;
          const item = missing.get(String(id));
          const url = historyMediaUrl(candidate.src_url);
          if (!item || !url) continue;
          await checkpoint();
          await write(tx => tx.$executeRaw`
            UPDATE zalo_history_media q SET source_ciphertext = ${encryptMediaUrl(url.toString())}, status = 'pending'
              FROM messages m WHERE q.org_id = ${scope.orgId} AND q.account_id = ${scope.accountId}
                AND q.message_id = ${item.messageId} AND q.slot = 0 AND m.id = q.message_id AND NOT m.is_deleted
                AND q.status IN ('unavailable','retryable')
          `);
          missing.delete(String(id));
        }
        const next = index.last_id;
        if (index.has_more !== 1 || (typeof next !== 'string' && !Number.isSafeInteger(next))) break;
        cursor = String(next);
        if (!/^\d+$/.test(cursor) || cursors.has(cursor)) break;
        cursors.add(cursor);
      }
    }
  }
}
