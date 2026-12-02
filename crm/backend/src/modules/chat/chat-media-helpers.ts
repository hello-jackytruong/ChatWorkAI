/**
 * chat-media-helpers.ts — tiện ích tải media (URL → file tmp) + extract msgId,
 * dùng chung cho forward-media (chat-operations-routes) VÀ gửi Khối vào hội thoại
 * (chat-routes /send-block).
 *
 * 2026-06-07 — tách từ chat-operations-routes.ts (vốn private) để endpoint send-block
 * tái dùng đúng đường media đã được chứng minh: tải URL về tmp rồi đưa LOCAL PATH cho
 * zca-js (api.sendMessage attachments cần path, KHÔNG nhận URL).
 */
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { uploadBuffer } from '../../shared/storage/minio-client.js';
import type { MediaOwner } from '../../shared/storage/media-owner.js';
import { config } from '../../config/index.js';

/** Extract zaloMsgId từ nhiều shape trả về của zca-js (text/media/forward). */
export function extractZaloMsgId(result: unknown): string {
  const sr = result as {
    msgId?: string | number;
    data?: { msgId?: string | number };
    message?: { msgId?: string | number } | null;
    attachment?: Array<{ msgId?: string | number }>;
  } | null;
  const raw = sr?.message?.msgId ?? sr?.attachment?.[0]?.msgId ?? sr?.data?.msgId ?? sr?.msgId ?? '';
  return String(raw || '');
}

function sameOrigin(a: string, b: string): boolean {
  try {
    const au = new URL(a);
    const bu = new URL(b);
    return au.protocol === bu.protocol && au.host === bu.host;
  } catch {
    return false;
  }
}

/**
 * Trả các URL ứng viên để tải media: ưu tiên URL gốc, kèm fallback dịch s3PublicUrl
 * → s3Endpoint (khi bucket nội bộ không expose public host).
 */
export function candidateDownloadUrls(url: string): string[] {
  const candidates = [url];
  try {
    if (sameOrigin(url, config.s3PublicUrl)) {
      const publicUrl = new URL(config.s3PublicUrl);
      const endpoint = new URL(config.s3Endpoint);
      const original = new URL(url);
      original.protocol = endpoint.protocol;
      original.host = endpoint.host;
      const publicPath = publicUrl.pathname.replace(/\/$/, '');
      if (publicPath && original.pathname.startsWith(publicPath)) {
        original.pathname = original.pathname.slice(publicPath.length) || '/';
      }
      candidates.push(original.toString());
    }
  } catch {
    // keep original only
  }
  return [...new Set(candidates)];
}

