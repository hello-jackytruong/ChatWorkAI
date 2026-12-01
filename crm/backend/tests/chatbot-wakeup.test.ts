import { spawn, execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { startWakeQueue, wakeAccount, stopWakeQueue } from '../src/modules/chatbot/wakeup.js';

it.runIf(process.env.CHATBOT_REDIS_TEST === '1')(
  'wakes an account through Redis and leaves offline work to the DB sweeper',
  async () => {
    const path = await mkdtemp(join(tmpdir(), 'chatbot-wake-')),
      socket = join(path, 'redis.sock');
    const proc = spawn(
      'redis-server',
      ['--port', '0', '--unixsocket', socket, '--unixsocketperm', '700', '--save', '', '--appendonly', 'no'],
      { stdio: 'ignore' },
    );
    const closed = once(proc, 'exit');
    try {
      await vi.waitFor(async () => {
        await promisify(execFile)('redis-cli', ['-s', socket, 'PING']);
      });
      const callback = vi.fn(async () => {});
      startWakeQueue(socket, callback);
      await vi.waitFor(
        async () => expect(await wakeAccount({ org: 'org', account: 'nick', wait: 0 })).toBe(true),
        { timeout: 5000 },
      );
      await vi.waitFor(() => expect(callback).toHaveBeenCalledWith('org', 'nick'), { timeout: 5000 });
      proc.kill('SIGTERM');
      await closed;
      await vi.waitFor(async () =>
        expect(await wakeAccount({ org: 'org', account: 'offline', wait: 0 })).toBe(false),
      );
    } finally {
      await stopWakeQueue();
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGTERM');
        await closed;
      }
      await rm(path, { recursive: true, force: true });
    }
  },
  12000,
);
