import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { parseZdbHeader } from '@softtynet/zca-js';
import { lookupPublicAddress, validatePublicHttpsUrl } from '../../shared/utils/public-https-post.js';
import { PHONE_BACKUP_MAX_BYTES, PhoneSyncError, type PhoneBackupInfo } from './zalo-phone-transfer.js';

const ZALO_BACKUP_ORIGIN = 'https://trans-bin.zaloapp.com';
const ZALO_CHAT_ORIGIN = 'https://chat.zalo.me/';

function providerBackupUrl(raw: string) {
  try {
    const url = validatePublicHttpsUrl(raw);
    if (/(?:^|\.)(?:zalo\.me|zadn\.vn|zaloapp\.com)$/.test(url.hostname)) return url;
  } catch { /* URL details can be sensitive. */ }
  throw new PhoneSyncError('ZALO_PHONE_DOWNLOAD_DESTINATION');
}

export function verifiedPhoneBackupUrl(raw: string, hosts: ReadonlySet<string>) {
  const url = providerBackupUrl(raw);
  if (!hosts.has(url.hostname)) throw new PhoneSyncError('ZALO_PHONE_DOWNLOAD_DESTINATION');
  return url;
}

export function discoverPhoneBackupHost(raw: string) {
  return providerBackupUrl(raw).hostname;
}

export function verifyPhoneBackupBytes(bytes: Buffer, size: number, checksum: string) {
  if (bytes.length !== size || size > PHONE_BACKUP_MAX_BYTES) throw new PhoneSyncError('ZALO_PHONE_BACKUP_SIZE');
  const normalized = checksum.toLowerCase();
  const method = /^[0-9a-f]{64}$/.test(normalized) ? 'sha256' : /^[0-9a-f]{32}$/.test(normalized) ? 'md5' : null;
  if (!method) throw new PhoneSyncError('ZALO_PHONE_CHECKSUM_UNVERIFIED');
  const digest = createHash(method).update(bytes).digest();
  if (!timingSafeEqual(digest, Buffer.from(normalized, 'hex'))) throw new PhoneSyncError('ZALO_PHONE_CHECKSUM_MISMATCH');
}

type DownloadContext = {
  userAgent?: string;
  cookie?: { getCookieString: (url: string) => Promise<string> };
};

export async function phoneDownloadHeaders(url: URL, context?: DownloadContext) {
  const verifiedTransferOrigin = url.origin === ZALO_BACKUP_ORIGIN;
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store, must-revalidate',
    Pragma: 'no-cache',
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'en-US',
    Expires: '0',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'no-cors',
    'Sec-Fetch-Site': 'none',
    Connection: 'keep-alive',
  };
  if (context?.userAgent && /^[\x20-\x7e]{1,512}$/.test(context.userAgent)) {
    headers['User-Agent'] = context.userAgent;
  }
  // SDK getSyncData authenticates with the chat session, but scope that
  // credential to the verified Zalo transfer origin, including on redirects.
  const cookie = await context?.cookie?.getCookieString(verifiedTransferOrigin ? ZALO_CHAT_ORIGIN : url.origin + url.pathname);
  if (cookie && !/[\r\n]/.test(cookie)) headers.Cookie = cookie;
  return headers;
}

export function phoneDownloadStatus(status: number) {
  if (status === 401 || status === 403) return 'ZALO_PHONE_DOWNLOAD_DENIED';
  if (status === 404 || status === 410) return 'ZALO_PHONE_DOWNLOAD_GONE';
  if (status === 429) return 'ZALO_PHONE_DOWNLOAD_RATE_LIMITED';
  if (status >= 300 && status < 400) return 'ZALO_PHONE_DOWNLOAD_REDIRECT';
  return 'ZALO_PHONE_DOWNLOAD_FAILED';
}

