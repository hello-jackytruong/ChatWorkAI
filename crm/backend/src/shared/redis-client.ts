/**
 * redis-client.ts — Optional Redis connection.
 * Returns null when REDIS_URL is not set (in-memory fallback mode).
 */
import { Redis } from 'ioredis';
import { logger } from './utils/logger.js';

export type RedisClient = Redis;

let redisInstance: Redis | null = null;
let pending: Promise<Redis | null> | undefined;
let retryAt = 0;
let loggedMissing = false;

export async function getRedis(): Promise<Redis | null> {
  if (redisInstance?.status === 'ready') return redisInstance;
  if (pending) return pending;
  if (redisInstance?.status === 'end') redisInstance = null;
  if (redisInstance || Date.now() < retryAt) return null;

  const url = process.env.REDIS_URL;
  if (!url) {
    if (!loggedMissing) logger.info('[redis] REDIS_URL not set — using in-memory mode');
    loggedMissing = true;
    return null;
  }

  const candidate = new Redis(url, {
    maxRetriesPerRequest: 3,
    retryStrategy: (times: number) => Math.min(times * 200, 3000),
    connectTimeout: 1500,
    lazyConnect: true,
  });
  // The startup catch and connection status report availability without exposing a DSN or socket path.
  candidate.on('error', () => {});
  pending = (async () => {
    try {
      await candidate.connect();
      redisInstance = candidate;
      logger.info('[redis] Connected');
      return candidate;
    } catch {
      candidate.disconnect();
      retryAt = Date.now() + 3000;
      logger.warn('[redis] Connection unavailable; will attempt to reconnect');
      return null;
    } finally {
      pending = undefined;
    }
  })();
  return pending;
}

export async function closeRedis(): Promise<void> {
  await pending;
  if (redisInstance) {
    const client = redisInstance;
    redisInstance = null;
    if (client.status === 'ready') await client.quit();
    else client.disconnect();
  }
  retryAt = 0;
  loggedMissing = false;
}
