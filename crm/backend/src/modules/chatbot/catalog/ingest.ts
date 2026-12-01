import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { assertSafeOutboundUrl } from '../../../shared/utils/ssrf-guard.js';
import { CatalogError, check } from './db.js';

export const maxBytes = 5 * 1024 * 1024;
export const maxChunks = 1500;
export type Chunk = { text: string; locator: Record<string, number | string> };
export const mimeByExtension: Record<string, string> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pdf': 'application/pdf',
};
export function format(name: string, mime?: string) {
  const expected = mimeByExtension[extname(name).toLowerCase()];
  check(
    expected &&
      (!mime ||
        mime === expected ||
        mime === 'application/octet-stream' ||
        (expected === 'text/markdown' && mime === 'text/plain')),
    'Định dạng không hỗ trợ hoặc loại MIME không khớp.',
  );
  return expected;
}
export function normalizeTerms(text: string) {
  return [
    ...new Set(
      (
        text
          .toLowerCase()
          .normalize('NFD')
          .replace(/\p{M}/gu, '')
          .replace(/đ/g, 'd')
          .match(/[\p{L}\d]+/gu) ?? []
      ).slice(0, 1000),
    ),
  ];
}
export function splitText(text: string, locator: Chunk['locator']) {
  const chars = Array.from(text.trim());
  const parts: Chunk[] = [];
  for (let p = 0; p < chars.length; p += 1200)
    parts.push({ text: chars.slice(p, p + 1200).join(''), locator });
  return parts;
}
export async function parseDocument(filename: string, data: Buffer): Promise<Chunk[]> {
  check(data.length > 0 && data.length <= maxBytes, 'Tệp vượt giới hạn 5 MiB hoặc trống.');
  const mime = format(filename);
  if (mime === 'text/markdown' || mime === 'text/plain') {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      throw new CatalogError(422, 'Tệp văn bản cần mã UTF-8.');
    }
    check(!/[\u0000-\u0008\u000b\u000e-\u001f]/.test(text), 'Tệp chứa dữ liệu nhị phân.');
    const chunks: Chunk[] = [];
    let heading = '',
      paragraph: string[] = [],
      start = 1;
    const flush = () => {
      chunks.push(...splitText(paragraph.join('\n'), { line: start, ...(heading && { heading }) }));
      paragraph = [];
    };
    for (const [i, line] of text.split(/\r?\n/).entries()) {
      const h = line.match(/^#{1,6}\s+(.+)/);
      if (h) {
        flush();
        heading = h[1].slice(0, 250);
        continue;
      }
      if (!line.trim()) {
        flush();
        continue;
      }
      if (!paragraph.length) start = i + 1;
      paragraph.push(line);
      check(chunks.length <= maxChunks, 'Tài liệu có quá nhiều đoạn.');
    }
    flush();
    check(chunks.length && chunks.length <= maxChunks, 'Tài liệu trống hoặc vượt giới hạn đoạn.');
    return chunks;
  }
  const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./parse-worker.' + ext, import.meta.url), {
      workerData: { data, kind: mime === 'application/pdf' ? 'pdf' : 'xlsx' },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 24 },
    });
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new CatalogError(422, 'Tệp quá phức tạp để phân tích.'));
    }, 20_000);
    worker.once('message', (msg: { chunks?: Chunk[]; error?: string }) => {
      clearTimeout(timer);
      if (msg.chunks?.length) resolve(msg.chunks);
      else reject(new CatalogError(422, msg.error ?? 'Không đọc được nội dung.'));
    });
    worker.once('error', () => {
      clearTimeout(timer);
      reject(new CatalogError(422, 'Không thể phân tích tệp.'));
    });
    worker.once('exit', (code) => {
      clearTimeout(timer);
      if (code) reject(new CatalogError(422, 'Không thể phân tích tệp.'));
    });
  });
}
export function googleSource(raw: string) {
  const url = assertSafeOutboundUrl(raw);
  check(
    url.hostname === 'docs.google.com' && !url.port && !url.username && !url.password,
    'Chỉ hỗ trợ Google Docs/Sheets công khai.',
  );
  const match = url.pathname.match(
    /^\/(document|spreadsheets)\/d\/([a-zA-Z0-9_-]+)(?:\/(?:edit|view|preview|export))?\/?$/,
  );
  check(match, 'Đường dẫn tài liệu Google không hợp lệ.');
  const sheet = match[1] === 'spreadsheets';
  return {
    url: `https://docs.google.com/${match[1]}/d/${match[2]}/export?format=${sheet ? 'xlsx' : 'txt'}`,
    filename: sheet ? 'google-sheet.xlsx' : 'google-doc.txt',
  };
}
export async function importGoogle(raw: string) {
  const source = googleSource(raw);
  let target = new URL(source.url);
  const signal = AbortSignal.timeout(15_000);
  for (let i = 0; i < 5; i++) {
    assertSafeOutboundUrl(target.href);
    check(
      !target.port &&
        !target.username &&
        !target.password &&
        (target.hostname === 'docs.google.com' || target.hostname.endsWith('.googleusercontent.com')),
      'Google yêu cầu đăng nhập hoặc chuyển hướng không hợp lệ.',
    );
    const res = await fetch(target, { redirect: 'manual', signal, credentials: 'omit' });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location');
      await res.body?.cancel();
      check(next, 'Google không cung cấp liên kết xuất.');
      target = new URL(next, target);
      continue;
    }
    if (!res.ok || !res.body || res.headers.get('content-type')?.includes('text/html')) {
      await res.body?.cancel();
      throw new CatalogError(422, 'Không tải được tài liệu công khai. Kiểm tra quyền chia sẻ.');
    }
    const reader = res.body.getReader(),
      parts: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        check(size <= maxBytes, 'Tệp vượt giới hạn 5 MiB.');
        parts.push(value);
      }
    } finally {
      await reader.cancel();
    }
    return { filename: source.filename, data: Buffer.concat(parts) };
  }
  throw new CatalogError(422, 'Google chuyển hướng quá nhiều lần.');
}