export class PhoneDownloadError extends PhoneSyncError {
  constructor(code: string, readonly diagnostic: {
    stage: 'headers' | 'connect' | 'response' | 'body' | 'integrity';
    httpStatus?: number;
    cause?: string;
    bytesRead?: number;
    expectedBytes: number;
  }) { super(code); }
}

function safeDownloadCause(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case 'ABORT_ERR': case 'ECONNABORTED': case 'ECONNREFUSED': case 'ECONNRESET':
    case 'ECONNECTBLOCKED': case 'EAI_AGAIN': case 'ENETUNREACH': case 'ENOTFOUND':
    case 'ETIMEDOUT': case 'ERR_STREAM_PREMATURE_CLOSE': case 'ERR_TLS_CERT_ALTNAME_INVALID':
    case 'CERT_HAS_EXPIRED': case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'Z_BUF_ERROR': case 'Z_DATA_ERROR': case 'ERR_PADDING_2':
      return code;
    default:
      return 'UNKNOWN';
  }
}

export async function downloadPhoneBackup(
  info: PhoneBackupInfo,
  hosts: ReadonlySet<string>,
  signal?: AbortSignal,
  context?: DownloadContext,
) {
  const firstUrl = verifiedPhoneBackupUrl(info.url, hosts);
  if (!Number.isSafeInteger(info.size) || info.size <= 0 || info.size > PHONE_BACKUP_MAX_BYTES) {
    throw new PhoneSyncError('ZALO_PHONE_BACKUP_SIZE');
  }
  const timeout = AbortSignal.timeout(60_000);
  const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let url = firstUrl;
  for (let redirects = 0; redirects <= 2; redirects++) {
    const expectedBytes = info.size;
    const headers = await phoneDownloadHeaders(url, context).catch(() => {
      throw new PhoneDownloadError('ZALO_PHONE_DOWNLOAD_FAILED', { stage: 'headers', expectedBytes });
    });
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = request(url, {
        method: 'GET', agent: false, family: 4, lookup: lookupPublicAddress, headers, signal: abortSignal,
      }, resolve);
      req.on('error', error => reject(new PhoneDownloadError('ZALO_PHONE_DOWNLOAD_NETWORK', {
        stage: 'connect', cause: timeout.aborted ? 'TIMEOUT' : safeDownloadCause(error), expectedBytes,
      })));
      req.end();
    });
    const status = response.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location && redirects < 2) {
      response.destroy();
      try {
        const redirect = new URL(response.headers.location, url);
        if (redirect.origin !== firstUrl.origin) throw new Error('Backup origin changed');
        url = verifiedPhoneBackupUrl(redirect.href, hosts);
      } catch { throw new PhoneSyncError('ZALO_PHONE_DOWNLOAD_REDIRECT'); }
      continue;
    }
    if (status !== 200) {
      response.destroy();
      throw new PhoneDownloadError(phoneDownloadStatus(status), {
        stage: 'response', httpStatus: status, expectedBytes,
      });
    }
    const encoding = response.headers['content-encoding'];
    const decoder = encoding === 'gzip' ? createGunzip()
      : encoding === 'deflate' ? createInflate() : encoding === 'br' ? createBrotliDecompress() : undefined;
    if (encoding && encoding !== 'identity' && !decoder) {
      response.destroy();
      throw new PhoneDownloadError('ZALO_PHONE_DOWNLOAD_ENCODING', {
        stage: 'response', httpStatus: status, expectedBytes,
      });
    }
    let received = 0;
    let offset = 0;
    const bytes = Buffer.alloc(info.size);
    let stream: NodeJS.ReadableStream = response;
    if (decoder) {
      response.on('data', chunk => {
        received += chunk.length;
        if (received > PHONE_BACKUP_MAX_BYTES) decoder.destroy(new PhoneSyncError('ZALO_PHONE_BACKUP_SIZE'));
      });
      response.once('error', error => decoder.destroy(error));
      stream = response.pipe(decoder);
    }
    try {
      for await (const chunk of stream) {
        const binary = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (offset + binary.length > info.size) throw new PhoneSyncError('ZALO_PHONE_BACKUP_SIZE');
        binary.copy(bytes, offset);
        offset += binary.length;
      }
      try { verifyPhoneBackupBytes(bytes.subarray(0, offset), info.size, info.checksum); }
      catch (error) {
        if (!(error instanceof PhoneSyncError)) throw error;
        throw new PhoneDownloadError(error.code, {
          stage: 'integrity', httpStatus: status, bytesRead: offset, expectedBytes,
        });
      }
      return bytes;
    } catch (error) {
      bytes.fill(0);
      throw error instanceof PhoneDownloadError ? error : new PhoneDownloadError(
        error instanceof PhoneSyncError ? error.code : 'ZALO_PHONE_DOWNLOAD_FAILED',
        { stage: 'body', httpStatus: status, cause: timeout.aborted ? 'TIMEOUT' : safeDownloadCause(error),
          bytesRead: offset, expectedBytes },
      );
    } finally {
      decoder?.destroy();
      response.destroy();
    }
  }
  throw new PhoneSyncError('ZALO_PHONE_DOWNLOAD_REDIRECT');
}

