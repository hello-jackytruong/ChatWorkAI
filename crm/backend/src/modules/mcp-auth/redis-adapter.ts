import { errors, type Adapter, type AdapterPayload } from 'oidc-provider';
import type { Redis } from 'ioredis';

type Lifecycle = {
  isRevoked(grantId: string): Promise<boolean>;
  savedToken(model: 'AccessToken' | 'RefreshToken', payload: AdapterPayload): Promise<boolean>;
  revokeGrant(grantId: string): Promise<void>;
};

const grantIndex = (prefix: string, id: string) => prefix + 'grant-tokens:' + id;
const inventoryBatch = 64;
const removalBatch = 128;
const revokeIndexedTokens = `
local keys = redis.call('ZRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1)
for _, key in ipairs(keys) do redis.call('DEL', key) end
if #keys > 0 then redis.call('ZREM', KEYS[1], unpack(keys)) end
return #keys
`;

async function removeGrantTokens(redis: Redis, prefix: string, grantId: string) {
  const index = grantIndex(prefix, grantId);
  while (await redis.eval(revokeIndexedTokens, 1, index, removalBatch) === removalBatch) {
    // Releasing Redis between batches keeps cleanup from monopolizing its event loop.
  }
}

export function redisOAuthInventory(redis: Redis, prefix: string) {
  const grantPrefix = prefix + 'Grant:';
  const accessPrefix = prefix + 'AccessToken:';
  const refreshPrefix = prefix + 'RefreshToken:';
  return {
    async scanGrants(cursor: string) {
      // Escape Redis glob syntax in custom namespace prefixes.
      const pattern = grantPrefix.replace(/[\\*?\[\]]/g, '\\$&');
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern + '*', 'COUNT', inventoryBatch);
      return { nextCursor, ids: keys.filter((key) => key.startsWith(grantPrefix)).map((key) => key.slice(grantPrefix.length)) };
    },
    async tokenIds(grantId: string) {
      const keys = await redis.zrevrangebyscore(grantIndex(prefix, grantId), '+inf', '(' + Date.now(), 'LIMIT', 0, inventoryBatch + 1);
      const tokens = keys.slice(0, inventoryBatch).flatMap<{ type: 'access' | 'refresh'; id: string }>((key) => {
        if (key.startsWith(accessPrefix)) return [{ type: 'access' as const, id: key.slice(accessPrefix.length) }];
        if (key.startsWith(refreshPrefix)) return [{ type: 'refresh' as const, id: key.slice(refreshPrefix.length) }];
        return [];
      });
      return { tokens, complete: keys.length <= inventoryBatch };
    },
    async revokeGrant(grantId: string) {
      await redis.del(grantPrefix + grantId);
      await removeGrantTokens(redis, prefix, grantId);
    },
  };
}

export function redisAdapter(redis: Redis, prefix = 'mcp-oauth:', lifecycle?: Lifecycle): new (name: string) => Adapter {
  return class RedisAdapter implements Adapter {
    constructor(private name: string) {}

    private key(id: string) { return prefix + this.name + ':' + id; }
    private grantId(id: string, payload: AdapterPayload) { return this.name === 'Grant' ? id : payload.grantId; }

    async upsert(id: string, payload: AdapterPayload, expiresIn: number) {
      const key = this.key(id);
      const grantId = this.grantId(id, payload);
      if (grantId && await lifecycle?.isRevoked(grantId)) throw new errors.InvalidGrant('Grant was revoked');
      const commands = redis.multi().hset(key, 'value', JSON.stringify(payload)).expire(key, expiresIn);
      if (payload.uid) commands.set(this.key('uid:' + payload.uid), id, 'EX', expiresIn);
      if (payload.userCode) commands.set(this.key('code:' + payload.userCode), id, 'EX', expiresIn);
      if (payload.grantId) {
        const index = grantIndex(prefix, payload.grantId);
        const now = Date.now();
        commands.zremrangebyscore(index, 0, now).zadd(index, now + expiresIn * 1000, key);
        commands.expire(index, expiresIn, 'NX').expire(index, expiresIn, 'GT');
      }
      const replies = await commands.exec();
      if (!replies || replies.some(([error]) => error)) throw new Error('OAuth storage transaction failed');
      if (!lifecycle || !grantId) return;

      // A Redis write can land after the PostgreSQL revoke and its first cleanup.
      // Check a second time and remove the just-written artifact in that case.
      const revoked = this.name === 'AccessToken' || this.name === 'RefreshToken'
        ? !await lifecycle.savedToken(this.name, payload)
        : await lifecycle.isRevoked(grantId);
      if (revoked) {
        await redis.del(key);
        if (payload.grantId) await redis.zrem(grantIndex(prefix, payload.grantId), key);
        throw new errors.InvalidGrant('Grant is no longer valid');
      }
    }

    async find(id: string) {
      const [value, consumed] = await redis.hmget(this.key(id), 'value', 'consumed');
      if (!value) return undefined;
      const payload = JSON.parse(value) as AdapterPayload;
      const grantId = this.grantId(id, payload);
      if (grantId && await lifecycle?.isRevoked(grantId)) return undefined;
      if (consumed) payload.consumed = Number(consumed);
      return payload;
    }

    private async findIndex(key: string) {
      const id = await redis.get(this.key(key));
      return id ? this.find(id) : undefined;
    }

    async findByUid(uid: string) { return this.findIndex('uid:' + uid); }
    async findByUserCode(code: string) { return this.findIndex('code:' + code); }
    async destroy(id: string) {
      if (this.name === 'Grant') await lifecycle?.revokeGrant(id);
      await redis.del(this.key(id));
    }

    async consume(id: string) {
      const result = await redis.eval(
        "if redis.call('HEXISTS', KEYS[1], 'value') == 0 then return 0 end return redis.call('HSETNX', KEYS[1], 'consumed', ARGV[1])",
        1, this.key(id), Math.floor(Date.now() / 1000),
      );
      if (result !== 1) throw new errors.InvalidGrant('Token has already been consumed or expired');
    }

    async revokeByGrantId(id: string) {
      await redis.eval(
        "for _, key in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do redis.call('DEL', key) end return redis.call('DEL', KEYS[1])",
        1, grantIndex(prefix, id),
      );
    }
  };
}
