import { constants, createCipheriv, createHash, publicEncrypt, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { generateRSAKeyPair, deriveZdbAesKey } from '@softtynet/zca-js';
import { downloadPhoneBackup, phoneDownloadHeaders, phoneDownloadStatus, discoverPhoneBackupHost, inspectPhoneBackup, verifyPhoneBackupBytes, verifiedPhoneBackupUrl, inspectZdbArchive } from '../src/modules/zalo/zalo-phone-backup.js';

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { request } from 'node:https';

vi.mock('node:https', async importOriginal => ({
  ...await importOriginal<typeof import('node:https')>(),
  request: vi.fn(),
}));

function respondToBackupDownload(statusCode: number, abortBody = false) {
  const response = Object.assign(new PassThrough(), { statusCode, headers: {} });
  vi.mocked(request).mockImplementationOnce(((_url: URL, _options: unknown, receive: (body: typeof response) => void) => ({
    on() {},
    end() {
      receive(response);
      if (abortBody) setImmediate(() => response.destroy(Object.assign(new Error('private response details'), { code: 'ECONNRESET' })));
      else response.end();
    },
  })) as typeof request);
}

describe('Zalo phone backup validation', () => {
  it('requires an exact configured HTTPS origin', () => {
    const hosts = new Set(['download.zalo.me']);
    expect(verifiedPhoneBackupUrl('https://download.zalo.me/file?sig=example', hosts).hostname).toBe('download.zalo.me');
    expect(() => verifiedPhoneBackupUrl('http://download.zalo.me/file', hosts)).toThrow();
    expect(() => verifiedPhoneBackupUrl('https://unknown.example/file', hosts)).toThrow();
  });

  it('discovers only the hostname without allowing a download', () => {
    const url = 'https://download.zalo.me/private/path?sig=fixture';
    expect(discoverPhoneBackupHost(url)).toBe('download.zalo.me');
    expect(() => verifiedPhoneBackupUrl(url, new Set())).toThrow('ZALO_PHONE_DOWNLOAD_DESTINATION');
    expect(() => discoverPhoneBackupHost('https://unknown.example/file')).toThrow('ZALO_PHONE_DOWNLOAD_DESTINATION');
  });

  it('matches SDK transfer headers and limits the chat session to the verified Zalo transfer origin', async () => {
    const origin = 'https://trans-bin.zaloapp.com';
    const url = verifiedPhoneBackupUrl(origin + '/bundle?sig=fixture', new Set(['trans-bin.zaloapp.com']));
    const headers = await phoneDownloadHeaders(url, { userAgent: 'fixture agent', cookie: {
      async getCookieString(requestUrl) {
        expect(requestUrl).toBe('https://chat.zalo.me/');
        return 'fixture=1';
      },
    } });
    expect(headers).toMatchObject({ 'Accept-Encoding': 'gzip, deflate, br', 'Sec-Fetch-Mode': 'no-cors',
      'Cache-Control': 'no-store, must-revalidate', 'User-Agent': 'fixture agent', Cookie: 'fixture=1' });
    const other = verifiedPhoneBackupUrl('https://other.zaloapp.com/bundle?sig=fixture', new Set(['other.zaloapp.com']));
    const otherHeaders = await phoneDownloadHeaders(other, { userAgent: 'invalid\nheader', cookie: {
      async getCookieString(requestUrl) {
        expect(requestUrl).toBe('https://other.zaloapp.com/bundle');
        return '';
      },
    } });
    expect(otherHeaders).not.toHaveProperty('Cookie');
    expect(otherHeaders).not.toHaveProperty('User-Agent');
    expect(phoneDownloadStatus(403)).toBe('ZALO_PHONE_DOWNLOAD_DENIED');
    expect(phoneDownloadStatus(410)).toBe('ZALO_PHONE_DOWNLOAD_GONE');
    expect(phoneDownloadStatus(302)).toBe('ZALO_PHONE_DOWNLOAD_REDIRECT');
  });

  it('requires verified integrity and size before opening the archive', () => {
    const bytes = Buffer.from('backup');
    const checksum = createHash('sha256').update(bytes).digest('hex');
    expect(() => verifyPhoneBackupBytes(bytes, bytes.length, checksum)).not.toThrow();
    expect(() => verifyPhoneBackupBytes(bytes, bytes.length + 1, checksum)).toThrow('ZALO_PHONE_BACKUP_SIZE');
    expect(() => verifyPhoneBackupBytes(bytes, bytes.length, 'unknown')).toThrow('ZALO_PHONE_CHECKSUM_UNVERIFIED');
    expect(() => verifyPhoneBackupBytes(bytes, bytes.length, 'a'.repeat(64))).toThrow('ZALO_PHONE_CHECKSUM_MISMATCH');
  });

  it('identifies HTTP failures separately from stream failures without exposing signed URLs', async () => {
    const hosts = new Set(['trans-bin.zaloapp.com']);
    const info = { url: 'https://trans-bin.zaloapp.com/file?sig=fixture', size: 16,
      checksum: 'fixture', sequence: 0, encryptedKey: 'fixture' };
    respondToBackupDownload(502);
    await expect(downloadPhoneBackup(info, hosts)).rejects.toMatchObject({
      code: 'ZALO_PHONE_DOWNLOAD_FAILED',
      diagnostic: { stage: 'response', httpStatus: 502, expectedBytes: 16 },
    });
    respondToBackupDownload(200, true);
    await expect(downloadPhoneBackup(info, hosts)).rejects.toMatchObject({
      code: 'ZALO_PHONE_DOWNLOAD_FAILED',
      diagnostic: { stage: 'body', httpStatus: 200, cause: 'ECONNRESET', bytesRead: 0, expectedBytes: 16 },
    });
  });

  it('decrypts a synthetic encrypted package in the isolated worker', async () => {
    const pair = generateRSAKeyPair();
    const rawKey = randomBytes(32);
    const publicKey = { key: Buffer.from(pair.publicKeyBase64, 'base64'), type: 'spki' as const,
      format: 'der' as const, padding: constants.RSA_PKCS1_PADDING };
    const envelope = publicEncrypt(publicKey, rawKey).toString('base64');
    const plain = Buffer.alloc(32);
    plain.write('ZDB4.0');
    Buffer.from('fd377a585a00', 'hex').copy(plain, 18);
    const cipher = createCipheriv('aes-256-cbc', deriveZdbAesKey(rawKey), Buffer.alloc(16));
    cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    await expect(inspectPhoneBackup(encrypted, envelope, pair.privateKey)).resolves.toMatchObject({ archiveEntries: 0 });
  });
  it('reports the layout of a real SQLite fixture without reading message rows', async () => {
    const root = mkdtempSync(join(tmpdir(), 'phone-sql-fixture-'));
    try {
      const file = join(root, 'fixture.sqlite');
      const db = new DatabaseSync(file);
      db.exec("CREATE TABLE ChatContent (id TEXT, content TEXT); INSERT INTO ChatContent VALUES ('1', 'private fixture data')");
      db.close();
      const fixture = readFileSync(file);
      const name = Buffer.from('3_111_222.db');
      const header = Buffer.alloc(26 + name.length);
      header.write('ZDB4.0');
      header.writeUInt32BE(1, 14);
      header.writeUInt32BE(name.length, 18);
      name.copy(header, 22);
      header.writeUInt32BE(fixture.length, 22 + name.length);
      const compressed = execFileSync('xz', ['-zc'], { input: fixture });
      const source = Buffer.concat([header, compressed]);
      const padding = 16 - (source.length % 16);
      const plain = Buffer.concat([source, Buffer.alloc(padding, padding)]);
      const pair = generateRSAKeyPair();
      const key = randomBytes(32);
      const envelope = publicEncrypt({ key: Buffer.from(pair.publicKeyBase64, 'base64'), type: 'spki',
        format: 'der', padding: constants.RSA_PKCS1_PADDING }, key).toString('base64');
      const cipher = createCipheriv('aes-256-cbc', deriveZdbAesKey(key), Buffer.alloc(16));
      cipher.setAutoPadding(false);
      const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
      const result = await inspectPhoneBackup(encrypted, envelope, pair.privateKey, undefined, true);
      expect(result).toMatchObject({ sqliteFiles: 1, sqliteTables: 1,
        layouts: [{ table: 'ChatContent', columns: ['id', 'content'] }] });
      expect(JSON.stringify(result)).not.toContain('private fixture data');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('accepts a bounded ZDB4 header and does not reveal file names in results', () => {
    const name = Buffer.from('3_111_222.db');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(name.length);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(4096);
    const prefix = Buffer.alloc(18);
    prefix.write('ZDB4.0');
    prefix.writeUInt32BE(1, 14);
    const xz = Buffer.from('fd377a585a000001', 'hex');
    expect(inspectZdbArchive(Buffer.concat([prefix, length, name, size, xz])))
      .toEqual({ archiveEntries: 1, directDatabases: 1, groupDatabases: 0, otherEntries: 0, advertisedBytes: 4096 });
    expect(() => inspectZdbArchive(Buffer.concat([prefix, length, name, size]))).toThrow('ZALO_PHONE_ARCHIVE_INVALID');
  });
});