function countArchiveEntries(plain: Buffer, parse: typeof parseZdbHeader) {
    const xzSignature = Buffer.from('fd377a585a00', 'hex');
    const { entries, xzOffset } = parse(plain);
    if (!plain.subarray(xzOffset, xzOffset + xzSignature.length).equals(xzSignature)) throw new Error('Missing stream');
    let advertisedBytes = 0;
    let directDatabases = 0;
    let groupDatabases = 0;
    for (const { name, size } of entries) {
      advertisedBytes += size;
      if (/^(?:3_\d+_)?\d+\.db$/.test(name)) directDatabases++;
      else if (/^(?:4_\d+_|group_)\d+\.db$/.test(name)) groupDatabases++;
    }
    return { archiveEntries: entries.length, directDatabases, groupDatabases,
      otherEntries: entries.length - directDatabases - groupDatabases, advertisedBytes };
}

export function inspectZdbArchive(plain: Buffer) {
  try { return countArchiveEntries(plain, parseZdbHeader); }
  catch { throw new PhoneSyncError('ZALO_PHONE_ARCHIVE_INVALID'); }
}

type SqliteSummary = { sqliteFiles: number; sqliteTables: number; sqliteSkipped: number };
type Layout = Array<{ table: string; columns: string[] }>;
export type PhoneArchiveRow = {
  senderId: string | null; cliId: string | null; globalId: string | null;
  status: number; kind: number; timestamp: string | null; ttl: string | null;
  content: string | null; reference: string | null; network: Uint8Array | string | null;
  localPath: string | null; encrypted: number | string | null;
};
export type PhoneArchiveConversation = { key: string; rows: PhoneArchiveRow[] };
type ProbeResult = ReturnType<typeof inspectZdbArchive> & Partial<SqliteSummary> & {
  layouts?: Layout; nameShapes?: string[]; conversations?: PhoneArchiveConversation[]; unreadableEntries?: number;
};