// Ký tự bị cấm trong tên file Windows/đường dẫn: \ / : * ? " < > |
const ILLEGAL_FILENAME_CHARS = /[\\/:*?"<>|]+/g;
// Ký tự điều khiển 0x00–0x1f (dựng từ codepoint để source chỉ chứa ASCII in được —
// tránh nhúng byte điều khiển thô vào file gây hỏng khi tool khác lưu lại).
const CONTROL_CHARS = new RegExp('[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + ']+', 'g');

function sanitizeFileName(value?: string): string | undefined {
  // GIỮ chữ Unicode (tiếng Việt có dấu) + dấu cách + gạch ngang + (). KHÔNG dùng \w (chỉ ASCII)
  // vì \w biến "BẢNG VẬT LIỆU.pdf" → "B_NG V_T LI_U.pdf" (khách nhận file thấy tên xấu).
  // Chỉ thay ký tự CẤM trong tên file + ký tự điều khiển. Đuôi (.) luôn giữ.
  const cleaned = value
    ?.replace(ILLEGAL_FILENAME_CHARS, '_')
    .replace(CONTROL_CHARS, '')
    .replace(/^\.+/, '')
    .trim();
  return cleaned || undefined;
}

function extensionForContentType(contentType: string): string {
  switch (contentType) {
    case 'image': return '.jpg';
    case 'video': return '.mp4';
    case 'voice':
    case 'audio': return '.mp3';
    default: return '';
  }
}

export function filenameFromUrl(url: string, contentType: string, fallback?: string): string {
  const cleanFallback = sanitizeFileName(fallback);
  if (cleanFallback) return cleanFallback;
  try {
    const name = new URL(url).pathname.split('/').filter(Boolean).pop();
    const cleanName = sanitizeFileName(name ? decodeURIComponent(name) : undefined);
    if (cleanName) return cleanName;
  } catch {
    // fall through
  }
  return `forward-${contentType}${extensionForContentType(contentType)}`;
}

function isForwardMediaUrl(url: string): boolean {
  try {
    const target = new URL(url);
    if (target.username || target.password) return false;
    const mirrors = [config.s3PublicUrl, config.s3Endpoint, config.localPublicUrl];
    if (mirrors.some((value) => {
      if (!sameOrigin(url, value)) return false;
      const prefix = new URL(value).pathname.replace(/\/$/, '');
      return !prefix || target.pathname.startsWith(prefix + '/');
    })) return ['https:', 'http:'].includes(target.protocol);
    return target.protocol === 'https:' && !target.port
      && ['zdn.vn', 'zaloapp.com', 'zalocontent.com'].some(host => target.hostname.endsWith('.' + host));
  } catch {
    return false;
  }
}

type DownloadedMedia = { buffer: Buffer; mimeType: string; url: string };
type MediaReference = { url: string; filename?: string; mimeType?: string };

async function readMediaBytes(response: Response, maxBytes: number | undefined) {
  if (maxBytes === undefined) return Buffer.from(await response.arrayBuffer());
  if (!response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Media exceeds the permitted size.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('Media exceeds the permitted size.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function fetchMedia(url: string, trustedForwardSources = false, maxBytes?: number): Promise<DownloadedMedia> {
  const candidates = candidateDownloadUrls(url);
  const sources = trustedForwardSources ? candidates.filter(isForwardMediaUrl) : candidates;
  if (!sources.length) throw new Error('Forwarded media must come from Zalo or CRM storage.');
  let lastError: unknown;
  for (const source of sources) {
    try {
      const response = await fetch(source, {
        signal: AbortSignal.timeout(30_000),
        ...(trustedForwardSources ? { redirect: 'error' as const } : {}),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = await readMediaBytes(response, maxBytes);
      if (!buffer.length) throw new Error('empty response');
      return { buffer, mimeType: response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream', url: source };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`Không tải được file media để gửi: ${(lastError as Error)?.message ?? String(lastError)}`);
}

async function writeTempMedia(media: DownloadedMedia, filename: string) {
  const dir = await mkdtemp(path.join(tmpdir(), 'zalocrm-forward-'));
  const filePath = path.join(dir, filename);
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await writeFile(filePath, media.buffer);
    return { path: filePath, mimeType: media.mimeType, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export async function downloadMediaToTemp(
  media: MediaReference, kind: string, options: { trustedForwardSources?: boolean; maxBytes?: number } = {},
) {
  const downloaded = await fetchMedia(media.url, options.trustedForwardSources, options.maxBytes);
  return writeTempMedia(downloaded, filenameFromUrl(downloaded.url, kind, media.filename));
}

// URLs in blocks and forwards can serve arbitrary documents. Allow ordinary media
// and office/archive suffixes in the public copy; keep the SDK's original send name.
function archiveForChat(owner: MediaOwner, bytes: Buffer, mime: string, name: string) {
  const safeSuffix = /\.(?:jpe?g|png|gif|webp|mp[34]|m4[av]|mov|webm|ogg|wav|aac|pdf|docx?|xlsx?|pptx?|csv|txt|zip|gz|rar|tar|7z)$/i.test(name);
  const inlineMedia = /^(?:image\/(?:jpeg|png|gif|webp)|video\/(?:mp4|quicktime|webm)|audio\/(?:mpeg|mp4|ogg|aac|wav)|application\/pdf)$/.test(mime);
  return uploadBuffer(owner, bytes, inlineMedia ? mime : 'application/octet-stream', safeSuffix ? name : 'file.bin');
}

/** A multi-target forward reuses one temporary file for every recipient. */
export async function archiveDownloadedMedia(
  file: { path: string; mimeType: string }, owner: MediaOwner, mimeType?: string,
) {
  return archiveForChat(owner, await readFile(file.path), mimeType || file.mimeType, path.basename(file.path));
}

/** Store the sent bytes under the destination owner before dispatching to Zalo. */
export async function downloadChatMedia(media: MediaReference, kind: string, owner: MediaOwner) {
  const downloaded = await fetchMedia(media.url);
  const name = filenameFromUrl(downloaded.url, kind, media.filename);
  const stored = await archiveForChat(owner, downloaded.buffer, media.mimeType || downloaded.mimeType, name);
  return { ...await writeTempMedia(downloaded, name), stored };
}

/** A missing or expired preview must still allow the client to play the video. */
export async function archiveVideoThumbnail(url: unknown, owner: MediaOwner): Promise<string | undefined> {
  if (typeof url !== 'string' || !isForwardMediaUrl(url)) return;
  try {
    const media = await fetchMedia(url, true);
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(media.mimeType)) return;
    return (await uploadBuffer(owner, media.buffer, media.mimeType)).url;
  } catch {
    return undefined;
  }
}
