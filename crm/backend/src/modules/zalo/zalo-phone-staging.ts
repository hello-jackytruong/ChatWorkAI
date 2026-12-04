import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { RedisClient } from '../../shared/redis-client.js';
import { PHONE_BACKUP_MAX_BYTES, PhoneSyncError } from './zalo-phone-transfer.js';

type Scope = { orgId: string; accountId: string; actorId: string };
type Backup = { bytes: Buffer; encryptedKey: string; privateKey: string; providerAccountId: string };
const retentionSeconds = 2 * 60 * 60;
const metadataLimit = 8 * 1024;
const version = 1;

export class PhoneBackupStage {
  constructor(private readonly redis: Pick<RedisClient, 'getBuffer' | 'set' | 'del' | 'exists'>,
    private readonly secret: string | undefined) {}

  scopeKey(scope: Scope) {
    return 'zalo-phone-stage:' + createHash('sha256')
      .update(JSON.stringify([scope.orgId, scope.accountId, scope.actorId])).digest('hex');
  }

  private key() {
    if (!this.secret || this.secret.length < 32) throw new PhoneSyncError('ZALO_PHONE_STAGING_UNAVAILABLE');
    return Buffer.from(hkdfSync('sha256', this.secret, '', 'zalo-phone-stage:v1', 32));
  }

  assertReady() { this.key().fill(0); }

  async has(scope: Scope) { return (await this.redis.exists(this.scopeKey(scope))) === 1; }

  async save(scope: Scope, { bytes, encryptedKey, privateKey, providerAccountId }: Backup,
    publish?: (name: string, envelope: Buffer, ttl: number) => Promise<number>) {
    const name = this.scopeKey(scope);
    const meta = Buffer.from(JSON.stringify({ encryptedKey, privateKey, providerAccountId }));
    if (meta.length > metadataLimit || bytes.length < 1 || bytes.length > PHONE_BACKUP_MAX_BYTES) {
      meta.fill(0);
      throw new PhoneSyncError('ZALO_PHONE_BACKUP_SIZE');
    }
    const iv = randomBytes(12);
    const key = this.key();
    const size = Buffer.alloc(4);
    size.writeUInt32BE(meta.length);
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(name));
      const body = Buffer.concat([cipher.update(size), cipher.update(meta), cipher.update(bytes), cipher.final()]);
      const envelope = Buffer.concat([Buffer.from([version]), iv, cipher.getAuthTag(), body]);
      if (publish) {
        const result = await publish(name, envelope, retentionSeconds);
        if (result !== 1) throw new PhoneSyncError(result === -1 ? 'ZALO_PHONE_STAGING_CAPACITY' : 'ZALO_PHONE_INTERRUPTED');
      } else await this.redis.set(name, envelope, 'EX', retentionSeconds);
    } finally {
      key.fill(0);
      meta.fill(0);
    }
  }

  async load(scope: Scope): Promise<Backup | null> {
    const name = this.scopeKey(scope);
    const stored = await this.redis.getBuffer(name);
    if (!stored) return null;
    if (stored[0] !== version || stored.length < 34 || stored.length > PHONE_BACKUP_MAX_BYTES + metadataLimit + 33) {
      throw new PhoneSyncError('ZALO_PHONE_STAGING_INVALID');
    }
    const key = this.key();
    let plain: Buffer | undefined;
    let unverified: Buffer | undefined;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, stored.subarray(1, 13));
      decipher.setAAD(Buffer.from(name));
      decipher.setAuthTag(stored.subarray(13, 29));
      unverified = decipher.update(stored.subarray(29));
      plain = Buffer.concat([unverified, decipher.final()]);
      const size = plain.readUInt32BE(0);
      if (size > metadataLimit || size + 4 >= plain.length) throw new Error();
      const { encryptedKey, privateKey, providerAccountId } = JSON.parse(plain.toString('utf8', 4, 4 + size));
      if (typeof encryptedKey !== 'string' || typeof privateKey !== 'string' || typeof providerAccountId !== 'string') throw new Error();
      return { bytes: Buffer.from(plain.subarray(4 + size)), encryptedKey, privateKey, providerAccountId };
    } catch {
      throw new PhoneSyncError('ZALO_PHONE_STAGING_INVALID');
    } finally {
      plain?.fill(0);
      unverified?.fill(0);
      key.fill(0);
    }
  }

  async remove(scope: Scope) { await this.redis.del(this.scopeKey(scope)); }
}
