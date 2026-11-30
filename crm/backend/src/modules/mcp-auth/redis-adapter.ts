import { errors, type Adapter, type AdapterPayload } from 'oidc-provider';
import type { Redis } from 'ioredis';

export function redisAdapter(redis: Redis, prefix = 'mcp-oauth:'): new (name: string) => Adapter {
  return class RedisAdapter implements Adapter {
    constructor(private name: string) {}

    private key(id: string) { return prefix + this.name + ':' + id; }
    private grant(id: string) { return prefix + 'grant-tokens:' + id; }

    async upsert(id: string, payload: AdapterPayload, expiresIn: number) {
      const key = this.key(id);
      const commands = redis.multi().hset(key, 'value', JSON.stringify(payload)).expire(key, expiresIn);
      if (payload.uid) commands.set(this.key('uid:' + payload.uid), id, 'EX', expiresIn);
      if (payload.userCode) commands.set(this.key('code:' + payload.userCode), id, 'EX', expiresIn);
      if (payload.grantId) {
        const index = this.grant(payload.grantId);
        const now = Date.now();
        commands.zremrangebyscore(index, 0, now).zadd(index, now + expiresIn * 1000, key);
        commands.expire(index, expiresIn, 'NX').expire(index, expiresIn, 'GT');
      }
      const replies = await commands.exec();
      if (!replies || replies.some(([error]) => error)) throw new Error('OAuth storage transaction failed');
    }

    async find(id: string) {
      const [value, consumed] = await redis.hmget(this.key(id), 'value', 'consumed');
      if (!value) return undefined;
      const payload = JSON.parse(value) as AdapterPayload;
      if (consumed) payload.consumed = Number(consumed);
      return payload;
    }

    private async findIndex(key: string) {
      const id = await redis.get(this.key(key));
      return id ? this.find(id) : undefined;
    }

    async findByUid(uid: string) { return this.findIndex('uid:' + uid); }
    async findByUserCode(code: string) { return this.findIndex('code:' + code); }
    async destroy(id: string) { await redis.del(this.key(id)); }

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
        1, this.grant(id),
      );
    }
  };
}
