import { describe, expect, it, vi } from 'vitest';
import { PhoneBackupStage } from '../src/modules/zalo/zalo-phone-staging.js';

describe('Temporary Zalo phone backup', () => {
  it('encrypts the package and keys, binds them to scope, and can reuse the package after restart', async () => {
    const stored = new Map<string, Buffer>();
    const redis = {
      getBuffer: vi.fn(async (key: string) => stored.get(key) ?? null),
      set: vi.fn(async (key: string, value: Buffer, expiry: string, seconds: number) => {
        expect(expiry).toBe('EX');
        expect(seconds).toBe(7200);
        stored.set(key, value);
        return 'OK';
      }),
      exists: vi.fn(async (key: string) => Number(stored.has(key))),
      del: vi.fn(async (key: string) => Number(stored.delete(key))),
    } as unknown as ConstructorParameters<typeof PhoneBackupStage>[0];
    const scope = { orgId: 'org', accountId: 'nick', actorId: 'owner' };
    const wrongScope = { ...scope, actorId: 'other' };
    const secret = 'Test secret for the phone backup stage';
    const stage = new PhoneBackupStage(redis, secret);
    const backup = { bytes: Buffer.from('fixture backup'), encryptedKey: 'fixture wrapped key',
      privateKey: 'fixture private key', providerAccountId: '100' };
    await stage.save(scope, backup);
    const cipher = [...stored.values()][0];
    expect(cipher.includes(backup.bytes)).toBe(false);
    expect(cipher.includes(backup.privateKey)).toBe(false);
    const resumed = new PhoneBackupStage(redis, secret);
    expect(await resumed.load(scope)).toEqual(backup);
    expect(await resumed.load(wrongScope)).toBeNull();
    await expect(new PhoneBackupStage(redis, 'Different secret for phone backup').load(scope))
      .rejects.toThrow('ZALO_PHONE_STAGING_INVALID');
    cipher[cipher.length - 1] ^= 1;
    await expect(resumed.load(scope)).rejects.toThrow('ZALO_PHONE_STAGING_INVALID');
    await resumed.remove(scope);
    expect(await stage.has(scope)).toBe(false);
  });
});