async function inspectSqliteLayout(
  plain: Buffer, sdk: typeof import('@softtynet/zca-js'), scratch: string,
  { spawn }: typeof import('node:child_process'),
  { writeFileSync, unlinkSync }: typeof import('node:fs'),
  { DatabaseSync }: typeof import('node:sqlite'),
  readRows: boolean,
) {
  const { entries, xzOffset } = sdk.parseZdbHeader(plain);
  const limit = 96 * 1024 * 1024;
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (!entries.length) return { sqliteFiles: 0, sqliteTables: 0, sqliteSkipped: 0, layouts: [] };
  if (!total || total > limit || entries.length > 512) throw new Error('ZALO_PHONE_ARCHIVE_LIMIT');
  const archive = await new Promise<Buffer | null>(resolve => {
    // The documented container has one XZ stream. AES block padding after the
    // XZ footer is outside that stream. Its decoded size must match the TOC.
    const decoder = spawn('xz', ['-dc', '--single-stream', '--memlimit-decompress=64MiB'], {
      env: { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin' }, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => decoder.kill('SIGKILL'), 7_000);
    decoder.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > total) decoder.kill('SIGKILL');
      else chunks.push(chunk);
    });
    decoder.on('error', () => { clearTimeout(timer); resolve(null); });
    decoder.on('close', code => {
      clearTimeout(timer);
      resolve(code === 0 && size === total ? Buffer.concat(chunks, size) : null);
    });
    decoder.stdin.on('error', () => {});
    decoder.stdin.end(plain.subarray(xzOffset));
  });
  if (!archive) throw new Error('ZALO_PHONE_ARCHIVE_DECOMPRESSION');

  const layouts: Array<{ table: string; columns: string[] }> = [];
  const nameShapes = [...new Set(entries.map(({ name }) => {
    const suffix = name.match(/\.(?:db|sqlite|sqlite3|bin)$/i)?.[0] ?? '';
    const stem = suffix ? name.slice(0, -suffix.length) : name;
    return stem.slice(0, 120).replace(/[A-Za-z]+/g, '*').replace(/\d+/g, digits =>
      digits === '3' || digits === '4' ? digits : '#'.repeat(Math.min(digits.length, 20)))
      .replace(/[^*#_34.-]/g, '?') + suffix;
  }))].slice(0, 32);
  const signatures = new Set<string>();
  let sqliteFiles = 0;
  let sqliteTables = 0;
  let sqliteSkipped = 0;
  const conversations: PhoneArchiveConversation[] = [];
  let unreadableEntries = 0;
  let rowCount = 0;
  let payloadBytes = 0;
  let offset = 0;
  const safeIdentifier = (name: unknown): name is string => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name);
  const sqliteMagic = Buffer.from('SQLite format 3\0');
  // Provider filenames are never used for filesystem writes or logs.
  const path = scratch + '/entry.sqlite';
  try {
    for (const entry of entries) {
      const slice = archive.subarray(offset, offset + entry.size);
      offset += entry.size;
      if (!slice.subarray(0, sqliteMagic.length).equals(sqliteMagic)) { sqliteSkipped++; continue; }
      let db: InstanceType<typeof DatabaseSync> | undefined;
      try {
        writeFileSync(path, slice, { mode: 0o600 });
        db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
        db.exec('PRAGMA trusted_schema=OFF');
        const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 100").all();
        sqliteFiles++;
        sqliteTables += tables.length;
        for (const { name } of tables) {
          if (!safeIdentifier(name) || layouts.length >= 32) continue;
          const columns = db.prepare('SELECT name FROM pragma_table_info(?) LIMIT 80').all(name)
            .map(row => row.name).filter(safeIdentifier);
          const entry = { table: name.replace(/\d{6,}/g, '#'), columns: columns.map(col => col.replace(/\d{6,}/g, '#')) };
          const signature = JSON.stringify(entry);
          if (!signatures.has(signature)) { signatures.add(signature); layouts.push(entry); }
        }
        if (!readRows) continue;
        const columns = db.prepare('SELECT lower(name) AS name FROM pragma_table_info(\'ChatContent\')').all()
          .map(column => column.name);
        if (!['senderid', 'climsgid', 'glbmsgid', 'msgstatus', 'msgtype', 'timestamp', 'ttl', 'msgcontent',
          'refclimsgid', 'binnet', 'localpath', 'e2ee'].every(name => columns.includes(name))) {
          unreadableEntries++;
          continue;
        }
        const rows: PhoneArchiveRow[] = [];
        const query = db.prepare(`SELECT CAST(SenderId AS TEXT) AS senderId, CAST(CliMsgId AS TEXT) AS cliId,
          CAST(GlbMsgId AS TEXT) AS globalId, MsgStatus AS status, MsgType AS kind, CAST(TimeStamp AS TEXT) AS timestamp,
          CAST(TTL AS TEXT) AS ttl, MsgContent AS content, CAST(RefCliMsgId AS TEXT) AS reference,
          BinNet AS network, LocalPath AS localPath, E2EE AS encrypted FROM ChatContent`);
        for (const value of query.iterate()) {
          const row = value as PhoneArchiveRow;
          rowCount++;
          payloadBytes += (row.content?.length ?? 0) * 3 + (row.network?.length ?? 0) * 3 + (row.localPath?.length ?? 0) * 3;
          if (rowCount > 100_000 || payloadBytes > 64 * 1024 * 1024) throw new Error('ZALO_PHONE_ARCHIVE_LIMIT');
          rows.push(row);
        }
        conversations.push({ key: entry.name, rows });
      } catch (error) {
        if (error instanceof Error && error.message === 'ZALO_PHONE_ARCHIVE_LIMIT') throw error;
        sqliteSkipped++;
      }
      finally {
        db?.close();
        try { unlinkSync(path); } catch {}
      }
    }
  } finally { archive.fill(0); }
  return { sqliteFiles, sqliteTables, sqliteSkipped, layouts, nameShapes,
    ...(readRows && { conversations, unreadableEntries }) };
}

/** Decode and validate the archive off-thread. The importer can request bounded SQLite rows. */
export async function inspectPhoneBackup(bytes: Buffer, encryptedKey: string, privateKey: string, signal?: AbortSignal, inspectSqlite = false, readRows = false) {
  const scratch = inspectSqlite ? await mkdtemp(join(tmpdir(), 'zcrm-zdb-')) : undefined;
  try {
  return await new Promise<ProbeResult>((resolve, reject) => {
    if (signal?.aborted) { reject(new PhoneSyncError('ZALO_PHONE_INTERRUPTED')); return; }
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const __name = value => value;
      (async () => {
        const sdk = await import(workerData.sdk);
        const countArchiveEntries = (${countArchiveEntries.toString()});
        const rsa = sdk.decryptWithPrivateKey(workerData.privateKey, workerData.encryptedKey);
        const key = sdk.deriveZdbAesKey(rsa);
        const plain = sdk.decryptZdbBuffer(Buffer.from(workerData.bytes), key);
        const counts = countArchiveEntries(plain, sdk.parseZdbHeader);
        let layout = {};
        if (workerData.scratch) {
          const inspectSqliteLayout = (${inspectSqliteLayout.toString()});
          layout = await inspectSqliteLayout(plain, sdk, workerData.scratch,
            await import('node:child_process'), await import('node:fs'), await import('node:sqlite'), workerData.readRows);
        }
        plain.fill(0);
        key.fill(0);
        rsa.fill(0);
        parentPort.postMessage({ ...counts, ...layout });
      })().catch(error => parentPort.postMessage(
        ['ZALO_PHONE_ARCHIVE_LIMIT', 'ZALO_PHONE_ARCHIVE_DECOMPRESSION'].includes(error?.message) ? error.message : null
      ));
    `, { eval: true, execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 64 }, workerData: {
      sdk: import.meta.resolve('@softtynet/zca-js'), bytes, encryptedKey, privateKey, scratch, readRows,
    } });
    const stop = () => done(null);
    const timer = setTimeout(stop, 12_000);
    let stopped = false;
    const done = (result: ProbeResult | string | null) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      void worker.terminate().catch(() => {}).then(() => {
        if (typeof result === 'string') reject(new PhoneSyncError(result));
        else if (result) resolve(result);
        else reject(new PhoneSyncError('ZALO_PHONE_ARCHIVE_INVALID'));
      });
    };
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    worker.once('message', done);
    worker.once('error', stop);
    worker.once('exit', stop);
  });
  } finally { if (scratch) await rm(scratch, { recursive: true, force: true }); }
}
