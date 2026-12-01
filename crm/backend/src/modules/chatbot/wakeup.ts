import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { createHash } from 'node:crypto';
import { logger } from '../../shared/utils/logger.js';

type Wake = { org: string; account: string; wait: number };
const name = 'crm-chatbot-account';
let queue: Queue<Wake> | undefined, worker: Worker<Wake> | undefined;
let writer: Redis | undefined, reader: Redis | undefined;
export function startWakeQueue(
  url: string | undefined,
  process: (org: string, account: string) => Promise<void>,
) {
  if (!url || queue) return;
  const opts = url.startsWith('/') ? { path: url } : {};
  const connect = (producer: boolean) =>
    new Redis(url, {
      ...opts,
      maxRetriesPerRequest: producer ? 1 : null,
      enableOfflineQueue: !producer,
      enableReadyCheck: true,
    });
  writer = connect(true);
  reader = connect(false);
  queue = new Queue<Wake>(name, {
    connection: writer as ConnectionOptions,
    defaultJobOptions: { removeOnComplete: true, removeOnFail: 20 },
  });
  worker = new Worker<Wake>(name, async ({ data }) => process(data.org, data.account), {
    connection: reader as ConnectionOptions,
    concurrency: 4,
  });
  // Queue entries contain routing keys only. PostgreSQL owns work, deduplication and retries.
  const offline = () => logger.debug('[chatbot] Redis wake unavailable; using database sweep');
  queue.on('error', offline);
  worker.on('error', offline);
}
export async function wakeAccount(data: Wake) {
  if (!queue || writer?.status !== 'ready') return false;
  const id = createHash('sha256')
    .update(JSON.stringify([data.org, data.account, Math.floor(Date.now() / 250)]))
    .digest('hex');
  try {
    await queue.add('wake', data, { jobId: id, delay: data.wait * 1000 });
    return true;
  } catch {
    return false;
  }
}
export async function stopWakeQueue() {
  const w = worker,
    q = queue;
  worker = undefined;
  queue = undefined;
  const closing = Promise.allSettled([w?.close(true), q?.close()]);
  reader?.disconnect();
  writer?.disconnect();
  reader = undefined;
  writer = undefined;
  await closing;
}
